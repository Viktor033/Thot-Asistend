import type {
  ConversationMessage,
  ToolCall,
  ToolDefinition,
} from '../core/types.js';

export interface GenerateTurnInput {
  systemInstruction: string;
  messages: ConversationMessage[];
  tools: ToolDefinition[];
  temperature?: number;
}

export interface GenerateTurnOutput {
  text?: string;
  toolCalls: ToolCall[];
  model: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

/**
 * Provider-agnostic LLM interface supporting structured multi-turn function/tool calling.
 * Enables seamless addition of OpenAI, Anthropic, or local Ollama providers alongside Gemini.
 */
export interface LLMProvider {
  readonly providerName: string;
  generateTurn(input: GenerateTurnInput): Promise<GenerateTurnOutput>;
}
