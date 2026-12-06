import pino from 'pino';
import type { ChannelAdapter } from './channels/channel.interface.js';
import { TelegramChannel } from './channels/telegram.channel.js';
import { WhatsAppChannel } from './channels/whatsapp.channel.js';
import {
  env,
  isGoogleCalendarConfigured,
  isNotionConfigured,
  resolveActiveLLMProvider,
} from './config/env.js';
import { ClinicBookingService } from './core/clinic-booking.service.js';
import { DailyAgendaService } from './core/daily-agenda.service.js';
import { AgentOrchestrator } from './core/orchestrator.js';
import { PatientReminderService } from './core/patient-reminder.service.js';
import { PromptBuilder } from './core/prompts.js';
import type { ChannelType, OutgoingMessage } from './core/types.js';
import { VoiceService } from './core/voice.service.js';
import { GeminiProvider } from './llm/gemini.provider.js';
import { GroqProvider } from './llm/groq.provider.js';
import type { LLMProvider } from './llm/llm.interface.js';
import { ThothDatabase } from './storage/database.js';
import {
  createCalendarTools,
  verifyGoogleCalendarConnection,
} from './tools/calendar.tool.js';
import { createClinicTools } from './tools/clinic.tool.js';
import { createClinicalRecordTools } from './tools/clinical-record.tool.js';
import { createMemoryTools } from './tools/memory.tool.js';
import { createNotionTools } from './tools/notion.tool.js';
import { createPatientTools } from './tools/patient.tool.js';
import {
  createSchedulerTools,
  SchedulerManager,
} from './tools/scheduler.tool.js';
import { ToolRegistry } from './tools/tool.registry.js';
import { createVoiceTools } from './tools/voice.tool.js';

const logger = pino({
  level: env.LOG_LEVEL,
  ...(env.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname',
          },
        },
      }
    : {}),
});

