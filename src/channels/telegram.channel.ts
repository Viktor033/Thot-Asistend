import { Bot, InputFile, type Context } from 'grammy';
import type { Logger } from 'pino';
import { AgentOrchestrator } from '../core/orchestrator.js';
import type {
  IncomingMessage,
  OutgoingMessage,
} from '../core/types.js';
import type { VoiceService } from '../core/voice.service.js';
import type { ThothDatabase } from '../storage/database.js';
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
  private readonly onClearSession?: (chatId: string) => number;
  private messageHandler: IncomingMessageHandler | null = null;
  private isRunning = false;

  constructor(options: TelegramChannelOptions) {
    this.botToken = options.botToken;
    this.bot = new Bot(options.botToken);
    const cleanedAllowed = options.allowedUserIds.map((id) => id.trim()).filter(Boolean);
    this.allowedUserIds = new Set(cleanedAllowed);
    this.primaryAdminChatId = cleanedAllowed[0];
    this.logger = options.logger;
    this.db = options.db;
    this.voiceService = options.voiceService;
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

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const replyParams =
        i === 0 && validReplyId
          ? { reply_parameters: { message_id: validReplyId } }
          : {};

      try {
        if (message.parseMode === 'Markdown') {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            parse_mode: 'Markdown',
            ...replyParams,
          });
        } else if (message.parseMode === 'HTML') {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            parse_mode: 'HTML',
            ...replyParams,
          });
        } else {
          await this.bot.api.sendMessage(message.chatId, chunk, {
            ...replyParams,
          });
        }
      } catch {
        // Fallback to plain text if Telegram rejects strict Markdown entities or reply target
        await this.bot.api.sendMessage(message.chatId, chunk);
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

      // Non-admin users NEVER reach the AI agent; they can only register/update for appointment reminders
      await this.handlePatientMessage(ctx);
    });

    // 2. Built-in /start command
    this.bot.command('start', async (ctx) => {
      const name = ctx.from?.first_name || 'there';
      await ctx.reply(
        `👋 Hello ${name}! I am *Thoth*, your 24/7 personal AI assistant & workflow orchestrator.\n\n` +
          `Here is what I can do:\n` +
          `• 🧠 *Persistent Memory*: Tell me facts, preferences, or goals to remember.\n` +
          `• ⏰ *Smart Reminders*: Ask me to schedule one-off or recurring cron reminders.\n` +
          `• 🎙️ *Voice Messages*: Send me voice notes and I will listen and reply by voice & text.\n` +
          `• 📋 *Notion Tasks*: Create, search, and update tasks in your Notion database.\n\n` +
          `Commands:\n` +
          `/clear — Reset current conversation history (keeps your saved memories & reminders)\n` +
          `/id — Display your Telegram User ID & Chat ID`,
        { parse_mode: 'Markdown' }
      );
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

  /**
   * Handles messages from non-admin Telegram users (patients) exclusively for
   * opting in/out of automated appointment reminders — never invokes the LLM.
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

      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: `👋 ¡Hola *${patient.name}*!\n\nQuedaste registrado/a para recibir recordatorios automáticos de tus turnos por Telegram.\n\n• Para corregir tu nombre completo enviá: \`/nombre Tu Nombre Apellido\`\n• Para dejar de recibir recordatorios enviá: \`/baja\``,
        parseMode: 'Markdown',
      });

      if (this.primaryAdminChatId && this.primaryAdminChatId !== chatId) {
        await this.sendMessage({
          channel: 'telegram',
          chatId: this.primaryAdminChatId,
          text: `📋 Nuevo paciente registrado para recordatorios: *${patient.name}* (ID: \`${chatId}\`)`,
          parseMode: 'Markdown',
        }).catch(() => {});
      }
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
        text: `✅ Nombre actualizado a *${patient.name}* para tus recordatorios de turnos.`,
        parseMode: 'Markdown',
      });
      return;
    }

    if (text === '/baja') {
      this.db.setPatientActive(chatId, false);
      await this.sendMessage({
        channel: 'telegram',
        chatId,
        text: '🔕 Se desactivaron los recordatorios automáticos. Si querés volver a activarlos más adelante, enviá /start.',
      });
      return;
    }

    await this.sendMessage({
      channel: 'telegram',
      chatId,
      text: '👋 Este canal es solo para recordatorios automáticos de turnos.\nPara registrarte enviá /start o para actualizar tu nombre enviá `/nombre Tu Nombre Apellido`.',
      parseMode: 'Markdown',
    });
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
