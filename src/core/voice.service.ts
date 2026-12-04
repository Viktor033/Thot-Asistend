import { GoogleGenAI } from '@google/genai';
import type { Logger } from 'pino';
import type { ThothDatabase } from '../storage/database.js';
import type { TTSProviderType, VoiceReplyMode } from './types.js';

export type { TTSProviderType, VoiceReplyMode };

export interface VoiceServiceOptions {
  db?: ThothDatabase;
  groqApiKey?: string;
  groqBaseUrl?: string;
  groqSttModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  ttsProvider: TTSProviderType;
  groqTtsModel?: string;
  groqTtsVoice?: string;
  openaiApiKey?: string;
  openaiTtsModel?: string;
  openaiTtsVoice?: string;
  elevenLabsApiKey?: string;
  elevenLabsVoiceId?: string;
  elevenLabsModelId?: string;
  voiceReplyMode: VoiceReplyMode;
  language: string;
  logger: Logger;
}

export interface EffectiveVoiceSettings {
  language: string;
  ttsProvider: TTSProviderType;
  ttsModel: string;
  ttsVoice: string;
  sttModel: string;
  voiceReplyMode: VoiceReplyMode;
}

export interface VoiceSettingsPatch {
  language?: string;
  ttsProvider?: TTSProviderType;
  ttsModel?: string;
  ttsVoice?: string;
  sttModel?: string;
  voiceReplyMode?: VoiceReplyMode;
}

export interface SynthesizedAudio {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
}

const VOICE_REQUEST_REGEX =
  /\b(en audio|con audio|por audio|manda(?:me)? un audio|envia(?:me)? un audio|responde(?:me)? (?:con|en|por) (?:audio|voz)|nota de voz|mensaje de voz|voice note|reply with audio|speak to me|hablame)\b/i;

export const SUPPORTED_VOICE_LANGUAGES: Record<string, string> = {
  auto: 'Detección automática (STT) / Español (TTS)',
  es: 'Español (Estándar)',
  'es-AR': 'Español (Argentina)',
  'es-MX': 'Español (México)',
  'es-ES': 'Español (España)',
  'es-US': 'Español (Estados Unidos)',
  en: 'English (US)',
  'en-US': 'English (US)',
  'en-GB': 'English (UK)',
  'pt-BR': 'Português (Brasil)',
  pt: 'Português',
  fr: 'Français',
  it: 'Italiano',
  de: 'Deutsch',
  ja: '日本語',
};

export const GROQ_ORPHEUS_VOICES = [
  'troy',
  'diana',
  'hannah',
  'autumn',
  'austin',
  'daniel',
] as const;

export const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
] as const;

export class VoiceService {
  private readonly db?: ThothDatabase;
  private readonly groqApiKey: string;
  private readonly groqBaseUrl: string;
  private readonly defaultGroqSttModel: string;
  private readonly geminiApiKey: string;
  private readonly geminiModel: string;
  private readonly defaultTtsProvider: TTSProviderType;
  private readonly defaultGroqTtsModel: string;
  private readonly defaultGroqTtsVoice: string;
  private readonly openaiApiKey: string;
  private readonly defaultOpenaiTtsModel: string;
  private readonly defaultOpenaiTtsVoice: string;
  private readonly elevenLabsApiKey: string;
  private readonly defaultElevenLabsVoiceId: string;
  private readonly defaultElevenLabsModelId: string;
  public readonly defaultVoiceReplyMode: VoiceReplyMode;
  private readonly defaultLanguage: string;
  private readonly logger: Logger;
  private cachedGroqWhisperModels: string[] | null = null;

