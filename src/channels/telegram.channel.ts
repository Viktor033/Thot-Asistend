import { Bot, InlineKeyboard, InputFile, type Context } from 'grammy';
import type { Logger } from 'pino';
import {
  CLINIC_SERVICE_CATEGORIES,
  findClinicCategoryById,
  findClinicServiceById,
  formatClinicHoursMessage,
  formatClinicInsurancePricingMessage,
  formatClinicLocationMessage,
  getCategoryMetaForService,
  getClinicServicesByCategory,
  KINESIOLOGY_SERVICES,
  type ClinicInfoConfig,
  type ClinicService,
} from '../config/clinic.services.js';
import type { ClinicBookingService } from '../core/clinic-booking.service.js';
import type { DailyAgendaService } from '../core/daily-agenda.service.js';
import { AgentOrchestrator } from '../core/orchestrator.js';
import type { PatientReminderService } from '../core/patient-reminder.service.js';
import type {
  IncomingMessage,
  OutgoingMessage,
} from '../core/types.js';
import type { VoiceService } from '../core/voice.service.js';
import type { ThothDatabase } from '../storage/database.js';
import { formatClinicalRecordSummary } from '../tools/clinical-record.tool.js';
import type {
  ChannelAdapter,
  IncomingMessageHandler,
} from './channel.interface.js';

export interface TelegramChannelOptions {
  botToken: string;
  allowedUserIds: string[];
  logger: Logger;
  db?: ThothDatabase;
  voiceService?: VoiceService;
  patientReminderService?: PatientReminderService;
  clinicBookingService?: ClinicBookingService;
  dailyAgendaService?: DailyAgendaService;
  clinicInfo?: ClinicInfoConfig;
  onClearSession?: (chatId: string) => number;
}

const TELEGRAM_MAX_MESSAGE_LENGTH = 4000;

export class TelegramChannel implements ChannelAdapter {
  public readonly channelType = 'telegram' as const;
  private readonly botToken: string;
  private readonly bot: Bot;
  private readonly allowedUserIds: Set<string>;
  private readonly primaryAdminChatId?: string;
  private readonly logger: Logger;
  private readonly db?: ThothDatabase;
  private readonly voiceService?: VoiceService;
  private readonly patientReminderService?: PatientReminderService;
  private readonly clinicBookingService?: ClinicBookingService;
  private readonly dailyAgendaService?: DailyAgendaService;
  private readonly clinicInfo?: ClinicInfoConfig;
  private readonly onClearSession?: (chatId: string) => number;
  private messageHandler: IncomingMessageHandler | null = null;
  private isRunning = false;
  // Tracks patients who clicked "Solicitar turno" and are typing their preferred day/time
  private readonly pendingPatientBookings = new Map<string, string>();

  constructor(options: TelegramChannelOptions) {
    this.botToken = options.botToken;
    this.bot = new Bot(options.botToken);
    const cleanedAllowed = options.allowedUserIds.map((id) => id.trim()).filter(Boolean);
    this.allowedUserIds = new Set(cleanedAllowed);
    this.primaryAdminChatId = cleanedAllowed[0];
    this.logger = options.logger;
    this.db = options.db;
    this.voiceService = options.voiceService;
    this.patientReminderService = options.patientReminderService;
    this.clinicBookingService = options.clinicBookingService;
    this.dailyAgendaService = options.dailyAgendaService;
    this.clinicInfo = options.clinicInfo;
    this.onClearSession = options.onClearSession;

    this.registerMiddlewaresAndHandlers();
  }

  public onMessage(handler: IncomingMessageHandler): void {
    this.messageHandler = handler;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    this.bot.catch((err) => {
      this.logger.error(
        {
          err: err.error instanceof Error ? err.error.message : String(err.error),
          ctxUpdateId: err.ctx?.update?.update_id,
        },
        'Unhandled grammY error'
      );
    });

    // Launch non-blocking long polling
    void this.bot.start({
      onStart: (botInfo) => {
        this.logger.info(
          {
            botUsername: botInfo.username,
            botLink: `https://t.me/${botInfo.username}`,
            botId: botInfo.id,
            allowedUsersCount: this.allowedUserIds.size,
            voiceEnabled: Boolean(this.voiceService),
          },
          'Telegram channel connected and polling'
        );
      },
    });
  }

