import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
  type Schema,
} from '@google/genai';
import type { Logger } from 'pino';
import type {
  ConversationMessage,
  JsonSchemaProperty,
  ToolCall,
  ToolDefinition,
  ToolParameterSchema,
} from '../core/types.js';
import type {
  GenerateTurnInput,
  GenerateTurnOutput,
  LLMProvider,
} from './llm.interface.js';

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  logger?: Logger;
}

const TRANSIENT_ERROR_PATTERNS = [
  '503',
  '429',
  '500',
  '502',
  '504',
  'UNAVAILABLE',
  'RESOURCE_EXHAUSTED',
  'HIGH DEMAND',
  'OVERLOADED',
  'TRY AGAIN LATER',
  'ECONNRESET',
  'ETIMEDOUT',
  'FETCH FAILED',
];

export class GeminiProvider implements LLMProvider {
  public readonly providerName = 'gemini';
  private readonly client: GoogleGenAI;
  private readonly model: string;
  private readonly fallbackModel?: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly logger?: Logger;

  constructor(options: GeminiProviderOptions) {
    this.client = new GoogleGenAI({ apiKey: options.apiKey });
    this.model = GeminiProvider.normalizeModelName(options.model);
    const cleanedFallback = options.fallbackModel
      ? GeminiProvider.normalizeModelName(options.fallbackModel)
      : undefined;
    this.fallbackModel =
      cleanedFallback && cleanedFallback !== this.model
        ? cleanedFallback
        : undefined;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 1500;
    this.logger = options.logger;
  }

  /**
   * Normalizes model IDs passed from .env (strips leading "models/", whitespace, or surrounding quotes).
   */
  public static normalizeModelName(rawModel: string): string {
    return rawModel
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/^models\//i, '')
      .trim();
  }

  public async generateTurn(input: GenerateTurnInput): Promise<GenerateTurnOutput> {
    const contents = this.mapMessagesToGeminiContents(input.messages);
    const functionDeclarations = input.tools.map((tool) =>
      this.mapToolToGeminiDeclaration(tool)
    );

    try {
      return await this.callModelWithRetry({
        targetModel: this.model,
        maxAttempts: this.maxRetries,
        contents,
        functionDeclarations,
        systemInstruction: input.systemInstruction,
        temperature: input.temperature ?? 0.3,
      });
    } catch (primaryErr) {
      if (this.fallbackModel && this.isTransientOrModelUnavailableError(primaryErr)) {
        this.logger?.warn(
          {
            primaryModel: this.model,
            fallbackModel: this.fallbackModel,
            err: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
          },
          '[GEMINI] Primary model unavailable after retries — switching to GEMINI_FALLBACK_MODEL'
        );

        try {
          return await this.callModelWithRetry({
            targetModel: this.fallbackModel,
            maxAttempts: Math.max(2, this.maxRetries - 1),
            contents,
            functionDeclarations,
            systemInstruction: input.systemInstruction,
            temperature: input.temperature ?? 0.3,
          });
        } catch (fallbackErr) {
          throw this.toFriendlySpanishError(fallbackErr, this.fallbackModel);
        }
      }

      throw this.toFriendlySpanishError(primaryErr, this.model);
    }
  }

