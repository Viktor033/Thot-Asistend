import type { Logger } from 'pino';
import type {
  ConversationMessage,
  ToolCall,
  ToolDefinition,
} from '../core/types.js';
import type {
  GenerateTurnInput,
  GenerateTurnOutput,
  LLMProvider,
} from './llm.interface.js';

export interface GroqProviderOptions {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  baseUrl?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  logger?: Logger;
}

interface OpenAIToolDeclaration {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface GroqChatCompletionResponse {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content?: string | null;
      tool_calls?: OpenAIToolCall[];
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

class GroqHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'GroqHttpError';
  }
}

export class GroqProvider implements LLMProvider {
  public readonly providerName = 'groq';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fallbackModel?: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly logger?: Logger;
  private cachedAvailableModels: string[] | null = null;

  constructor(options: GroqProviderOptions) {
    this.apiKey = options.apiKey.trim();
    this.model = options.model.trim().replace(/^["']|["']$/g, '');
    const cleanedFallback = options.fallbackModel
      ?.trim()
      .replace(/^["']|["']$/g, '');
    this.fallbackModel =
      cleanedFallback && cleanedFallback !== this.model
        ? cleanedFallback
        : undefined;
    this.baseUrl = (options.baseUrl ?? 'https://api.groq.com/openai/v1').replace(
      /\/+$/,
      ''
    );
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 1500;
    this.logger = options.logger;
  }

  public async generateTurn(input: GenerateTurnInput): Promise<GenerateTurnOutput> {
    const messages = this.mapMessagesToOpenAIFormat(
      input.systemInstruction,
      input.messages
    );
    const tools = this.mapToolsToOpenAIFormat(input.tools);

    try {
      return await this.callModelWithRetry({
        targetModel: this.model,
        maxAttempts: this.maxRetries,
        messages,
        tools,
        temperature: input.temperature ?? 0.3,
      });
    } catch (primaryErr) {
      if (
        this.fallbackModel &&
        this.isTransientOrModelUnavailableError(primaryErr)
      ) {
        this.logger?.warn(
          {
            primaryModel: this.model,
            fallbackModel: this.fallbackModel,
            err:
              primaryErr instanceof Error
                ? primaryErr.message
                : String(primaryErr),
          },
          '[GROQ] Primary model unavailable after retries — switching to GROQ_FALLBACK_MODEL'
        );

        try {
          return await this.callModelWithRetry({
            targetModel: this.fallbackModel,
            maxAttempts: Math.max(2, this.maxRetries - 1),
            messages,
            tools,
            temperature: input.temperature ?? 0.3,
          });
        } catch (fallbackErr) {
          throw await this.toFriendlySpanishError(
            fallbackErr,
            this.fallbackModel,
            primaryErr
          );
        }
      }

      throw await this.toFriendlySpanishError(primaryErr, this.model);
    }
  }

  private async callModelWithRetry(params: {
    targetModel: string;
    maxAttempts: number;
    messages: OpenAIChatMessage[];
    tools: OpenAIToolDeclaration[];
    temperature: number;
  }): Promise<GenerateTurnOutput> {
    const { targetModel, maxAttempts, messages, tools, temperature } = params;
    let lastError: unknown;
    let currentMessages = messages;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.logger?.info(
          {
            provider: 'groq',
            model: targetModel,
            attempt,
            maxAttempts,
            messagesCount: currentMessages.length,
            toolsCount: tools.length,
          },
          '[GROQ] Sending chat/completions request to Groq API'
        );

        const payload: Record<string, unknown> = {
          model: targetModel,
          messages: currentMessages,
          temperature,
        };

        if (tools.length > 0) {
          payload.tools = tools;
          payload.tool_choice = 'auto';
        }

        const response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          const rawBody = await response.text();
          const retryAfterHeader = response.headers.get('retry-after');
          const retryAfterMs = retryAfterHeader
            ? Math.ceil(Number(retryAfterHeader) * 1000)
            : undefined;

          // If request exceeds model TPM limit (HTTP 413), trim older conversation messages and retry
          if (response.status === 413 && currentMessages.length > 3) {
            const systemMsg = currentMessages[0];
            const tail = currentMessages.slice(-4);
            const firstUserIdx = tail.findIndex((m) => m.role === 'user');
            const compactedTail =
              firstUserIdx >= 0 ? tail.slice(firstUserIdx) : tail.slice(-1);

            currentMessages = systemMsg
              ? [systemMsg, ...compactedTail]
              : compactedTail;

            this.logger?.warn(
              {
                model: targetModel,
                attempt,
                newMessagesCount: currentMessages.length,
              },
              '[GROQ] HTTP 413 payload too large — compacted conversation history and retrying...'
            );
            continue;
          }

          // If Groq returns 400 tool_use_failed (model generated malformed tool call syntax),
          // retry the same turn once without tools so the user still gets a clean text reply
          if (
            response.status === 400 &&
            tools.length > 0 &&
            rawBody.includes('tool_use_failed')
          ) {
            this.logger?.warn(
              { model: targetModel, attempt },
              '[GROQ] Model returned 400 tool_use_failed — retrying turn without tool declarations'
            );
            const fallbackResponse = await fetch(
              `${this.baseUrl}/chat/completions`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${this.apiKey}`,
                },
                body: JSON.stringify({
                  model: targetModel,
                  messages: currentMessages,
                  temperature,
                }),
              }
            );

            if (fallbackResponse.ok) {
              const fallbackData =
                (await fallbackResponse.json()) as GroqChatCompletionResponse;
              const fallbackText = this.cleanAssistantText(
                fallbackData.choices?.[0]?.message?.content
              );
              return {
                text: fallbackText,
                toolCalls: [],
                model: fallbackData.model || targetModel,
                usage: fallbackData.usage
                  ? {
                      promptTokens: fallbackData.usage.prompt_tokens,
                      completionTokens: fallbackData.usage.completion_tokens,
                      totalTokens: fallbackData.usage.total_tokens,
                    }
                  : undefined,
              };
            }
          }

          throw new GroqHttpError(
            response.status,
            `Groq API HTTP ${response.status}: ${rawBody}`,
            Number.isFinite(retryAfterMs) ? retryAfterMs : undefined
          );
        }

        const data = (await response.json()) as GroqChatCompletionResponse;
        const choice = data.choices?.[0];
        const assistantMsg = choice?.message;

        const toolCalls: ToolCall[] = (assistantMsg?.tool_calls ?? []).map(
          (tc, idx) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = tc.function.arguments
                ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
                : {};
            } catch {
              parsedArgs = {};
            }

            return {
              id: tc.id || `call_${Date.now()}_${idx}`,
              name: tc.function.name,
              args: parsedArgs,
            };
          }
        );

        const text = this.cleanAssistantText(assistantMsg?.content);

        this.logger?.info(
          {
            provider: 'groq',
            model: data.model || targetModel,
            attempt,
            toolCallsCount: toolCalls.length,
            totalTokens: data.usage?.total_tokens,
          },
          '[GROQ] Completed chat/completions call successfully'
        );

        return {
          text,
          toolCalls,
          model: data.model || targetModel,
          usage: data.usage
            ? {
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens,
              }
            : undefined,
        };
      } catch (err) {
        lastError = err;
        const isTransient = this.isTransientError(err);

        this.logger?.warn(
          {
            provider: 'groq',
            model: targetModel,
            attempt,
            maxAttempts,
            isTransient,
            rawError: err instanceof Error ? err.message : String(err),
          },
          '[GROQ] API error received during chat/completions'
        );

        if (!isTransient || attempt >= maxAttempts) {
          break;
        }

        const retryAfterMs =
          err instanceof GroqHttpError && err.retryAfterMs
            ? err.retryAfterMs
            : undefined;
        const jitterMs = Math.floor(Math.random() * 400);
        const delayMs =
          retryAfterMs ??
          this.baseDelayMs * Math.pow(2, attempt - 1) + jitterMs;

        this.logger?.warn(
          {
            provider: 'groq',
            model: targetModel,
            attempt,
            maxAttempts,
            retryInMs: delayMs,
          },
          '[GROQ] Transient error (429/503) — retrying with exponential backoff...'
        );

        await this.sleep(delayMs);
      }
    }

    throw lastError;
  }

  private mapMessagesToOpenAIFormat(
    systemInstruction: string,
    messages: ConversationMessage[]
  ): OpenAIChatMessage[] {
    const mapped: OpenAIChatMessage[] = [
      {
        role: 'system',
        content: systemInstruction,
      },
    ];

    for (const msg of messages) {
      if (msg.role === 'user') {
        if (msg.content) {
          mapped.push({
            role: 'user',
            content: msg.content,
          });
        }
        continue;
      }

      if (msg.role === 'assistant') {
        const hasToolCalls = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
        const toolCalls: OpenAIToolCall[] | undefined = hasToolCalls
          ? msg.toolCalls!.map((tc, idx) => ({
              id: tc.id || `call_${idx}`,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.args ?? {}),
              },
            }))
          : undefined;

        mapped.push({
          role: 'assistant',
          content: msg.content ?? (hasToolCalls ? null : ''),
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        });
        continue;
      }

      if (msg.role === 'tool' && msg.toolResponses && msg.toolResponses.length > 0) {
        for (const [idx, tr] of msg.toolResponses.entries()) {
          mapped.push({
            role: 'tool',
            tool_call_id: tr.id || `call_${idx}`,
            name: tr.name,
            content: JSON.stringify(tr.result ?? {}),
          });
        }
      }
    }

    return mapped;
  }

  private mapToolsToOpenAIFormat(
    tools: ToolDefinition[]
  ): OpenAIToolDeclaration[] {
    return tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as unknown as Record<string, unknown>,
      },
    }));
  }

  private isTransientError(err: unknown): boolean {
    if (err instanceof GroqHttpError) {
      return [429, 500, 502, 503, 504].includes(err.status);
    }

    const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
    return (
      msg.includes('429') ||
      msg.includes('503') ||
      msg.includes('502') ||
      msg.includes('504') ||
      msg.includes('RATE_LIMIT') ||
      msg.includes('ECONNRESET') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('FETCH FAILED')
    );
  }

  private isTransientOrModelUnavailableError(err: unknown): boolean {
    if (this.isTransientError(err)) return true;
    if (err instanceof GroqHttpError && (err.status === 404 || err.status === 413)) {
      return true;
    }
    const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
    return (
      msg.includes('404') ||
      msg.includes('413') ||
      msg.includes('MODEL_NOT_FOUND') ||
      msg.includes('DECOMMISSIONED')
    );
  }

  /**
   * Queries `GET /openai/v1/models` on the user's Groq account so 404 errors can log
   * and display the exact active models enabled for their API key.
   */
  private async fetchAvailableGroqModels(): Promise<string[]> {
    if (this.cachedAvailableModels) {
      return this.cachedAvailableModels;
    }

    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      if (!response.ok) return [];

      const json = (await response.json()) as {
        data?: Array<{ id?: string; active?: boolean }>;
      };

      const models = (json.data ?? [])
        .map((m) => m.id ?? '')
        .filter(
          (id) =>
            Boolean(id) &&
            !id.includes('whisper') &&
            !id.includes('tts') &&
            !id.includes('guard')
        )
        .sort();

      this.cachedAvailableModels = models;
      this.logger?.info(
        { availableGroqModels: models },
        '[GROQ] Active chat models available on this GROQ_API_KEY'
      );
      return models;
    } catch {
      return [];
    }
  }

  private async toFriendlySpanishError(
    err: unknown,
    attemptedModel: string,
    primaryErr?: unknown
  ): Promise<Error> {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const upper = rawMsg.toUpperCase();

    if (
      (err instanceof GroqHttpError && err.status === 429) ||
      upper.includes('429') ||
      upper.includes('RATE_LIMIT')
    ) {
      return new Error(
        `Se alcanzó el límite temporal de velocidad de Groq (429) en el modelo ${attemptedModel}. Por favor aguardá unos segundos e intentá de nuevo.`
      );
    }

    if (
      (err instanceof GroqHttpError && err.status === 503) ||
      upper.includes('503') ||
      upper.includes('UNAVAILABLE') ||
      upper.includes('OVERLOADED')
    ) {
      return new Error(
        `El servicio de Groq (${attemptedModel}) está experimentando alta demanda temporal (503). Ya reintenté automáticamente sin éxito; por favor volvé a intentarlo en unos segundos.`
      );
    }

    if (
      (err instanceof GroqHttpError && err.status === 401) ||
      upper.includes('401') ||
      upper.includes('INVALID_API_KEY')
    ) {
      return new Error(
        'La clave GROQ_API_KEY configurada en .env no es válida (401). Verificá tu API key de Groq Console.'
      );
    }

    if (
      (err instanceof GroqHttpError && err.status === 404) ||
      upper.includes('MODEL_NOT_FOUND') ||
      upper.includes('DECOMMISSIONED')
    ) {
      const available = await this.fetchAvailableGroqModels();
      const availableHint =
        available.length > 0
          ? ` Modelos activos en tu cuenta de Groq: ${available.slice(0, 6).join(', ')}.`
          : ' Consultá los modelos activos en tu Groq Console (https://console.groq.com/docs/models).';

      const primaryNote =
        primaryErr && attemptedModel !== this.model
          ? ` (Nota: el modelo principal ${this.model} también falló previamente).`
          : '';

      return new Error(
        `El modelo de Groq solicitado (${attemptedModel}) no existe o no está habilitado en tu cuenta (404). Verificá GROQ_MODEL y GROQ_FALLBACK_MODEL en tu archivo .env.${primaryNote}${availableHint}`
      );
    }

    return err instanceof Error ? err : new Error(rawMsg);
  }

  /**
   * Strips optional `<think>...</think>` reasoning blocks emitted by reasoning models
   * (such as Qwen3 / GPT-OSS) so end users only receive the clean final answer.
   */
  private cleanAssistantText(content: string | null | undefined): string | undefined {
    if (!content) return undefined;
    const cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    return cleaned || undefined;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
