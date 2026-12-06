import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ override: true });

const booleanFlag = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === '') return defaultValue;
      return ['true', '1', 'yes', 'on'].includes(val.trim().toLowerCase());
    });

const commaSeparatedList = z
  .string()
  .optional()
  .default('')
  .transform((val) =>
    val
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  );

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    TIMEZONE: z.string().min(1).default('UTC'),

    // Storage & Prompt Paths
    DATABASE_PATH: z.string().min(1).default('./data/thoth.db'),
    SYSTEM_PROMPT_PATH: z.string().min(1).default('./prompts/system.md'),
    MAX_HISTORY_MESSAGES: z.coerce.number().int().min(2).max(200).default(12),
    MAX_TOOL_ITERATIONS: z.coerce.number().int().min(1).max(25).default(8),

    // LLM Provider Selection ('gemini' | 'groq' | 'auto')
    LLM_PROVIDER: z
      .enum(['gemini', 'groq', 'auto'])
      .optional()
      .default('auto'),

    // Gemini LLM configuration
    GEMINI_API_KEY: z.string().optional().default(''),
    GEMINI_MODEL: z.string().min(1).default('gemini-3.8-flash'),
    GEMINI_FALLBACK_MODEL: z.string().optional().default(''),
    GEMINI_MAX_RETRIES: z.coerce.number().int().min(1).max(6).default(3),

    // Groq LLM configuration (OpenAI-compatible endpoint: https://api.groq.com/openai/v1)
    GROQ_API_KEY: z.string().optional().default(''),
    GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
    GROQ_FALLBACK_MODEL: z.string().optional().default('openai/gpt-oss-20b'),
    GROQ_BASE_URL: z
      .string()
      .min(1)
      .default('https://api.groq.com/openai/v1'),
    GROQ_MAX_RETRIES: z.coerce.number().int().min(1).max(6).default(3),

    // Voice & Audio (STT + TTS)
    VOICE_REPLY_MODE: z
      .enum(['on_voice', 'always', 'never'])
      .optional()
      .default('on_voice'),
    VOICE_LANGUAGE: z.string().min(2).default('es'),
    GROQ_STT_MODEL: z.string().min(1).default('whisper-large-v3-turbo'),
    TTS_PROVIDER: z
      .enum(['google', 'groq', 'openai', 'elevenlabs'])
      .optional()
      .default('google'),
    GROQ_TTS_MODEL: z.string().min(1).default('canopylabs/orpheus-v1-english'),
    GROQ_TTS_VOICE: z.string().min(1).default('troy'),

    // Optional OpenAI TTS configuration (used if TTS_PROVIDER=openai)
    OPENAI_API_KEY: z.string().optional().default(''),
    OPENAI_TTS_MODEL: z.string().min(1).default('gpt-4o-mini-tts'),
    OPENAI_TTS_VOICE: z.string().min(1).default('nova'),

    // Optional ElevenLabs TTS configuration (used if TTS_PROVIDER=elevenlabs)
    ELEVENLABS_API_KEY: z.string().optional().default(''),
    ELEVENLABS_VOICE_ID: z.string().min(1).default('21m00Tcm4TlvDq8ikWAM'),
    ELEVENLABS_MODEL_ID: z.string().min(1).default('eleven_multilingual_v2'),

    // Channel Feature Flags
    ENABLE_TELEGRAM: booleanFlag(true),
    ENABLE_WHATSAPP: booleanFlag(false),

    // Telegram Bot configuration (required only when ENABLE_TELEGRAM=true)
    TELEGRAM_BOT_TOKEN: z.string().optional().default(''),
    TELEGRAM_ALLOWED_USER_IDS: commaSeparatedList,

    // WhatsApp configuration (used when ENABLE_WHATSAPP=true)
    WHATSAPP_AUTH_DIR: z.string().min(1).default('./auth_whatsapp'),
    WHATSAPP_ALLOWED_JIDS: commaSeparatedList,
    WHATSAPP_TRIGGER_MODE: z
      .enum(['selected', 'all'])
      .optional()
      .default('selected'),
    WHATSAPP_TRIGGER_PREFIXES: z
      .string()
      .optional()
      .default('thoth,!thoth,/t')
      .transform((val) =>
        val
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean)
      ),
    WHATSAPP_TRIGGER_EMOJI: z.string().min(1).default('🤖'),

    // Optional Notion configuration
    NOTION_API_KEY: z.string().optional().default(''),
    NOTION_TASKS_DATABASE_ID: z.string().optional().default(''),
    NOTION_TITLE_PROPERTY: z.string().default('Name'),
    NOTION_STATUS_PROPERTY: z.string().default('Status'),
    NOTION_DUE_DATE_PROPERTY: z.string().default('Due Date'),
    NOTION_PRIORITY_PROPERTY: z.string().default('Priority'),

    // Optional Google Calendar configuration (Service Account OR OAuth2)
    GOOGLE_CALENDAR_ID: z.string().optional().default('primary'),
    GOOGLE_SERVICE_ACCOUNT_KEY_PATH: z.string().optional().default(''),
    GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string().optional().default(''),
    GOOGLE_PRIVATE_KEY: z.string().optional().default(''),
    GOOGLE_CLIENT_ID: z.string().optional().default(''),
    GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
    GOOGLE_REFRESH_TOKEN: z.string().optional().default(''),

    // Automated Patient Appointment Reminders (Telegram + Google Calendar)
    PATIENT_REMINDER_HOURS_BEFORE: z.coerce.number().min(1).max(72).default(12),
    PATIENT_REMINDER_CHECK_CRON: z.string().min(1).default('*/10 * * * *'),

    // Clinic Self-Service Booking Business Hours
    CLINIC_WORK_DAYS: z
      .string()
      .optional()
      .default('1,2,3,4,5')
      .transform((val) =>
        val
          .split(',')
          .map((d) => Number(d.trim()))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      ),
    CLINIC_START_HOUR: z.coerce.number().int().min(0).max(23).default(9),
    CLINIC_END_HOUR: z.coerce.number().int().min(1).max(24).default(19),
    CLINIC_SLOT_STEP_MINUTES: z.coerce.number().int().min(15).max(120).default(60),
    CLINIC_BOOKING_DAYS_AHEAD: z.coerce.number().int().min(1).max(14).default(7),
    CLINIC_MIN_LEAD_HOURS: z.coerce.number().min(0).max(48).default(2),

    // Automated Daily Morning Agenda Summary (Telegram)
    ENABLE_DAILY_AGENDA: booleanFlag(true),
    DAILY_AGENDA_CRON: z.string().min(1).default('0 8 * * *'),

    // Clinic Public Info Menu (Location, Health Insurance, Pricing, Hours)
    CLINIC_NAME: z.string().min(1).default('Consultorio Kinesiológico'),
    CLINIC_ADDRESS: z
      .string()
      .min(1)
      .default('Configurá CLINIC_ADDRESS en tu archivo .env'),
    CLINIC_MAPS_URL: z.string().optional().default(''),
    CLINIC_INSURANCES: z
      .string()
      .min(1)
      .default('OSDE, Swiss Medical, Galeno, IOSCOR y atención Particular'),
    CLINIC_PRICING_INFO: z
      .string()
      .min(1)
      .default('Efectivo, transferencia y Mercado Pago. Consultá aranceles vigentes.'),
    CLINIC_HOURS_TEXT: z
      .string()
      .min(1)
      .default('Lunes a Viernes de 09:00 a 19:00 hs'),
    CLINIC_CONTACT_PHONE: z.string().optional().default(''),
  })
  .superRefine((data, ctx) => {
    const resolvedProvider =
      data.LLM_PROVIDER === 'auto'
        ? data.GROQ_API_KEY
          ? 'groq'
          : 'gemini'
        : data.LLM_PROVIDER;

    if (resolvedProvider === 'groq' && !data.GROQ_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GROQ_API_KEY'],
        message: 'GROQ_API_KEY is required when LLM_PROVIDER=groq.',
      });
    }

    if (resolvedProvider === 'gemini' && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when LLM_PROVIDER=gemini.',
      });
    }

    if (!data.ENABLE_TELEGRAM && !data.ENABLE_WHATSAPP) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ENABLE_TELEGRAM'],
        message:
          'At least one messaging channel must be enabled (ENABLE_TELEGRAM=true or ENABLE_WHATSAPP=true).',
      });
    }

    if (data.ENABLE_TELEGRAM) {
      if (!data.TELEGRAM_BOT_TOKEN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_BOT_TOKEN'],
          message: 'TELEGRAM_BOT_TOKEN is required when ENABLE_TELEGRAM=true.',
        });
      }
      if (data.TELEGRAM_ALLOWED_USER_IDS.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_ALLOWED_USER_IDS'],
          message:
            'TELEGRAM_ALLOWED_USER_IDS must contain at least one numeric user ID when ENABLE_TELEGRAM=true.',
        });
      }
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