  constructor(options: VoiceServiceOptions) {
    this.db = options.db;
    this.groqApiKey = (options.groqApiKey ?? '').trim();
    this.groqBaseUrl = (
      options.groqBaseUrl ?? 'https://api.groq.com/openai/v1'
    ).replace(/\/+$/, '');
    this.defaultGroqSttModel = (
      options.groqSttModel ?? 'whisper-large-v3-turbo'
    ).trim();
    this.geminiApiKey = (options.geminiApiKey ?? '').trim();
    this.geminiModel = (options.geminiModel ?? 'gemini-2.5-flash').trim();
    this.defaultTtsProvider = options.ttsProvider;
    this.defaultGroqTtsModel = (
      options.groqTtsModel ?? 'canopylabs/orpheus-v1-english'
    ).trim();
    this.defaultGroqTtsVoice = (options.groqTtsVoice ?? 'troy').trim();
    this.openaiApiKey = (options.openaiApiKey ?? '').trim();
    this.defaultOpenaiTtsModel = (
      options.openaiTtsModel ?? 'gpt-4o-mini-tts'
    ).trim();
    this.defaultOpenaiTtsVoice = (options.openaiTtsVoice ?? 'nova').trim();
    this.elevenLabsApiKey = (options.elevenLabsApiKey ?? '').trim();
    this.defaultElevenLabsVoiceId = (
      options.elevenLabsVoiceId ?? '21m00Tcm4TlvDq8ikWAM'
    ).trim();
    this.defaultElevenLabsModelId = (
      options.elevenLabsModelId ?? 'eleven_multilingual_v2'
    ).trim();
    this.defaultVoiceReplyMode = options.voiceReplyMode;
    this.defaultLanguage = (options.language || 'es').trim();
    this.logger = options.logger;
  }

  /**
   * Returns effective voice/language settings for a user by merging SQLite overrides over `.env` defaults.
   */
  public getEffectiveSettings(userId?: string): EffectiveVoiceSettings {
    const saved = userId ? this.db?.getUserVoicePreferences(userId) : null;
    const provider: TTSProviderType =
      saved?.ttsProvider ?? this.defaultTtsProvider;

    const defaultModelForProvider = this.getDefaultModelForProvider(provider);
    const defaultVoiceForProvider = this.getDefaultVoiceForProvider(provider);

    return {
      language: saved?.language ?? this.defaultLanguage,
      ttsProvider: provider,
      ttsModel: saved?.ttsModel ?? defaultModelForProvider,
      ttsVoice: saved?.ttsVoice ?? defaultVoiceForProvider,
      sttModel: saved?.sttModel ?? this.defaultGroqSttModel,
      voiceReplyMode: saved?.voiceReplyMode ?? this.defaultVoiceReplyMode,
    };
  }

  /**
   * Updates per-user voice settings persistently in SQLite.
   */
  public updateUserSettings(
    userId: string,
    patch: VoiceSettingsPatch
  ): EffectiveVoiceSettings {
    if (!this.db) {
      throw new Error('La base de datos no está disponible para guardar preferencias de voz.');
    }

    const sanitized: {
      language?: string | null;
      ttsProvider?: TTSProviderType | null;
      ttsModel?: string | null;
      ttsVoice?: string | null;
      sttModel?: string | null;
      voiceReplyMode?: VoiceReplyMode | null;
    } = {};

    if (patch.language !== undefined) {
      sanitized.language = this.normalizeLanguageCode(patch.language);
    }

    if (patch.ttsProvider !== undefined) {
      const normalizedProvider = patch.ttsProvider.trim().toLowerCase() as TTSProviderType;
      if (!['google', 'groq', 'openai', 'elevenlabs'].includes(normalizedProvider)) {
        throw new Error(
          `Proveedor TTS no soportado: "${patch.ttsProvider}". Opciones: google, groq, openai, elevenlabs.`
        );
      }

      if (normalizedProvider === 'openai' && !this.openaiApiKey) {
        throw new Error(
          'Para usar el proveedor de voz "openai" primero configurá OPENAI_API_KEY en tu archivo .env.'
        );
      }
      if (normalizedProvider === 'elevenlabs' && !this.elevenLabsApiKey) {
        throw new Error(
          'Para usar el proveedor de voz "elevenlabs" primero configurá ELEVENLABS_API_KEY en tu archivo .env.'
        );
      }
      if (normalizedProvider === 'groq' && !this.groqApiKey) {
        throw new Error(
          'Para usar el proveedor de voz "groq" primero configurá GROQ_API_KEY en tu archivo .env.'
        );
      }

      sanitized.ttsProvider = normalizedProvider;

      // Reset model/voice overrides to the new provider's defaults unless explicitly set in the same patch
      if (patch.ttsModel === undefined) {
        sanitized.ttsModel = this.getDefaultModelForProvider(normalizedProvider);
      }
      if (patch.ttsVoice === undefined) {
        sanitized.ttsVoice = this.getDefaultVoiceForProvider(normalizedProvider);
      }
    }

    if (patch.ttsModel !== undefined) {
      sanitized.ttsModel = patch.ttsModel.trim();
    }
    if (patch.ttsVoice !== undefined) {
      sanitized.ttsVoice = patch.ttsVoice.trim();
    }
    if (patch.sttModel !== undefined) {
      sanitized.sttModel = patch.sttModel.trim();
    }
    if (patch.voiceReplyMode !== undefined) {
      const mode = patch.voiceReplyMode.trim().toLowerCase() as VoiceReplyMode;
      if (!['on_voice', 'always', 'never'].includes(mode)) {
        throw new Error(
          `Modo de respuesta por voz inválido: "${patch.voiceReplyMode}". Opciones: on_voice, always, never.`
        );
      }
      sanitized.voiceReplyMode = mode;
    }

    this.db.upsertUserVoicePreferences(userId, sanitized);
    const updated = this.getEffectiveSettings(userId);

    this.logger.info(
      { userId, voiceSettings: updated },
      '[VOICE] Updated user voice & language settings'
    );

    return updated;
  }