async function bootstrap(): Promise<void> {
  const activeProviderName = resolveActiveLLMProvider();
  const activeModel =
    activeProviderName === 'groq' ? env.GROQ_MODEL : env.GEMINI_MODEL;
  const activeFallbackModel =
    activeProviderName === 'groq'
      ? env.GROQ_FALLBACK_MODEL || null
      : env.GEMINI_FALLBACK_MODEL || null;
  const activeMaxRetries =
    activeProviderName === 'groq'
      ? env.GROQ_MAX_RETRIES
      : env.GEMINI_MAX_RETRIES;

  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      llmProvider: activeProviderName,
      model: activeModel,
      fallbackModel: activeFallbackModel,
      maxRetries: activeMaxRetries,
      timezone: env.TIMEZONE,
      databasePath: env.DATABASE_PATH,
      enableTelegram: env.ENABLE_TELEGRAM,
      enableWhatsApp: env.ENABLE_WHATSAPP,
      voiceReplyMode: env.VOICE_REPLY_MODE,
      voiceLanguage: env.VOICE_LANGUAGE,
      ttsProvider: env.TTS_PROVIDER,
      notionEnabled: isNotionConfigured(),
      googleCalendarEnabled: isGoogleCalendarConfigured(),
    },
    'Starting Thoth AI Agent...'
  );

  // 1. Initialize SQLite Storage (node:sqlite DatabaseSync)
  const db = new ThothDatabase(env.DATABASE_PATH);

  // 2. Channel Registry (Telegram + WhatsApp)
  const channels = new Map<ChannelType, ChannelAdapter>();

  const dispatchMessage = async (message: OutgoingMessage): Promise<void> => {
    const adapter = channels.get(message.channel);
    if (!adapter) {
      throw new Error(
        `No active channel adapter registered for channel "${message.channel}"`
      );
    }
    await adapter.sendMessage(message);
  };

  // 3. Initialize Voice Service (STT + TTS with SQLite per-user preferences)
  const voiceService = new VoiceService({
    db,
    groqApiKey: env.GROQ_API_KEY,
    groqBaseUrl: env.GROQ_BASE_URL,
    groqSttModel: env.GROQ_STT_MODEL,
    geminiApiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    ttsProvider: env.TTS_PROVIDER,
    groqTtsModel: env.GROQ_TTS_MODEL,
    groqTtsVoice: env.GROQ_TTS_VOICE,
    openaiApiKey: env.OPENAI_API_KEY,
    openaiTtsModel: env.OPENAI_TTS_MODEL,
    openaiTtsVoice: env.OPENAI_TTS_VOICE,
    elevenLabsApiKey: env.ELEVENLABS_API_KEY,
    elevenLabsVoiceId: env.ELEVENLABS_VOICE_ID,
    elevenLabsModelId: env.ELEVENLABS_MODEL_ID,
    voiceReplyMode: env.VOICE_REPLY_MODE,
    language: env.VOICE_LANGUAGE,
    logger,
  });

  // 4. Initialize Scheduler Manager & Tools
  const schedulerManager = new SchedulerManager(
    db,
    dispatchMessage,
    logger,
    env.TIMEZONE
  );

  const toolRegistry = new ToolRegistry(logger);
  toolRegistry.registerMany(createMemoryTools(db));
  toolRegistry.registerMany(createSchedulerTools(schedulerManager, db));
  toolRegistry.registerMany(createVoiceTools(voiceService));
  toolRegistry.registerMany(createClinicTools());
  toolRegistry.registerMany(createClinicalRecordTools(db));

  let patientReminderService: PatientReminderService | undefined;
  let clinicBookingService: ClinicBookingService | undefined;
  let dailyAgendaService: DailyAgendaService | undefined;

  if (isGoogleCalendarConfigured()) {
    const calendarConfig = {
      calendarId: env.GOOGLE_CALENDAR_ID,
      serviceAccountKeyPath: env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH,
      serviceAccountEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      privateKey: env.GOOGLE_PRIVATE_KEY,
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      refreshToken: env.GOOGLE_REFRESH_TOKEN,
    };

    toolRegistry.registerMany(createCalendarTools(calendarConfig));

    if (env.ENABLE_TELEGRAM) {
      patientReminderService = new PatientReminderService({
        db,
        calendarConfig,
        sendTelegramMessage: dispatchMessage,
        logger,
        timezone: env.TIMEZONE,
        hoursBefore: env.PATIENT_REMINDER_HOURS_BEFORE,
        checkCron: env.PATIENT_REMINDER_CHECK_CRON,
        adminChatId: env.TELEGRAM_ALLOWED_USER_IDS[0],
      });

      clinicBookingService = new ClinicBookingService({
        db,
        calendarConfig,
        sendTelegramMessage: dispatchMessage,
        logger,
        timezone: env.TIMEZONE,
        workDays: env.CLINIC_WORK_DAYS,
        startHour: env.CLINIC_START_HOUR,
        endHour: env.CLINIC_END_HOUR,
        slotStepMinutes: env.CLINIC_SLOT_STEP_MINUTES,
        daysAhead: env.CLINIC_BOOKING_DAYS_AHEAD,
        minLeadHours: env.CLINIC_MIN_LEAD_HOURS,
        adminChatId: env.TELEGRAM_ALLOWED_USER_IDS[0],
      });

      dailyAgendaService = new DailyAgendaService({
        db,
        calendarConfig,
        sendTelegramMessage: dispatchMessage,
        logger,
        timezone: env.TIMEZONE,
        cronExpression: env.DAILY_AGENDA_CRON,
        enabled: env.ENABLE_DAILY_AGENDA,
        adminChatId: env.TELEGRAM_ALLOWED_USER_IDS[0],
      });
    }

    // Verify live Google Calendar access on startup so sharing/permission issues show immediately
    void verifyGoogleCalendarConnection(calendarConfig).then((check) => {
      if (check.ok) {
        logger.info(
          {
            calendarId: check.calendarId,
            calendarSummary: check.summary,
          },
          '✅ Google Calendar connected and verified'
        );
      } else {
        logger.warn(
          {
            calendarId: check.calendarId,
            serviceAccountEmail: check.serviceAccountEmail,
            err: check.error,
          },
          '⚠️ Google Calendar credentials loaded, but calendar access check failed (check calendar sharing permissions)'
        );
      }
    });
  }

  if (env.ENABLE_TELEGRAM) {
    toolRegistry.registerMany(
      createPatientTools({
        db,
        sendTelegramMessage: dispatchMessage,
        patientReminderService,
      })
    );
  }

  if (isNotionConfigured()) {
    toolRegistry.registerMany(
      createNotionTools({
        apiKey: env.NOTION_API_KEY,
        databaseId: env.NOTION_TASKS_DATABASE_ID,
        titleProperty: env.NOTION_TITLE_PROPERTY,
        statusProperty: env.NOTION_STATUS_PROPERTY,
        dueDateProperty: env.NOTION_DUE_DATE_PROPERTY,
        priorityProperty: env.NOTION_PRIORITY_PROPERTY,
      })
    );
  }

  // 5. Initialize Selected LLM Provider ('groq' or 'gemini') & Prompt Builder
  const llmProvider: LLMProvider =
    activeProviderName === 'groq'
      ? new GroqProvider({
          apiKey: env.GROQ_API_KEY,
          model: env.GROQ_MODEL,
          fallbackModel: env.GROQ_FALLBACK_MODEL,
          baseUrl: env.GROQ_BASE_URL,
          maxRetries: env.GROQ_MAX_RETRIES,
          logger,
        })
      : new GeminiProvider({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          fallbackModel: env.GEMINI_FALLBACK_MODEL,
          maxRetries: env.GEMINI_MAX_RETRIES,
          logger,
        });

  const promptBuilder = new PromptBuilder(env.SYSTEM_PROMPT_PATH);

  // 6. Initialize Core Agent Orchestrator
  const orchestrator = new AgentOrchestrator({
    db,
    llm: llmProvider,
    toolRegistry,
    promptBuilder,
    logger,
    timezone: env.TIMEZONE,
    maxHistoryMessages: env.MAX_HISTORY_MESSAGES,
    maxToolIterations: env.MAX_TOOL_ITERATIONS,
  });

  const clinicInfo = {
    name: env.CLINIC_NAME,
    address: env.CLINIC_ADDRESS,
    mapsUrl: env.CLINIC_MAPS_URL || undefined,
    insurances: env.CLINIC_INSURANCES,
    pricingInfo: env.CLINIC_PRICING_INFO,
    hoursText: env.CLINIC_HOURS_TEXT,
    contactPhone: env.CLINIC_CONTACT_PHONE || undefined,
  };

  // 6. Initialize Enabled Messaging Channels
  if (env.ENABLE_TELEGRAM) {
    const telegramChannel = new TelegramChannel({
      botToken: env.TELEGRAM_BOT_TOKEN,
      allowedUserIds: env.TELEGRAM_ALLOWED_USER_IDS,
      logger,
      db,
      voiceService,
      patientReminderService,
      clinicBookingService,
      dailyAgendaService,
      clinicInfo,
      onClearSession: (chatId) => orchestrator.clearSession('telegram', chatId),
    });

    telegramChannel.onMessage(async (incoming) => {
      return await orchestrator.handleIncomingMessage(incoming);
    });

    channels.set('telegram', telegramChannel);
  }

  if (env.ENABLE_WHATSAPP) {
    const whatsappChannel = new WhatsAppChannel({
      authDir: env.WHATSAPP_AUTH_DIR,
      allowedJids: env.WHATSAPP_ALLOWED_JIDS,
      logger,
      voiceService,
      clinicInfo,
      triggerMode: env.WHATSAPP_TRIGGER_MODE,
      triggerPrefixes: env.WHATSAPP_TRIGGER_PREFIXES,
      triggerEmoji: env.WHATSAPP_TRIGGER_EMOJI,
      onClearSession: (chatId) => orchestrator.clearSession('whatsapp', chatId),
    });

    whatsappChannel.onMessage(async (incoming) => {
      return await orchestrator.handleIncomingMessage(incoming);
    });

    channels.set('whatsapp', whatsappChannel);
  }

  // 7. Start Channels, Recover Scheduled Jobs & Start Patient Reminder Monitor
  for (const adapter of channels.values()) {
    await adapter.start();
  }

  await schedulerManager.recoverJobs();
  patientReminderService?.start();
  dailyAgendaService?.start();

  logger.info(
    {
      llmProvider: llmProvider.providerName,
      model: activeModel,
      registeredTools: toolRegistry.getAllTools().map((t) => t.name),
      activeChannels: Array.from(channels.keys()),
    },
    'Thoth AI Agent is online and ready'
  );

  // 8. Graceful Shutdown Handling
  let isShuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info({ signal }, 'Received shutdown signal, closing Thoth gracefully...');

    try {
      schedulerManager.stopAll();
      patientReminderService?.stop();
      dailyAgendaService?.stop();

      for (const adapter of channels.values()) {
        await adapter.stop();
      }

      db.close();
      logger.info('Clean shutdown complete. Goodbye!');
      process.exit(0);
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Error during graceful shutdown'
      );
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.fatal(
    { err: err instanceof Error ? err.stack ?? err.message : String(err) },
    'Fatal error during Thoth bootstrap'
  );
  process.exit(1);
});
