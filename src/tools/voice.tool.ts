import type {
  AgentContext,
  ToolDefinition,
  ToolExecutionResult,
  TTSProviderType,
  VoiceReplyMode,
} from '../core/types.js';
import {
  GROQ_ORPHEUS_VOICES,
  OPENAI_TTS_VOICES,
  SUPPORTED_VOICE_LANGUAGES,
  type VoiceService,
} from '../core/voice.service.js';

interface ConfigureVoiceArgs {
  language?: string;
  ttsProvider?: TTSProviderType;
  ttsModel?: string;
  ttsVoice?: string;
  sttModel?: string;
  voiceReplyMode?: VoiceReplyMode;
  reset?: boolean;
}

export function createVoiceTools(
  voiceService: VoiceService
): ToolDefinition<any>[] {
  const getVoiceSettingsTool: ToolDefinition<Record<string, never>> = {
    name: 'get_voice_settings',
    description:
      'Gets the current voice, language, TTS provider/model/voice, STT Whisper model, and voice reply mode settings for this user, along with all available options.',
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: (_args: Record<string, never>, context: AgentContext): ToolExecutionResult => {
      const current = voiceService.getEffectiveSettings(context.userId);
      const availableProviders = voiceService.getAvailableProviders();

      return {
        success: true,
        data: {
          currentSettings: current,
          availableProviders,
          supportedLanguages: SUPPORTED_VOICE_LANGUAGES,
          groqVoices: GROQ_ORPHEUS_VOICES,
          openaiVoices: OPENAI_TTS_VOICES,
          sttModels: ['whisper-large-v3-turbo', 'whisper-large-v3'],
          voiceReplyModes: ['on_voice', 'always', 'never'],
        },
      };
    },
  };

  const configureVoiceTool: ToolDefinition<ConfigureVoiceArgs> = {
    name: 'configure_voice',
    description:
      'Updates the user persistent voice and language preferences: spoken language/accent (e.g. es, es-AR, es-MX, es-ES, en-US, en-GB, pt-BR, fr, auto), TTS provider (google, groq, openai, elevenlabs), TTS model, voice name/ID, STT Whisper model, or voice reply mode (on_voice, always, never).',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          description:
            'Language/accent code for speech recognition & voice replies (e.g. "es", "es-AR", "es-MX", "es-ES", "en-US", "en-GB", "pt-BR", "fr", "it", "de", "auto").',
        },
        ttsProvider: {
          type: 'string',
          enum: ['google', 'groq', 'openai', 'elevenlabs'],
          description:
            'Text-to-Speech provider: "google" (multilingual/Spanish, free), "groq" (Orpheus English/Arabic), "openai" (requires OPENAI_API_KEY), or "elevenlabs" (requires ELEVENLABS_API_KEY).',
        },
        ttsModel: {
          type: 'string',
          description:
            'Specific TTS model ID (e.g. "canopylabs/orpheus-v1-english", "gpt-4o-mini-tts", "tts-1", "eleven_multilingual_v2").',
        },
        ttsVoice: {
          type: 'string',
          description:
            'Specific voice name or ID (e.g. Groq: troy/diana/hannah/autumn/austin/daniel; OpenAI: nova/alloy/echo/onyx/shimmer; ElevenLabs: voice_id).',
        },
        sttModel: {
          type: 'string',
          description:
            'Speech-to-Text Whisper model for listening to audios (e.g. "whisper-large-v3-turbo" or "whisper-large-v3").',
        },
        voiceReplyMode: {
          type: 'string',
          enum: ['on_voice', 'always', 'never'],
          description:
            'When Thoth replies with audio: "on_voice" (when user sends audio or asks for audio), "always" (every reply), or "never" (text only).',
        },
        reset: {
          type: 'boolean',
          description: 'Set true to restore all voice/language settings to .env defaults.',
        },
      },
    },
    execute: (
      args: ConfigureVoiceArgs,
      context: AgentContext
    ): ToolExecutionResult => {
      try {
        if (args.reset) {
          const defaults = voiceService.resetUserSettings(context.userId);
          return {
            success: true,
            data: {
              message: 'Voice and language preferences reset to default values.',
              settings: defaults,
            },
          };
        }

        const updated = voiceService.updateUserSettings(context.userId, {
          language: args.language,
          ttsProvider: args.ttsProvider,
          ttsModel: args.ttsModel,
          ttsVoice: args.ttsVoice,
          sttModel: args.sttModel,
          voiceReplyMode: args.voiceReplyMode,
        });

        return {
          success: true,
          data: {
            message: 'Voice and language preferences updated successfully.',
            settings: updated,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  return [getVoiceSettingsTool, configureVoiceTool];
}
