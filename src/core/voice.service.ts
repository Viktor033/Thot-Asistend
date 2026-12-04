import { GoogleGenAI } from '@google/genai';
import type { Logger } from 'pino';

export type VoiceReplyMode = 'on_voice' | 'always' | 'never';
export type TTSProviderType = 'google' | 'groq';

export interface VoiceServiceOptions {
  groqApiKey?: string;
  groqBaseUrl?: string;
  groqSttModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  ttsProvider: TTSProviderType;
  groqTtsModel?: string;
  groqTtsVoice?: string;
  voiceReplyMode: VoiceReplyMode;
  language: string;
  logger: Logger;
}

export interface SynthesizedAudio {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
}

const VOICE_REQUEST_REGEX =
  /\b(en audio|con audio|por audio|manda(?:me)? un audio|envia(?:me)? un audio|responde(?:me)? (?:con|en|por) (?:audio|voz)|nota de voz|mensaje de voz|voice note|reply with audio|speak to me|hablame)\b/i;

export class VoiceService {
  private readonly groqApiKey: string;
  private readonly groqBaseUrl: string;
  private readonly groqSttModel: string;
  private readonly geminiApiKey: string;
  private readonly geminiModel: string;
  private readonly ttsProvider: TTSProviderType;
  private readonly groqTtsModel: string;
  private readonly groqTtsVoice: string;
  public readonly voiceReplyMode: VoiceReplyMode;
  private readonly language: string;
  private readonly logger: Logger;
  private cachedGroqWhisperModels: string[] | null = null;

  constructor(options: VoiceServiceOptions) {
    this.groqApiKey = (options.groqApiKey ?? '').trim();
    this.groqBaseUrl = (
      options.groqBaseUrl ?? 'https://api.groq.com/openai/v1'
    ).replace(/\/+$/, '');
    this.groqSttModel = (options.groqSttModel ?? 'whisper-large-v3-turbo').trim();
    this.geminiApiKey = (options.geminiApiKey ?? '').trim();
    this.geminiModel = (options.geminiModel ?? 'gemini-2.5-flash').trim();
    this.ttsProvider = options.ttsProvider;
    this.groqTtsModel = (options.groqTtsModel ?? 'canopylabs/orpheus-v1-english').trim();
    this.groqTtsVoice = (options.groqTtsVoice ?? 'troy').trim();
    this.voiceReplyMode = options.voiceReplyMode;
    this.language = (options.language || 'es').trim();
    this.logger = options.logger;
  }

  /**
   * Decides whether a given turn should include an audio voice reply.
   */
  public shouldReplyWithAudio(params: {
    incomingWasAudio: boolean;
    userText: string;
  }): boolean {
    if (this.voiceReplyMode === 'never') return false;
    if (this.voiceReplyMode === 'always') return true;
    // Mode 'on_voice': reply with audio when the user sent a voice note OR explicitly requested audio
    return params.incomingWasAudio || VOICE_REQUEST_REGEX.test(params.userText);
  }

  /**
   * Transcribes an incoming audio buffer (OGG/Opus, MP3, M4A, WAV) to text.
   * Primary: Groq Whisper API (`whisper-large-v3-turbo` + auto-discovery fallback).
   * Fallback: Gemini multimodal audio transcription if GEMINI_API_KEY is available.
   */
  public async transcribeAudio(params: {
    buffer: Buffer;
    mimeType: string;
    fileName?: string;
  }): Promise<string> {
    const cleanMime = params.mimeType.split(';')[0]?.trim() || 'audio/ogg';
    const fileName = this.normalizeAudioFileName(params.fileName, cleanMime);

    this.logger.info(
      {
        bytes: params.buffer.length,
        mimeType: cleanMime,
        originalFileName: params.fileName ?? null,
        fileName,
      },
      '[VOICE-STT] Transcribing incoming audio message...'
    );

    const errors: string[] = [];

    // 1. Try Groq Whisper API (fast, accurate, supports Spanish & multilingual)
    if (this.groqApiKey) {
      const candidateModels = await this.getGroqWhisperCandidateModels();
      for (const model of candidateModels) {
        try {
          const transcript = await this.transcribeWithGroq({
            buffer: params.buffer,
            mimeType: cleanMime,
            fileName,
            model,
          });
          if (transcript) {
            this.logger.info(
              {
                provider: 'groq',
                model,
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
   * Synthesizes a reply text into an audio Buffer ready for Telegram / WhatsApp.
   */
  public async synthesizeSpeech(text: string): Promise<SynthesizedAudio> {
    const speakableText = this.prepareTextForSpeech(text);
    if (!speakableText) {
      throw new Error('No hay texto utilizable para generar audio.');
    }

    this.logger.info(
      {
        provider: this.ttsProvider,
        language: this.language,
        chars: speakableText.length,
      },
      '[VOICE-TTS] Synthesizing voice reply...'
    );

    if (this.ttsProvider === 'groq' && this.groqApiKey) {
      try {
        return await this.synthesizeWithGroq(speakableText);
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[VOICE-TTS] Groq TTS failed — falling back to Google TTS'
        );
      }
    }

    return await this.synthesizeWithGoogleTTS(speakableText);
  }

  private async getGroqWhisperCandidateModels(): Promise<string[]> {
    const candidates = new Set<string>([
      this.groqSttModel,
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
      // Prioritize configured model if active, followed by discovered whisper models
      const ordered: string[] = [];
      if (this.cachedGroqWhisperModels.includes(this.groqSttModel)) {
        ordered.push(this.groqSttModel);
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
  }): Promise<string> {
    const formData = new FormData();
    const audioBlob = new Blob([new Uint8Array(params.buffer)], {
      type: params.mimeType,
    });

    formData.append('file', audioBlob, params.fileName);
    formData.append('model', params.model);
    formData.append('response_format', 'json');
    if (this.language) {
      formData.append('language', this.language.slice(0, 2).toLowerCase());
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

  private async synthesizeWithGroq(text: string): Promise<SynthesizedAudio> {
    const response = await fetch(`${this.groqBaseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.groqApiKey}`,
      },
      body: JSON.stringify({
        model: this.groqTtsModel,
        voice: this.groqTtsVoice,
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

  /**
   * Generates a natural Spanish (or configured language) MP3 audio Buffer
   * using Google Translate TTS endpoints with clean sentence chunking (zero extra dependencies).
   */
  private async synthesizeWithGoogleTTS(text: string): Promise<SynthesizedAudio> {
    // Keep voice replies concise (~1200 chars max ≈ ~75 seconds of audio)
    const truncated =
      text.length > 1200 ? `${text.slice(0, 1180).trim()}...` : text;
    const chunks = this.splitTextForTTS(truncated, 180);
    const buffers: Buffer[] = [];
    const langCode = this.language.slice(0, 2).toLowerCase() || 'es';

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
        splitAt += 1; // keep punctuation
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