  public async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;
    await this.bot.stop();
    this.logger.info('Telegram channel stopped');
  }

  public async sendMessage(message: OutgoingMessage): Promise<void> {
    const chunks = this.chunkText(message.text, TELEGRAM_MAX_MESSAGE_LENGTH);
    const replyMessageId = message.replyToMessageId
      ? Number(message.replyToMessageId)
      : undefined;
    const validReplyId =
      replyMessageId && Number.isFinite(replyMessageId)
        ? replyMessageId
        : undefined;

    let inlineKeyboard: InlineKeyboard | undefined;
    if (message.buttons && message.buttons.length > 0) {
      inlineKeyboard = new InlineKeyboard();
      for (const row of message.buttons) {
        for (const btn of row) {
          inlineKeyboard.text(btn.text, btn.callbackData);
        }
        inlineKeyboard.row();
      }
    }

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const isLastChunk = i === chunks.length - 1;
      const replyParams =
        i === 0 && validReplyId
          ? { reply_parameters: { message_id: validReplyId } }
          : {};
      const markupParams =
        isLastChunk && inlineKeyboard ? { reply_markup: inlineKeyboard } : {};

      try {
        if (message.parseMode === 'Markdown') {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            parse_mode: 'Markdown',
            ...replyParams,
            ...markupParams,
          });
        } else if (message.parseMode === 'HTML') {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            parse_mode: 'HTML',
            ...replyParams,
            ...markupParams,
          });
        } else {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            ...replyParams,
            ...markupParams,
          });
        }
      } catch {
        // Fallback to plain text if Telegram rejects strict Markdown entities or reply target
        await this.bot.api.sendMessage(message.chatId, chunk, {
          ...markupParams,
        });
      }
    }
  }

  private async sendVoiceReply(
    chatId: string,
    text: string,
    scopedUserId: string,
    replyToMessageId?: string
  ): Promise<void> {
    if (!this.voiceService) return;

    const replyId = replyToMessageId ? Number(replyToMessageId) : undefined;
    const replyParams =
      replyId && Number.isFinite(replyId)
        ? { reply_parameters: { message_id: replyId } }
        : {};

    try {
      await this.bot.api.sendChatAction(chatId, 'record_voice').catch(() => {});
      const audio = await this.voiceService.synthesizeSpeech(text, scopedUserId);
      await this.bot.api.sendAudio(
        chatId,
        new InputFile(audio.buffer, audio.fileName),
        {
          title: 'Respuesta de Thoth',
          performer: 'Thoth AI',
          ...replyParams,
        }
      );
      this.logger.info(
        {
          chatId,
          scopedUserId,
          bytes: audio.buffer.length,
          mimeType: audio.mimeType,
        },
        '[TG-VOICE] Sent audio reply on Telegram'
      );
    } catch (err) {
      this.logger.warn(
        {
          chatId,
          err: err instanceof Error ? err.message : String(err),
        },
        '[TG-VOICE] Failed to generate/send audio reply (text reply already delivered)'
      );
    }
  }

  private registerMiddlewaresAndHandlers(): void {
    // 1. Admin Allowlist Guard + Safe Patient Self-Registration for Reminders
    this.bot.use(async (ctx: Context, next) => {
      const userId = ctx.from?.id ? String(ctx.from.id) : null;
      const isAdmin = Boolean(userId && this.allowedUserIds.has(userId));

      this.logger.info(
        {
          userId,
          chatId: ctx.chat?.id ? String(ctx.chat.id) : null,
          username: ctx.from?.username ?? null,
          isAdmin,
        },
        '[TG] Incoming Telegram update received'
      );

      if (isAdmin) {
        await next();
        return;
      }

      // Handle interactive clinic menu & appointment confirm/cancel button clicks from patients too
      if (ctx.callbackQuery?.data?.startsWith('clinic:')) {
        await this.handleClinicCallback(ctx, false);
        return;
      }

      if (ctx.callbackQuery?.data?.startsWith('appt:')) {
        await this.handleAppointmentCallback(ctx, false);
        return;
      }

      // Non-admin users NEVER reach the AI agent; they can only browse services & request/receive reminders
      await this.handlePatientMessage(ctx);
    });

    // 2. Interactive Clinic Menu & Appointment Callbacks (works for admin preview & patients)
    this.bot.on('callback_query:data', async (ctx) => {
      if (ctx.callbackQuery.data.startsWith('clinic:')) {
        await this.handleClinicCallback(ctx, true);
        return;
      }
      if (ctx.callbackQuery.data.startsWith('appt:')) {
        await this.handleAppointmentCallback(ctx, true);
        return;
      }
      await ctx.answerCallbackQuery().catch(() => {});
    });

    // 3. Built-in /servicios & /turnos command (interactive kinesiology menu)
    this.bot.command(['servicios', 'turnos'], async (ctx) => {
      await this.sendClinicServicesMenu(ctx);
    });

    // 3b. Built-in /info command (interactive clinic info menu)
    this.bot.command('info', async (ctx) => {
      await this.sendClinicInfoMenu(ctx);
    });

    // 4. Built-in /start command
    this.bot.command('start', async (ctx) => {
      const name = ctx.from?.first_name || 'there';
      await ctx.reply(
        `👋 ¡Hola ${name}! Soy *Thoth*, tu asistente del consultorio kinesiológico.\n\n` +
          `Comandos rápidos:\n` +
          `• /hoy — Ver resumen de tu agenda de hoy\n` +
          `• /servicios — Ver menú interactivo de consultas y turnos\n` +
          `• /info — Ver ubicación, obras sociales y horarios del consultorio\n` +
          `• /ficha [nombre] — Ver fichas clínicas y sesiones de pacientes\n` +
          `• /voice — Configurar idioma y voz\n` +
          `• /clear — Limpiar historial del chat\n` +
          `• /id — Ver tu User ID y Chat ID`,
        { parse_mode: 'Markdown' }
      );
    });

    // 4a. Built-in /hoy & /agenda command (instant daily agenda summary, zero LLM tokens)
    this.bot.command(['hoy', 'agenda'], async (ctx) => {
      const chatId = String(ctx.chat.id);
      if (!this.dailyAgendaService) {
        await ctx.reply('⚠️ Google Calendar no está configurado para mostrar la agenda de hoy.');
        return;
      }
      await ctx.replyWithChatAction('typing').catch(() => {});
      try {
        const summary = await this.dailyAgendaService.buildTodayAgendaMessage();
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: summary,
          parseMode: 'Markdown',
        });
      } catch (err) {
        await ctx.reply(
          `⚠️ Error al consultar la agenda de hoy: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });

    // 4b. Built-in /ficha command (admin-only instant clinical record lookup)
    this.bot.command(['ficha', 'fichas'], async (ctx) => {
      const chatId = String(ctx.chat.id);
      if (!this.db) {
        await ctx.reply('⚠️ Base de datos no disponible.');
        return;
      }

      const query = (ctx.match ?? '').trim();
      const records = this.db.findClinicalRecords(query || undefined, 25);

      if (records.length === 0) {
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: query
            ? `📋 No encontré ninguna ficha clínica para *"${query}"*.`
            : '📋 Todavía no hay fichas clínicas registradas. Podés dictarme por audio o texto: _"Anotá en la ficha de Juan: sesión 1 de 10, dolor de rodilla, hicimos movilidad"_.',
          parseMode: 'Markdown',
        });
        return;
      }

      if (records.length === 1 && query) {
        const record = records[0]!;
        const sessions = this.db.getClinicalSessions(record.id, 5);
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: formatClinicalRecordSummary(record, sessions),
          parseMode: 'Markdown',
        });
        return;
      }

      const lines = records.map((r) => {
        const count = r.sessionsTotal
          ? `${r.sessionsCompleted}/${r.sessionsTotal}`
          : `${r.sessionsCompleted}`;
        const areaOrDiag = r.diagnosis || r.affectedArea || 'Sin diagnóstico';
        const warn =
          r.sessionsTotal && r.sessionsTotal - r.sessionsCompleted <= 1
            ? ' ⚠️'
            : '';
        return `• *${r.patientName}* — ${areaOrDiag} (${count})${warn}`;
      });

      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: [
          '📋 *Fichas Clínicas Activas*',
          '',
          ...lines,
          '',
          '_Usá `/ficha Nombre` para ver el historial completo._',
        ].join('\n'),
        parseMode: 'Markdown',
      });
    });

    // 3. Built-in /id command
    this.bot.command('id', async (ctx) => {
      await ctx.reply(
        `🪪 *User ID*: \`${ctx.from?.id}\`\n💬 *Chat ID*: \`${ctx.chat.id}\``,
        { parse_mode: 'Markdown' }
      );
    });

    // 4. Built-in /clear command
    this.bot.command('clear', async (ctx) => {
      const chatId = String(ctx.chat.id);
      const deletedCount = this.onClearSession ? this.onClearSession(chatId) : 0;
      await ctx.reply(
        `🧹 Cleared ${deletedCount} conversation messages from this session. Your persistent memories and scheduled reminders remain intact.`
      );
    });

    // 5. Built-in /voice command (configure language, TTS provider/model/voice, STT model, mode)
    this.bot.command('voice', async (ctx) => {
      if (!this.voiceService) {
        await ctx.reply('⚠️ El servicio de voz no está habilitado.');
        return;
      }
      const userId = String(ctx.from?.id ?? ctx.chat.id);
      const scopedUserId = AgentOrchestrator.buildScopedUserId('telegram', userId);
      const rawArgs = ctx.match ?? '';
      const reply = this.voiceService.handleVoiceCommand(scopedUserId, rawArgs);
      await this.sendMessage({
        channel: 'telegram',
        chatId: String(ctx.chat.id),
        text: reply,
        parseMode: 'Markdown',
      });
    });

    // 6. Text Message Handler
    this.bot.on('message:text', async (ctx) => {
      await this.processUserTurn({
        ctx,
        text: ctx.message.text,
        incomingWasAudio: false,
      });
    });

    // 6. Voice Note & Audio File Handler
    this.bot.on(['message:voice', 'message:audio'], async (ctx) => {
      if (!this.voiceService) {
        await ctx.reply(
          '⚠️ El servicio de voz no está habilitado en este momento.'
        );
        return;
      }

      const voice = ctx.message.voice;
      const audio = ctx.message.audio;
      const fileId = voice?.file_id ?? audio?.file_id;
      const mimeType = voice?.mime_type ?? audio?.mime_type ?? 'audio/ogg';

      if (!fileId) {
        return;
      }

      const chatId = String(ctx.chat.id);
      const typingInterval = setInterval(() => {
        void ctx.replyWithChatAction('typing').catch(() => {});
      }, 4000);

      try {
        await ctx.replyWithChatAction('typing');
        const fileInfo = await ctx.api.getFile(fileId);
        if (!fileInfo.file_path) {
          throw new Error('Telegram no devolvió la ruta del archivo de audio.');
        }

        const downloadUrl = `https://api.telegram.org/file/bot${this.botToken}/${fileInfo.file_path}`;
        const fileResponse = await fetch(downloadUrl);
        if (!fileResponse.ok) {
          throw new Error(
            `Error descargando audio de Telegram (HTTP ${fileResponse.status})`
          );
        }

        const audioBuffer = Buffer.from(await fileResponse.arrayBuffer());
        const scopedUserId = AgentOrchestrator.buildScopedUserId(
          'telegram',
          String(ctx.from?.id ?? chatId)
        );
        const transcript = await this.voiceService.transcribeAudio({
          buffer: audioBuffer,
          mimeType,
          fileName: fileInfo.file_path.split('/').pop(),
          userId: scopedUserId,
        });

        if (!transcript) {
          await ctx.reply(
            '🎙️ Recibí tu audio pero no pude detectar palabras claras. ¿Podés repetirlo?'
          );
          return;
        }

        clearInterval(typingInterval);

        await this.processUserTurn({
          ctx,
          text: transcript,
          incomingWasAudio: true,
        });
      } catch (err) {
        clearInterval(typingInterval);
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          { err: errorMsg, chatId },
          '[TG-VOICE] Error processing Telegram voice/audio message'
        );
        await ctx.reply(`⚠️ Aviso: ${errorMsg}`);
      }
    });
  }

  private async processUserTurn(params: {
    ctx: Context;
    text: string;
    incomingWasAudio: boolean;
  }): Promise<void> {
    const { ctx, text, incomingWasAudio } = params;

    if (!this.messageHandler) {
      await ctx.reply(
        'Thoth orchestrator is still initializing. Please try again in a moment.'
      );
      return;
    }

    const from = ctx.from;
    const chat = ctx.chat;
    const msg = ctx.message;
    if (!from || !chat || !msg) return;

    // Extract quoted / selected message context if the user replied to an earlier message
    const replyTo = msg.reply_to_message;
    const quotedText =
      (replyTo && 'text' in replyTo && typeof replyTo.text === 'string'
        ? replyTo.text
        : undefined) ??
      (replyTo && 'caption' in replyTo && typeof replyTo.caption === 'string'
        ? replyTo.caption
        : undefined);

    const quotedAuthor = replyTo?.from
      ? [replyTo.from.first_name, replyTo.from.last_name]
          .filter(Boolean)
          .join(' ') || replyTo.from.username || 'usuario'
      : undefined;

    const finalText = quotedText
      ? `[Mensaje seleccionado/citado${quotedAuthor ? ` de ${quotedAuthor}` : ''}]: "${quotedText}"\n\n[Pedido del usuario]: ${text}`
      : text;

    const incoming: IncomingMessage = {
      id: String(msg.message_id),
      channel: 'telegram',
      userId: String(from.id),
      userName:
        [from.first_name, from.last_name].filter(Boolean).join(' ') ||
        from.username,
      chatId: String(chat.id),
      text: finalText,
      timestamp: new Date(msg.date * 1000),
      metadata: {
        incomingWasAudio,
        quotedText: quotedText ?? null,
      },
    };

    // Keep "typing..." indicator alive while the LLM & tools run
    const typingInterval = setInterval(() => {
      void ctx.replyWithChatAction('typing').catch(() => {});
    }, 4000);

    try {
      await ctx.replyWithChatAction('typing');
      const replyText = await this.messageHandler(incoming);

      if (replyText) {
        const displayText = incomingWasAudio
          ? `🎙️ _"${text}"_\n\n${replyText}`
          : replyText;

        await this.sendMessage({
          channel: 'telegram',
          chatId: incoming.chatId,
          text: displayText,
          parseMode: 'Markdown',
          replyToMessageId: incoming.id,
        });

        const scopedUserId = AgentOrchestrator.buildScopedUserId(
          'telegram',
          incoming.userId
        );

        if (
          this.voiceService?.shouldReplyWithAudio({
            userId: scopedUserId,
            incomingWasAudio,
            userText: text,
          })
        ) {
          await this.sendVoiceReply(
            incoming.chatId,
            replyText,
            scopedUserId,
            incoming.id
          );
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { err: errorMsg, chatId: incoming.chatId },
        'Error handling Telegram message'
      );
      await ctx
        .reply(`⚠️ *Aviso:* ${errorMsg}`, { parse_mode: 'Markdown' })
        .catch(async () => {
          await ctx.reply(`⚠️ Aviso: ${errorMsg}`);
        });
    } finally {
      clearInterval(typingInterval);
    }
  }

  private buildClinicCategoriesKeyboard(): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (const cat of CLINIC_SERVICE_CATEGORIES) {
      const count = getClinicServicesByCategory(cat.category).length;
      kb.text(`${cat.emoji} ${cat.label} (${count})`, `clinic:cat:${cat.id}`).row();
    }
    kb.text(
      `📋 Ver todos los tratamientos (${KINESIOLOGY_SERVICES.length})`,
      'clinic:all'
    ).row();
    kb.text(
      'ℹ️ Info del consultorio (Dirección, Obras Sociales, Horarios)',
      'clinic:info'
    );
    return kb;
  }

  private buildClinicServicesKeyboard(
    services: ClinicService[] = KINESIOLOGY_SERVICES
  ): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (const service of services) {
      kb.text(`${service.emoji} ${service.shortLabel}`, `clinic:svc:${service.id}`).row();
    }
    kb.text('⬅️ Volver a categorías', 'clinic:list').text(
      'ℹ️ Info',
      'clinic:info'
    );
    return kb;
  }

  private async sendClinicInfoMenu(ctx: Context): Promise<void> {
    const clinicName = this.clinicInfo?.name ?? 'Consultorio Kinesiológico';
    const kb = new InlineKeyboard()
      .text('📍 Dirección y Mapa', 'clinic:info:location')
      .row()
      .text('💳 Obras Sociales y Aranceles', 'clinic:info:insurance')
      .row()
      .text('🕒 Horarios de Atención', 'clinic:info:hours')
      .row()
      .text('🏥 Ver Servicios y Turnos', 'clinic:list');

    await ctx.reply(
      `ℹ️ *Información Útil — ${clinicName}*\n\nSeleccioná qué querés consultar:`,
      {
        parse_mode: 'Markdown',
        reply_markup: kb,
      }
    );
  }

  private async sendClinicServicesMenu(
    ctx: Context,
    introText?: string
  ): Promise<void> {
    const text =
      introText ??
      `🏥 *Consultorio Kinesiológico — Especialidades y Tratamientos*\n\nElegí una *categoría* para ver los ${KINESIOLOGY_SERVICES.length} tratamientos disponibles o pedir turno:`;

    await ctx.reply(text, {
      parse_mode: 'Markdown',
      reply_markup: this.buildClinicCategoriesKeyboard(),
    });
  }

  private async handleClinicCallback(
    ctx: Context,
    isAdmin: boolean
  ): Promise<void> {
    const data = ctx.callbackQuery?.data ?? '';
    const chatId = ctx.chat?.id ? String(ctx.chat.id) : null;
    await ctx.answerCallbackQuery().catch(() => {});

    if (!chatId) return;

    if (data === 'clinic:list') {
      this.pendingPatientBookings.delete(chatId);
      await this.sendClinicServicesMenu(ctx);
      return;
    }

    if (data === 'clinic:all') {
      this.pendingPatientBookings.delete(chatId);
      await ctx.reply(
        `📋 *Todos los Tratamientos (${KINESIOLOGY_SERVICES.length})*\n\nSeleccioná una opción para ver detalles o pedir turno:`,
        {
          parse_mode: 'Markdown',
          reply_markup: this.buildClinicServicesKeyboard(KINESIOLOGY_SERVICES),
        }
      );
      return;
    }

    if (data.startsWith('clinic:cat:')) {
      this.pendingPatientBookings.delete(chatId);
      const catId = data.slice('clinic:cat:'.length);
      const cat = findClinicCategoryById(catId);
      if (!cat) return;

      const services = getClinicServicesByCategory(cat.category);
      await ctx.reply(
        `${cat.emoji} *${cat.label}*\n\nSeleccioná un tratamiento para ver detalles o pedir turno:`,
        {
          parse_mode: 'Markdown',
          reply_markup: this.buildClinicServicesKeyboard(services),
        }
      );
      return;
    }

    if (data === 'clinic:info') {
      this.pendingPatientBookings.delete(chatId);
      await this.sendClinicInfoMenu(ctx);
      return;
    }

    if (data.startsWith('clinic:info:')) {
      if (!this.clinicInfo) return;
      const section = data.slice('clinic:info:'.length);
      const kb = new InlineKeyboard();

      if (section === 'location') {
        if (this.clinicInfo.mapsUrl && /^https?:\/\//i.test(this.clinicInfo.mapsUrl)) {
          kb.url('🗺️ Abrir en Google Maps', this.clinicInfo.mapsUrl).row();
        }
        kb.text('⬅️ Volver a Info', 'clinic:info')
          .text('🏥 Servicios', 'clinic:list');

        await ctx.reply(formatClinicLocationMessage(this.clinicInfo), {
          parse_mode: 'Markdown',
          reply_markup: kb,
        });
        return;
      }

      if (section === 'insurance') {
        kb.text('⬅️ Volver a Info', 'clinic:info')
          .text('🏥 Pedir Turno', 'clinic:list');

        await ctx.reply(formatClinicInsurancePricingMessage(this.clinicInfo), {
          parse_mode: 'Markdown',
          reply_markup: kb,
        });
        return;
      }

      if (section === 'hours') {
        kb.text('⬅️ Volver a Info', 'clinic:info')
          .text('📅 Ver Turnos', 'clinic:list');

        await ctx.reply(formatClinicHoursMessage(this.clinicInfo), {
          parse_mode: 'Markdown',
          reply_markup: kb,
        });
        return;
      }
      return;
    }

    if (data.startsWith('clinic:svc:')) {
      const serviceId = data.slice('clinic:svc:'.length);
      const service = findClinicServiceById(serviceId);
      if (!service) return;

      const bookLabel = this.clinicBookingService?.isReady()
        ? '📅 Ver horarios disponibles'
        : '📅 Solicitar turno';

      const catMeta = getCategoryMetaForService(service);
      const kb = new InlineKeyboard()
        .text(bookLabel, `clinic:book:${service.id}`)
        .row();

      if (catMeta) {
        kb.text(`⬅️ ${catMeta.label}`, `clinic:cat:${catMeta.id}`).text(
          '📂 Categorías',
          'clinic:list'
        );
      } else {
        kb.text('⬅️ Ver categorías', 'clinic:list');
      }

      const detail = [
        `${service.emoji} *${service.name}*`,
        `⏱️ *Duración:* ${service.durationMinutes} minutos`,
        `📂 *Área:* ${service.category}`,
        '',
        service.description,
        '',
        `💡 _${service.preparation}_`,
      ].join('\n');

      await ctx.reply(detail, {
        parse_mode: 'Markdown',
        reply_markup: kb,
      });
      return;
    }

    if (data.startsWith('clinic:book:')) {
      const serviceId = data.slice('clinic:book:'.length);
      const service = findClinicServiceById(serviceId);
      if (!service) return;

      // Self-service booking with real Google Calendar free slots
      if (this.clinicBookingService?.isReady()) {
        await ctx.replyWithChatAction('typing').catch(() => {});
        try {
          const days = await this.clinicBookingService.getAvailableDays(service.id);
          if (days.length === 0) {
            await this.sendMessage({
              channel: 'telegram',
              chatId,
              text: `😔 No hay horarios libres en los próximos días para *${service.name}*.`,
              parseMode: 'Markdown',
            });
            return;
          }

          const kb = new InlineKeyboard();
          for (let i = 0; i < days.length; i++) {
            const d = days[i]!;
            kb.text(
              `📅 ${d.label} (${d.freeSlotsCount})`,
              `clinic:day:${service.id}:${d.compactDate}`
            );
            if (i % 2 === 1 || i === days.length - 1) {
              kb.row();
            }
          }
          kb.text('⬅️ Cambiar servicio', 'clinic:list');

          await ctx.reply(
            `📅 *${service.name}* (${service.durationMinutes} min)\n\nElegí el *día* que preferís:`,
            {
              parse_mode: 'Markdown',
              reply_markup: kb,
            }
          );
        } catch (err) {
          this.logger.error(
            { err: err instanceof Error ? err.message : String(err), serviceId },
            '[CLINIC-BOOKING] Failed to load available days'
          );
          await this.sendMessage({
            channel: 'telegram',
            chatId,
            text: '⚠️ No pude consultar la disponibilidad en este momento. Probá nuevamente en unos segundos.',
          });
        }
        return;
      }

      // Fallback manual request when Google Calendar is not configured
      if (isAdmin) {
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: `📅 Para agendar *${service.name}* (${service.durationMinutes} min), escribime o mandame un audio con el paciente y horario.\nEj: _"Agendá ${service.name} con Juan Pérez mañana a las 16"_`,
          parseMode: 'Markdown',
        });
        return;
      }

      this.pendingPatientBookings.set(chatId, service.id);
      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: `📅 Elegiste *${service.name}* (${service.durationMinutes} min).\n\nEscribí qué *día y horario* preferís (ej: _"Martes a la tarde"_ o _"Mañana a las 16"_) y le enviamos la solicitud al kinesiólogo para confirmar tu turno.`,
        parseMode: 'Markdown',
      });
      return;
    }

    if (data.startsWith('clinic:day:')) {
      if (!this.clinicBookingService?.isReady()) return;
      const parts = data.split(':');
      const serviceId = parts[2];
      const compactDate = parts[3];
      if (!serviceId || !compactDate) return;

      const service = findClinicServiceById(serviceId);
      if (!service) return;

      await ctx.replyWithChatAction('typing').catch(() => {});
      try {
        const { dayLabel, slots } =
          await this.clinicBookingService.getAvailableSlotsForDay(
            service.id,
            compactDate
          );

        if (slots.length === 0) {
          await this.sendMessage({
            channel: 'telegram',
            chatId,
            text: `😔 Ya no quedan horarios libres el *${dayLabel}*. Elegí otro día.`,
            parseMode: 'Markdown',
          });
          return;
        }

        const kb = new InlineKeyboard();
        for (let i = 0; i < slots.length; i++) {
          const s = slots[i]!;
          kb.text(
            `🕒 ${s.timeLabel}`,
            `clinic:slot:${service.id}:${compactDate}:${s.compactTime}`
          );
          if (i % 3 === 2 || i === slots.length - 1) {
            kb.row();
          }
        }
        kb.text('⬅️ Cambiar día', `clinic:book:${service.id}`);

        await ctx.reply(
          `🕒 *${service.name}* — *${dayLabel}*\n\nTocá un horario libre para agendar tu turno:`,
          {
            parse_mode: 'Markdown',
            reply_markup: kb,
          }
        );
      } catch (err) {
        this.logger.error(
          { err: err instanceof Error ? err.message : String(err), serviceId, compactDate },
          '[CLINIC-BOOKING] Failed to load free slots for day'
        );
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: '⚠️ Error al consultar horarios libres. Probá nuevamente en unos segundos.',
        });
      }
      return;
    }

    if (data.startsWith('clinic:slot:')) {
      if (!this.clinicBookingService?.isReady()) return;
      const parts = data.split(':');
      const serviceId = parts[2];
      const compactDate = parts[3];
      const compactTime = parts[4];
      if (!serviceId || !compactDate || !compactTime) return;

      const existingPatient = this.db?.getPatientByChatId(chatId);
      const fallbackName =
        [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') ||
        ctx.from?.username ||
        `Paciente ${chatId}`;
      const patientName = existingPatient?.name || fallbackName;

      await ctx.replyWithChatAction('typing').catch(() => {});
      try {
        const result = await this.clinicBookingService.bookSlot({
          serviceId,
          compactDate,
          compactTime,
          patientName,
          telegramChatId: chatId,
          telegramUsername: ctx.from?.username ?? null,
          isAdmin,
        });

        if (result.ok) {
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
        }

        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: result.message,
          parseMode: 'Markdown',
        });
      } catch (err) {
        this.logger.error(
          { err: err instanceof Error ? err.message : String(err), serviceId, compactDate, compactTime },
          '[CLINIC-BOOKING] Failed to book slot'
        );
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: '⚠️ No pude agendar ese horario. Probá nuevamente en unos segundos.',
        });
      }
    }
  }

  private async handleAppointmentCallback(
    ctx: Context,
    isAdmin: boolean
  ): Promise<void> {
    const data = ctx.callbackQuery?.data ?? '';
    const chatId = ctx.chat?.id ? String(ctx.chat.id) : null;
    await ctx.answerCallbackQuery().catch(() => {});

    if (!chatId || !this.patientReminderService) {
      return;
    }

    const parts = data.split(':');
    const action = parts[1];
    const token = parts[2];

    if ((action !== 'confirm' && action !== 'cancel') || !token) {
      return;
    }

    const result =
      await this.patientReminderService.handleAppointmentButtonAction({
        token,
        action,
        responderChatId: chatId,
        isAdmin,
      });

    // Remove inline buttons once handled so the patient can't click confirm/cancel twice
    if (result.ok) {
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    }

    await this.sendMessage({
      channel: 'telegram',
      chatId,
      text: result.patientMessage,
      parseMode: 'Markdown',
    });
  }

  /**
   * Handles messages from non-admin Telegram users (patients) exclusively for
   * browsing kinesiology services, requesting appointments, and opting in/out of
   * automated appointment reminders — never invokes the LLM.
   */
  private async handlePatientMessage(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id ? String(ctx.chat.id) : null;
    const text =
      ctx.message && 'text' in ctx.message && typeof ctx.message.text === 'string'
        ? ctx.message.text.trim()
        : '';

    if (!chatId || !this.db) {
      return;
    }

    const defaultName =
      [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') ||
      ctx.from?.username ||
      `Paciente ${chatId}`;
    const username = ctx.from?.username ?? null;

    if (text === '/start' || text.startsWith('/start ')) {
      this.pendingPatientBookings.delete(chatId);
      const customName = text.slice('/start'.length).trim();
      const patient = this.db.upsertPatient({
        name: customName || defaultName,
        telegramChatId: chatId,
        telegramUsername: username,
        active: true,
      });

      this.logger.info(
        { patientId: patient.id, name: patient.name, chatId },
        '🏥 Registered patient via Telegram /start for automated appointment reminders'
      );

      await this.sendClinicServicesMenu(
        ctx,
        `👋 ¡Hola *${patient.name}*! Bienvenido/a al *Consultorio Kinesiológico*.\n\nQuedaste registrado/a para recibir recordatorios automáticos 12 hs antes de tus turnos.\n\nElegí una consulta o tratamiento para ver info o pedir turno:`
      );

      if (this.primaryAdminChatId && this.primaryAdminChatId !== chatId) {
        await this.sendMessage({
          channel: 'telegram',
          chatId: this.primaryAdminChatId,
          text: `📋 Nuevo paciente registrado: *${patient.name}* (ID: \`${chatId}\`)`,
          parseMode: 'Markdown',
        }).catch(() => {});
      }
      return;
    }

    if (text === '/servicios' || text === '/turnos') {
      this.pendingPatientBookings.delete(chatId);
      await this.sendClinicServicesMenu(ctx);
      return;
    }

    if (text === '/info') {
      this.pendingPatientBookings.delete(chatId);
      await this.sendClinicInfoMenu(ctx);
      return;
    }

    if (text.startsWith('/nombre ')) {
      const updatedName = text.slice('/nombre '.length).trim();
      if (!updatedName) {
        await this.sendMessage({
          channel: 'telegram',
          chatId,
          text: 'Indicá tu nombre completo así: `/nombre Juan Pérez`',
          parseMode: 'Markdown',
        });
        return;
      }

      const patient = this.db.upsertPatient({
        name: updatedName,
        telegramChatId: chatId,
        telegramUsername: username,
        active: true,
      });

      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: `✅ Nombre actualizado a *${patient.name}* para tus turnos y recordatorios.`,
        parseMode: 'Markdown',
      });
      return;
    }

    if (text === '/baja') {
      this.pendingPatientBookings.delete(chatId);
      this.db.setPatientActive(chatId, false);
      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: '🔕 Se desactivaron los recordatorios automáticos. Si querés volver a activarlos más adelante, enviá /start.',
      });
      return;
    }

    // If patient previously tapped "📅 Solicitar turno", forward their preferred day/time to the kinesiologist
    const pendingServiceId = this.pendingPatientBookings.get(chatId);
    if (pendingServiceId && text) {
      this.pendingPatientBookings.delete(chatId);
      const service = findClinicServiceById(pendingServiceId);
      const patient =
        this.db.getPatientByChatId(chatId) ??
        this.db.upsertPatient({
          name: defaultName,
          telegramChatId: chatId,
          telegramUsername: username,
          active: true,
        });

      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: `✅ ¡Solicitud enviada!\n• *Servicio:* ${service?.name ?? pendingServiceId}\n• *Preferencia:* ${text}\n\nTe avisaremos por acá apenas quede confirmado tu turno.`,
        parseMode: 'Markdown',
      });

      if (this.primaryAdminChatId && this.primaryAdminChatId !== chatId) {
        await this.sendMessage({
          channel: 'telegram',
          chatId: this.primaryAdminChatId,
          text: [
            '🗓️ *Nueva solicitud de turno*',
            `• *Paciente:* ${patient.name} (ID: \`${chatId}\`)`,
            `• *Servicio:* ${service?.emoji ?? ''} ${service?.name ?? pendingServiceId} (${service?.durationMinutes ?? 45} min)`,
            `• *Horario pedido:* ${text}`,
          ].join('\n'),
          parseMode: 'Markdown',
        }).catch(() => {});
      }
      return;
    }

    await this.sendClinicServicesMenu(
      ctx,
      '👋 Elegí un servicio del consultorio para ver detalles o solicitar un turno:\n_(También podés usar `/nombre Tu Nombre` o `/baja`)_'
    );
  }

  private chunkText(text: string, maxLength: number): string[] {
    if (text.length <= maxLength) {
      return [text];
    }

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > 0) {
      if (remaining.length <= maxLength) {
        chunks.push(remaining);
        break;
      }

      let splitIndex = remaining.lastIndexOf('\n', maxLength);
      if (splitIndex <= 0) {
        splitIndex = maxLength;
      }

      chunks.push(remaining.slice(0, splitIndex));
      remaining = remaining.slice(splitIndex).trimStart();
    }

    return chunks;
  }
}