  public resetUserSettings(userId: string): EffectiveVoiceSettings {
    this.db?.resetUserVoicePreferences(userId);
    return this.getEffectiveSettings(userId);
  }

  /**
   * Returns which TTS providers currently have valid credentials configured.
   */
  public getAvailableProviders(): Record<TTSProviderType, boolean> {
    return {
      google: true,
      groq: Boolean(this.groqApiKey),
      openai: Boolean(this.openaiApiKey),
      elevenlabs: Boolean(this.elevenLabsApiKey),
    };
  }

  /**
   * Formats a mobile-friendly summary of current voice & language settings for Telegram/WhatsApp.
   */
  public formatSettingsSummary(userId: string): string {
    const s = this.getEffectiveSettings(userId);
    const providers = this.getAvailableProviders();
    const providerList = (Object.entries(providers) as Array<[TTSProviderType, boolean]>)
      .map(([name, ready]) => `${name} (${ready ? 'listo' : 'falta API key'})`)
      .join(', ');

    return [
      '🎙️ *Configuración de Voz e Idioma*',
      '',
      `• *Idioma*: \`${s.language}\` (${SUPPORTED_VOICE_LANGUAGES[s.language] ?? 'Personalizado'})`,
      `• *Proveedor de voz (TTS)*: \`${s.ttsProvider}\``,
      `• *Modelo TTS*: \`${s.ttsModel}\``,
      `• *Voz*: \`${s.ttsVoice}\``,
      `• *Modelo para escuchar (STT)*: \`${s.sttModel}\``,
      `• *Modo de respuesta*: \`${s.voiceReplyMode}\``,
      '',
      `• *Proveedores disponibles*: ${providerList}`,
      '',
      '*Comandos rápidos:*',
      '• `/voice lang es-AR` (o `es`, `es-MX`, `es-ES`, `en-US`, `pt-BR`, `auto`)',
      '• `/voice provider google` (o `groq`, `openai`, `elevenlabs`)',
      '• `/voice voice troy` (o `diana`, `hannah`, `nova`, etc.)',
      '• `/voice model <nombre_modelo>`',
      '• `/voice stt whisper-large-v3-turbo` (o `whisper-large-v3`)',
      '• `/voice mode on_voice` (o `always`, `never`)',
      '• `/voice reset` (restaurar valores de `.env`)',
      '',
      '_También podés pedírmelo hablando o escribiendo normal, ej: "cambiá el idioma a inglés" o "respondeme siempre con audio"._',
    ].join('\n');
  }

  /**
   * Handles the `/voice` slash command across both Telegram and WhatsApp.
   */
  public handleVoiceCommand(userId: string, rawArgs: string): string {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      return this.formatSettingsSummary(userId);
    }

    const [subcommandRaw, ...rest] = trimmed.split(/\s+/);
    const subcommand = (subcommandRaw ?? '').toLowerCase();
    const value = rest.join(' ').trim();