function loadEnv(): EnvConfig {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('❌ Invalid environment configuration:');
    for (const issue of parsed.error.issues) {
      console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
  }

  return parsed.data;
}

export const env: EnvConfig = loadEnv();

export const resolveActiveLLMProvider = (): 'gemini' | 'groq' => {
  if (env.LLM_PROVIDER === 'groq') return 'groq';
  if (env.LLM_PROVIDER === 'gemini') return 'gemini';
  return env.GROQ_API_KEY ? 'groq' : 'gemini';
};

export const isNotionConfigured = (): boolean =>
  Boolean(env.NOTION_API_KEY && env.NOTION_TASKS_DATABASE_ID);

export const isGoogleCalendarConfigured = (): boolean => {
  const hasKeyFile = Boolean(
    env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH &&
      fs.existsSync(path.resolve(process.cwd(), env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH))
  );
  const hasInlineServiceAccount = Boolean(
    env.GOOGLE_SERVICE_ACCOUNT_EMAIL && env.GOOGLE_PRIVATE_KEY
  );
  const hasOAuth = Boolean(
    env.GOOGLE_CLIENT_ID &&
      env.GOOGLE_CLIENT_SECRET &&
      env.GOOGLE_REFRESH_TOKEN
  );
  return hasKeyFile || hasInlineServiceAccount || hasOAuth;
};