  private async callModelWithRetry(params: {
    targetModel: string;
    maxAttempts: number;
    contents: Content[];
    functionDeclarations: FunctionDeclaration[];
    systemInstruction: string;
    temperature: number;
  }): Promise<GenerateTurnOutput> {
    const {
      targetModel,
      maxAttempts,
      contents,
      functionDeclarations,
      systemInstruction,
      temperature,
    } = params;

    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.logger?.info(
          {
            model: targetModel,
            attempt,
            maxAttempts,
            messagesCount: contents.length,
            toolsCount: functionDeclarations.length,
          },
          '[GEMINI] Sending generateContent request to Google GenAI API'
        );

        const response = await this.client.models.generateContent({
          model: targetModel,
          contents,
          config: {
            systemInstruction,
            temperature,
            ...(functionDeclarations.length > 0
              ? { tools: [{ functionDeclarations }] }
              : {}),
          },
        });

        const toolCalls: ToolCall[] = (response.functionCalls ?? []).map(
          (fc, idx) => ({
            id: fc.id ?? `${fc.name ?? 'tool'}_${Date.now()}_${idx}`,
            name: fc.name ?? 'unknown_tool',
            args: (fc.args as Record<string, unknown>) ?? {},
          })
        );

        const text = response.text?.trim() || undefined;
        const usageMetadata = response.usageMetadata;

        if (attempt > 1) {
          this.logger?.info(
            { model: targetModel, attempt },
            '[GEMINI] Model call succeeded after retry'
          );
        }

        return {
          text,
          toolCalls,
          model: targetModel,
          usage: usageMetadata
            ? {
                promptTokens: usageMetadata.promptTokenCount,
                completionTokens: usageMetadata.candidatesTokenCount,
                totalTokens: usageMetadata.totalTokenCount,
              }
            : undefined,
        };
      } catch (err) {
        lastError = err;
        const isTransient = this.isTransientError(err);

        this.logger?.warn(
          {
            model: targetModel,
            attempt,
            maxAttempts,
            isTransient,
            rawError: err instanceof Error ? err.message : String(err),
          },
          '[GEMINI] API error received during generateContent'
        );

        if (!isTransient || attempt >= maxAttempts) {
          break;
        }

        // Exponential backoff with small random jitter (e.g. ~1.5s, ~3s, ~6s)
        const jitterMs = Math.floor(Math.random() * 400);
        const delayMs = this.baseDelayMs * Math.pow(2, attempt - 1) + jitterMs;

        this.logger?.warn(
          {
            model: targetModel,
            attempt,
            maxAttempts,
            retryInMs: delayMs,
            err: err instanceof Error ? err.message : String(err),
          },
          '[GEMINI] Transient error (503/429/UNAVAILABLE) — retrying with exponential backoff...'
        );

        await this.sleep(delayMs);
      }
    }

    throw lastError;
  }

  private isTransientError(err: unknown): boolean {
    const status = (err as { status?: number; code?: number } | undefined)?.status ??
      (err as { code?: number } | undefined)?.code;

    if (
      status === 503 ||
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 504
    ) {
      return true;
    }

    const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
    return TRANSIENT_ERROR_PATTERNS.some((pattern) => msg.includes(pattern));
  }

  private isTransientOrModelUnavailableError(err: unknown): boolean {
    if (this.isTransientError(err)) return true;
    const status = (err as { status?: number; code?: number } | undefined)?.status ??
      (err as { code?: number } | undefined)?.code;
    if (status === 404) return true;

    const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
    return msg.includes('404') || msg.includes('NOT_FOUND') || msg.includes('NOT FOUND');
  }

  /**
   * Formats raw Gemini SDK JSON errors into a concise, user-friendly Spanish error message.
   */
  private toFriendlySpanishError(err: unknown, attemptedModel: string): Error {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const upper = rawMsg.toUpperCase();

    if (
      upper.includes('503') ||
      upper.includes('UNAVAILABLE') ||
      upper.includes('HIGH DEMAND') ||
      upper.includes('OVERLOADED')
    ) {
      return new Error(
        `El servicio de inteligencia artificial (${attemptedModel}) está experimentando alta demanda temporal (503). Ya reintenté automáticamente sin éxito; por favor volvé a intentarlo en unos segundos.`
      );
    }

    if (upper.includes('429') || upper.includes('RESOURCE_EXHAUSTED')) {
      return new Error(
        `Se alcanzó el límite temporal de solicitudes de la API de Gemini (429) para el modelo ${attemptedModel}. Por favor aguardá unos segundos e intentá de nuevo.`
      );
    }

    if (upper.includes('404') || upper.includes('NOT_FOUND')) {
      return new Error(
        `El modelo solicitado (${attemptedModel}) no fue encontrado en la API de Gemini (404). Verificá la variable GEMINI_MODEL en tu archivo .env.`
      );
    }

    return err instanceof Error ? err : new Error(rawMsg);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Maps internal provider-agnostic conversation history into @google/genai Content objects.
   */
  private mapMessagesToGeminiContents(messages: ConversationMessage[]): Content[] {
    const contents: Content[] = [];

    for (const msg of messages) {
      if (msg.role === 'user') {
        if (msg.content) {
          contents.push({
            role: 'user',
            parts: [{ text: msg.content }],
          });
        }
        continue;
      }

      if (msg.role === 'assistant') {
        const parts: Part[] = [];
        if (msg.content) {
          parts.push({ text: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            parts.push({
              functionCall: {
                ...(tc.id ? { id: tc.id } : {}),
                name: tc.name,
                args: tc.args,
              },
            });
          }
        }
        if (parts.length > 0) {
          contents.push({
            role: 'model',
            parts,
          });
        }
        continue;
      }

      if (msg.role === 'tool' && msg.toolResponses && msg.toolResponses.length > 0) {
        const parts: Part[] = msg.toolResponses.map((tr) => ({
          functionResponse: {
            ...(tr.id ? { id: tr.id } : {}),
            name: tr.name,
            response: tr.result as unknown as Record<string, unknown>,
          },
        }));

        contents.push({
          role: 'user',
          parts,
        });
      }
    }

    return contents;
  }

  private mapToolToGeminiDeclaration(tool: ToolDefinition): FunctionDeclaration {
    return {
      name: tool.name,
      description: tool.description,
      parameters: this.mapParameterSchema(tool.parameters),
    };
  }

  private mapParameterSchema(schema: ToolParameterSchema): Schema {
    const properties: Record<string, Schema> = {};
    for (const [key, prop] of Object.entries(schema.properties)) {
      properties[key] = this.mapPropertySchema(prop);
    }

    return {
      type: Type.OBJECT,
      properties,
      ...(schema.required && schema.required.length > 0
        ? { required: schema.required }
        : {}),
    };
  }

  private mapPropertySchema(prop: JsonSchemaProperty): Schema {
    const typeMap: Record<JsonSchemaProperty['type'], Type> = {
      string: Type.STRING,
      number: Type.NUMBER,
      integer: Type.INTEGER,
      boolean: Type.BOOLEAN,
      array: Type.ARRAY,
      object: Type.OBJECT,
    };

    const mapped: Schema = {
      type: typeMap[prop.type] ?? Type.STRING,
    };

    if (prop.description) {
      mapped.description = prop.description;
    }
    if (prop.enum && prop.enum.length > 0) {
      mapped.enum = prop.enum;
    }
    if (prop.type === 'array' && prop.items) {
      mapped.items = this.mapPropertySchema(prop.items);
    }
    if (prop.type === 'object' && prop.properties) {
      const nestedProps: Record<string, Schema> = {};
      for (const [k, v] of Object.entries(prop.properties)) {
        nestedProps[k] = this.mapPropertySchema(v);
      }
      mapped.properties = nestedProps;
      if (prop.required && prop.required.length > 0) {
        mapped.required = prop.required;
      }
    }

    return mapped;
  }
}