    try {
      if (subcommand === 'reset') {
        const defaults = this.resetUserSettings(userId);
        return `🔄 Preferencias de voz restauradas a los valores por defecto (\`${defaults.ttsProvider}\` / idioma \`${defaults.language}\` / modo \`${defaults.voiceReplyMode}\`).`;
      }

      if (!value) {
        return `⚠️ Falta el valor para \`/voice ${subcommand}\`.\n\n${this.formatSettingsSummary(userId)}`;
      }

      switch (subcommand) {
        case 'lang':
        case 'idioma':
        case 'language': {
          const updated = this.updateUserSettings(userId, { language: value });
          return `🌐 Idioma actualizado a *${updated.language}* (${SUPPORTED_VOICE_LANGUAGES[updated.language] ?? 'Personalizado'}).`;
        }
        case 'provider':
        case 'proveedor':
        case 'tts': {
          const updated = this.updateUserSettings(userId, {
            ttsProvider: value.toLowerCase() as TTSProviderType,
          });
          return `🔊 Proveedor de voz cambiado a *${updated.ttsProvider}* (modelo: \`${updated.ttsModel}\`, voz: \`${updated.ttsVoice}\`).`;
        }
        case 'model':
        case 'modelo': {
          const updated = this.updateUserSettings(userId, { ttsModel: value });
          return `🧠 Modelo de voz (TTS) actualizado a \`${updated.ttsModel}\` (proveedor: *${updated.ttsProvider}*).`;
        }
        case 'voice':
        case 'voz': {
          const updated = this.updateUserSettings(userId, { ttsVoice: value });
          return `🗣️ Voz actualizada a \`${updated.ttsVoice}\` (proveedor: *${updated.ttsProvider}*).`;
        }
        case 'stt':
        case 'whisper': {
          const updated = this.updateUserSettings(userId, { sttModel: value });
          return `👂 Modelo para escuchar audios (STT) actualizado a \`${updated.sttModel}\`.`;
        }
        case 'mode':
        case 'modo': {
          const updated = this.updateUserSettings(userId, {
            voiceReplyMode: value.toLowerCase() as VoiceReplyMode,
          });
          return `⚙️ Modo de respuesta por voz actualizado a *${updated.voiceReplyMode}*.`;
        }
        default:
          return `⚠️ Subcomando desconocido: \`${subcommand}\`.\n\n${this.formatSettingsSummary(userId)}`;
      }
    } catch (err) {
      return `⚠️ ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /**
   * Decides whether a given turn should include an audio voice reply.
   */
  public shouldReplyWithAudio(params: {
    userId?: string;
    incomingWasAudio: boolean;
    userText: string;
  }): boolean {
    const settings = this.getEffectiveSettings(params.userId);
    if (settings.voiceReplyMode === 'never') return false;
    if (settings.voiceReplyMode === 'always') return true;
    return params.incomingWasAudio || VOICE_REQUEST_REGEX.test(params.userText);
  }

  /**
   * Transcribes an incoming audio buffer (OGG/Opus, MP3, M4A, WAV) to text.
   * Primary: Groq Whisper API (user's selected STT model + auto-discovery fallback).
   * Fallback: Gemini multimodal audio transcription if GEMINI_API_KEY is available.
   */
  public async transcribeAudio(params: {
    buffer: Buffer;
    mimeType: string;
    fileName?: string;
    userId?: string;
  }): Promise<string> {
    const settings = this.getEffectiveSettings(params.userId);
    const cleanMime = params.mimeType.split(';')[0]?.trim() || 'audio/ogg';
    const fileName = this.normalizeAudioFileName(params.fileName, cleanMime);

    this.logger.info(
      {
        userId: params.userId ?? null,
        bytes: params.buffer.length,
        mimeType: cleanMime,
        originalFileName: params.fileName ?? null,
        fileName,
        sttModel: settings.sttModel,
        language: settings.language,
      },
      '[VOICE-STT] Transcribing incoming audio message...'
    );

    const errors: string[] = [];

    // 1. Try Groq Whisper API (fast, accurate, supports Spanish & multilingual)
    if (this.groqApiKey) {
      const candidateModels = await this.getGroqWhisperCandidateModels(
        settings.sttModel
      );
      for (const model of candidateModels) {
        try {
          const transcript = await this.transcribeWithGroq({
            buffer: params.buffer,
            mimeType: cleanMime,
            fileName,
            model,
            language: settings.language,
          });
          if (transcript) {
            this.logger.info(
              {
                provider: 'groq',
                model,
                language: settings.language,
                transcriptPreview: transcript.slice(0, 120),
              },
              '[VOICE-STT] Audio transcribed successfully'
            );
            return transcript;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Groq(${model}): ${msg}`);
          this.logger.warn(
            { model, err: msg },
            '[VOICE-STT] Groq Whisper transcription attempt failed'
          );
        }
      }
    }

    // 2. Fallback to Gemini multimodal audio transcription if configured
    if (this.geminiApiKey) {
      try {
        const transcript = await this.transcribeWithGemini({
          buffer: params.buffer,
          mimeType: cleanMime,
        });
        if (transcript) {
          this.logger.info(
            {
              provider: 'gemini',
              model: this.geminiModel,
              transcriptPreview: transcript.slice(0, 120),
            },
            '[VOICE-STT] Audio transcribed successfully via Gemini fallback'
          );
          return transcript;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Gemini: ${msg}`);
        this.logger.warn(
          { err: msg },
          '[VOICE-STT] Gemini audio transcription fallback failed'
        );
      }
    }

    throw new Error(
      `No pude transcribir el audio recibido. Verificá que tu cuenta tenga un modelo Whisper habilitado en Groq o una clave válida de Gemini. (${errors.join(' | ')})`
    );
  }

  /**
   * Synthesizes a reply text into an audio Buffer ready for Telegram / WhatsApp,
   * honoring the user's chosen TTS provider, voice model, voice name, and language.
   */
  public async synthesizeSpeech(
    text: string,
    userId?: string
  ): Promise<SynthesizedAudio> {
    const settings = this.getEffectiveSettings(userId);
    const speakableText = this.prepareTextForSpeech(text);
    if (!speakableText) {
      throw new Error('No hay texto utilizable para generar audio.');
    }

    this.logger.info(
      {
        userId: userId ?? null,
        provider: settings.ttsProvider,
        model: settings.ttsModel,
        voice: settings.ttsVoice,
        language: settings.language,
        chars: speakableText.length,
      },
      '[VOICE-TTS] Synthesizing voice reply...'
    );

    if (settings.ttsProvider === 'groq' && this.groqApiKey) {
      try {
        return await this.synthesizeWithGroq(
          speakableText,
          settings.ttsModel,
          settings.ttsVoice
        );
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[VOICE-TTS] Groq TTS failed — falling back to Google TTS'
        );
      }
    }

    if (settings.ttsProvider === 'openai' && this.openaiApiKey) {
      try {
        return await this.synthesizeWithOpenAI(
          speakableText,
          settings.ttsModel,
          settings.ttsVoice
        );
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[VOICE-TTS] OpenAI TTS failed — falling back to Google TTS'
        );
      }
    }

    if (settings.ttsProvider === 'elevenlabs' && this.elevenLabsApiKey) {
      try {
        return await this.synthesizeWithElevenLabs(
          speakableText,
          settings.ttsModel,
          settings.ttsVoice
        );
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[VOICE-TTS] ElevenLabs TTS failed — falling back to Google TTS'
        );
      }
    }

    return await this.synthesizeWithGoogleTTS(speakableText, settings.language);
  }

  private getDefaultModelForProvider(provider: TTSProviderType): string {
    switch (provider) {
      case 'groq':
        return this.defaultGroqTtsModel;
      case 'openai':
        return this.defaultOpenaiTtsModel;
      case 'elevenlabs':
        return this.defaultElevenLabsModelId;
      case 'google':
      default:
        return 'google-translate-tts';
    }
  }

  private getDefaultVoiceForProvider(provider: TTSProviderType): string {
    switch (provider) {
      case 'groq':
        return this.defaultGroqTtsVoice;
      case 'openai':
        return this.defaultOpenaiTtsVoice;
      case 'elevenlabs':
        return this.defaultElevenLabsVoiceId;
      case 'google':
      default:
        return 'default';
    }
  }

  private normalizeLanguageCode(raw: string): string {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();

    const aliases: Record<string, string> = {
      auto: 'auto',
      automatico: 'auto',
      automático: 'auto',
      español: 'es',
      espanol: 'es',
      spanish: 'es',
      argentina: 'es-AR',
      'español argentina': 'es-AR',
      mexico: 'es-MX',
      méxico: 'es-MX',
      españa: 'es-ES',
      spain: 'es-ES',
      ingles: 'en-US',
      inglés: 'en-US',
      english: 'en-US',
      portugues: 'pt-BR',
      portugués: 'pt-BR',
      portuguese: 'pt-BR',
      brasil: 'pt-BR',
      frances: 'fr',
      francés: 'fr',
      french: 'fr',
      italiano: 'it',
      italian: 'it',
      aleman: 'de',
      alemán: 'de',
      german: 'de',
      japones: 'ja',
      japonés: 'ja',
      japanese: 'ja',
    };

    if (aliases[lower]) {
      return aliases[lower];
    }

    // Format BCP-47 tags cleanly like es-AR, en-US, pt-BR
    if (/^[a-z]{2}-[a-z]{2}$/i.test(trimmed)) {
      const [lang, region] = trimmed.split('-');
      return `${lang!.toLowerCase()}-${region!.toUpperCase()}`;
    }

    if (/^[a-z]{2}$/i.test(trimmed)) {
      return trimmed.toLowerCase();
    }

    return trimmed;
  }

  private async getGroqWhisperCandidateModels(
    preferredModel: string
  ): Promise<string[]> {
    const candidates = new Set<string>([
      preferredModel,
      'whisper-large-v3-turbo',
      'whisper-large-v3',
    ]);

    if (this.cachedGroqWhisperModels === null) {
      try {
        const res = await fetch(`${this.groqBaseUrl}/models`, {
          headers: { Authorization: `Bearer ${this.groqApiKey}` },
        });
        if (res.ok) {
          const json = (await res.json()) as {
            data?: Array<{ id?: string }>;
          };
          this.cachedGroqWhisperModels = (json.data ?? [])
            .map((m) => m.id ?? '')
            .filter((id) => id.toLowerCase().includes('whisper'));
        } else {
          this.cachedGroqWhisperModels = [];
        }
      } catch {
        this.cachedGroqWhisperModels = [];
      }
    }

    if (this.cachedGroqWhisperModels.length > 0) {
      const ordered: string[] = [];
      if (this.cachedGroqWhisperModels.includes(preferredModel)) {
        ordered.push(preferredModel);
      }
      for (const m of this.cachedGroqWhisperModels) {
        if (!ordered.includes(m)) ordered.push(m);
      }
      return ordered;
    }

    return Array.from(candidates);
  }

  private async transcribeWithGroq(params: {
    buffer: Buffer;
    mimeType: string;
    fileName: string;
    model: string;
    language: string;
  }): Promise<string> {
    const formData = new FormData();
    const audioBlob = new Blob([new Uint8Array(params.buffer)], {
      type: params.mimeType,
    });

    formData.append('file', audioBlob, params.fileName);
    formData.append('model', params.model);
    formData.append('response_format', 'json');

    // Only pin ISO-639-1 language code when not set to 'auto'
    if (params.language && params.language.toLowerCase() !== 'auto') {
      formData.append('language', params.language.slice(0, 2).toLowerCase());
    }

    const response = await fetch(`${this.groqBaseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.groqApiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`HTTP ${response.status}: ${body}`);
    }

    const data = (await response.json()) as { text?: string };
    return (data.text ?? '').trim();
  }

  private async transcribeWithGemini(params: {
    buffer: Buffer;
    mimeType: string;
  }): Promise<string> {
    const client = new GoogleGenAI({ apiKey: this.geminiApiKey });
    const response = await client.models.generateContent({
      model: this.geminiModel,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: 'Transcribí exactamente el contenido hablado de este audio en su idioma original. Devolvé únicamente la transcripción, sin comentarios adicionales.',
            },
            {
              inlineData: {
                mimeType: params.mimeType,
                data: params.buffer.toString('base64'),
              },
            },
          ],
        },
      ],
    });

    return (response.text ?? '').trim();
  }

  private async synthesizeWithGroq(
    text: string,
    model: string,
    voice: string
  ): Promise<SynthesizedAudio> {
    const response = await fetch(`${this.groqBaseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.groqApiKey}`,
      },
      body: JSON.stringify({
        model,
        voice,
        input: text.slice(0, 1000),
        response_format: 'wav',
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Groq TTS HTTP ${response.status}: ${body}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType: 'audio/wav',
      fileName: 'thoth-reply.wav',
    };
  }

  private async synthesizeWithOpenAI(
    text: string,
    model: string,
    voice: string
  ): Promise<SynthesizedAudio> {
    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.openaiApiKey}`,
      },
      body: JSON.stringify({
        model,
        voice,
        input: text.slice(0, 4000),
        response_format: 'mp3',
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI TTS HTTP ${response.status}: ${body}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType: 'audio/mpeg',
      fileName: 'thoth-reply.mp3',
    };
  }

  private async synthesizeWithElevenLabs(
    text: string,
    modelId: string,
    voiceId: string
  ): Promise<SynthesizedAudio> {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': this.elevenLabsApiKey,
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: text.slice(0, 2500),
          model_id: modelId,
        }),
      }
    );

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`ElevenLabs TTS HTTP ${response.status}: ${body}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType: 'audio/mpeg',
      fileName: 'thoth-reply.mp3',
    };
  }

  /**
   * Generates a natural MP3 audio Buffer using Google Translate TTS endpoints,
   * preserving regional accents (e.g. `es-AR`, `es-ES`, `es-MX`, `en-GB`, `pt-BR`).
   */
  private async synthesizeWithGoogleTTS(
    text: string,
    language: string
  ): Promise<SynthesizedAudio> {
    const truncated =
      text.length > 1200 ? `${text.slice(0, 1180).trim()}...` : text;
    const chunks = this.splitTextForTTS(truncated, 180);
    const buffers: Buffer[] = [];
    const langCode =
      !language || language.toLowerCase() === 'auto' ? 'es' : language;

    for (const chunk of chunks) {
      const url = new URL('https://translate.google.com/translate_tts');
      url.searchParams.set('ie', 'UTF-8');
      url.searchParams.set('client', 'tw-ob');
      url.searchParams.set('tl', langCode);
      url.searchParams.set('q', chunk);

      const response = await fetch(url.toString(), {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        },
      });

      if (!response.ok) {
        throw new Error(`Google TTS HTTP ${response.status}`);
      }

      const arrBuf = await response.arrayBuffer();
      buffers.push(Buffer.from(arrBuf));
    }

    return {
      buffer: Buffer.concat(buffers),
      mimeType: 'audio/mpeg',
      fileName: 'thoth-reply.mp3',
    };
  }

  /**
   * Strips Markdown symbols, raw URLs, code fences, and bot prefixes so TTS reads smoothly.
   */
  private prepareTextForSpeech(rawText: string): string {
    return rawText
      .replace(/^🤖\s*\*?Thoth:?\*?\s*/i, '')
      .replace(/```[\s\S]*?```/g, ' bloque de código ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' enlace ')
      .replace(/[*_~#>]/g, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private splitTextForTTS(text: string, maxLen: number): string[] {
    if (text.length <= maxLen) return [text];

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        chunks.push(remaining);
        break;
      }

      const slice = remaining.slice(0, maxLen);
      let splitAt = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('; '),
        slice.lastIndexOf(', ')
      );

      if (splitAt > 40) {
        splitAt += 1;
      } else {
        splitAt = slice.lastIndexOf(' ');
      }

      if (splitAt <= 0) {
        splitAt = maxLen;
      }

      chunks.push(remaining.slice(0, splitAt).trim());
      remaining = remaining.slice(splitAt).trim();
    }

    return chunks.filter(Boolean);
  }

  private normalizeAudioFileName(
    rawFileName: string | undefined,
    mimeType: string
  ): string {
    const allowedExts = new Set([
      'flac',
      'mp3',
      'mp4',
      'mpeg',
      'mpga',
      'm4a',
      'ogg',
      'opus',
      'wav',
      'webm',
    ]);

    const fallbackExt = this.extensionFromMimeType(mimeType);
    if (!rawFileName) {
      return `voice.${fallbackExt}`;
    }

    const baseName = rawFileName.split(/[\\/]/).pop() || 'voice';
    const lastDot = baseName.lastIndexOf('.');
    const stem = lastDot > 0 ? baseName.slice(0, lastDot) : baseName;
    const rawExt = lastDot > 0 ? baseName.slice(lastDot + 1).toLowerCase() : '';

    // Telegram sends voice notes as `.oga` (Ogg Opus), which Groq rejects unless renamed to `.ogg`
    if (rawExt === 'oga') {
      return `${stem}.ogg`;
    }

    if (allowedExts.has(rawExt)) {
      return `${stem}.${rawExt}`;
    }

    return `${stem}.${fallbackExt}`;
  }

  private extensionFromMimeType(mimeType: string): string {
    const normalized = mimeType.toLowerCase();
    if (normalized.includes('flac')) return 'flac';
    if (normalized.includes('ogg') || normalized.includes('opus')) return 'ogg';
    if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
    if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
    if (normalized.includes('wav')) return 'wav';
    if (normalized.includes('webm')) return 'webm';
    return 'ogg';
  }
}
