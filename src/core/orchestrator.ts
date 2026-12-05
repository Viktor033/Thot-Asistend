import type { Logger } from 'pino';
import type { LLMProvider } from '../llm/llm.interface.js';
import type { ThothDatabase } from '../storage/database.js';
import type { ToolRegistry } from '../tools/tool.registry.js';
import type { PromptBuilder } from './prompts.js';
import type {
  AgentContext,
  ChannelType,
  ConversationMessage,
  IncomingMessage,
} from './types.js';

export interface OrchestratorOptions {
  db: ThothDatabase;
  llm: LLMProvider;
  toolRegistry: ToolRegistry;
  promptBuilder: PromptBuilder;
  logger: Logger;
  timezone: string;
  maxHistoryMessages: number;
  maxToolIterations: number;
}

export interface HandleAgentMessageParams {
  channel: ChannelType;
  userId: string;
  chatId?: string;
  userName?: string;
  text: string;
  messageId?: string;
}

export class AgentOrchestrator {
  constructor(private readonly options: OrchestratorOptions) {}

  /**
   * Maps a channel type to a compact prefix (`tg`, `wa`, `cli`) so SQLite session
   * and user keys never collide across platforms (`tg:<id>` vs `wa:<jid>`).
   */
  public static getChannelPrefix(channel: ChannelType | string): string {
    switch (channel) {
      case 'telegram':
        return 'tg';
      case 'whatsapp':
        return 'wa';
      default:
        return channel;
    }
  }

  /**
   * Deterministic session identifier scoped by channel prefix (`tg:<id>` vs `wa:<jid>`).
   */
  public static buildSessionId(channel: ChannelType | string, chatId: string): string {
    const prefix = AgentOrchestrator.getChannelPrefix(channel);
    const cleanId = chatId.startsWith(`${prefix}:`)
      ? chatId.slice(prefix.length + 1)
      : chatId;
    return `${prefix}:${cleanId}`;
  }

  /**
   * Deterministic user identifier scoped by channel prefix (`tg:<id>` vs `wa:<jid>`).
   */
  public static buildScopedUserId(channel: ChannelType | string, userId: string): string {
    const prefix = AgentOrchestrator.getChannelPrefix(channel);
    if (userId.startsWith(`${prefix}:`)) {
      return userId;
    }
    return `${prefix}:${userId}`;
  }

  /**
   * Channel-agnostic convenience entry point:
   * `handleAgentMessage({ channel, userId, text })`
   */
  public async handleAgentMessage(params: HandleAgentMessageParams): Promise<string> {
    const incoming: IncomingMessage = {
      id: params.messageId ?? `${Date.now()}`,
      channel: params.channel,
      userId: params.userId,
      userName: params.userName,
      chatId: params.chatId ?? params.userId,
      text: params.text,
      timestamp: new Date(),
    };
    return this.handleIncomingMessage(incoming);
  }

  /**
   * Executes a full conversational turn for an incoming message:
   * 1. Builds session context and loads persistent user memories + conversation history.
   * 2. Appends the incoming user message to SQLite.
   * 3. Runs the bounded LLM + Tool Execution loop (`maxToolIterations`).
   * 4. Persists assistant and tool turns in SQLite and returns the final assistant reply.
   */
  public async handleIncomingMessage(message: IncomingMessage): Promise<string> {
    const {
      db,
      llm,
      toolRegistry,
      promptBuilder,
      logger,
      timezone,
      maxHistoryMessages,
      maxToolIterations,
    } = this.options;

    const sessionId = AgentOrchestrator.buildSessionId(
      message.channel,
      message.chatId
    );
    const scopedUserId = AgentOrchestrator.buildScopedUserId(
      message.channel,
      message.userId
    );

    const context: AgentContext = {
      sessionId,
      channel: message.channel,
      userId: scopedUserId,
      userName: message.userName,
      chatId: message.chatId,
      timezone,
      now: new Date(),
    };

    logger.info(
      {
        sessionId,
        userId: message.userId,
        userName: message.userName,
        textPreview: message.text.slice(0, 120),
      },
      'Processing incoming message'
    );

    // 1. Load prior conversation history (compacting old tool blobs to save tokens) and append new user message
    const rawHistory: ConversationMessage[] = db.getSessionHistory(
      sessionId,
      maxHistoryMessages
    );
    const history: ConversationMessage[] = rawHistory.filter(
      (msg) =>
        msg.role === 'user' ||
        (msg.role === 'assistant' && Boolean(msg.content) && !msg.toolCalls?.length)
    );

    const userTurn: ConversationMessage = {
      role: 'user',
      content: message.text,
    };

    db.appendMessage(sessionId, userTurn);
    history.push(userTurn);

    // 2. Load persistent user memories and registered tools
    const tools = toolRegistry.getAllTools();
    let iteration = 0;

    while (iteration < maxToolIterations) {
      iteration += 1;

      // Refresh memories on each iteration so newly saved memories are immediately visible
      const memories = db.listMemories(context.userId, 20);
      const systemInstruction = promptBuilder.buildSystemInstruction({
        context: { ...context, now: new Date() },
        memories,
        tools,
      });

      const llmOutput = await llm.generateTurn({
        systemInstruction,
        messages: history,
        tools,
      });

      // Record assistant turn (either intermediate tool call or final answer)
      const assistantTurn: ConversationMessage = {
        role: 'assistant',
        ...(llmOutput.text ? { content: llmOutput.text } : {}),
        ...(llmOutput.toolCalls.length > 0
          ? { toolCalls: llmOutput.toolCalls }
          : {}),
      };

      db.appendMessage(sessionId, assistantTurn);
      history.push(assistantTurn);

      // If no tools were requested, return the assistant's text reply
      if (llmOutput.toolCalls.length === 0) {
        const finalReply =
          llmOutput.text ||
          'Done. Let me know if you need anything else.';

        logger.info(
          {
            sessionId,
            iterations: iteration,
            model: llmOutput.model,
            totalTokens: llmOutput.usage?.totalTokens,
          },
          'Completed agent turn'
        );

        return finalReply;
      }

      // 3. Execute requested tool calls and feed results back into the loop
      logger.info(
        {
          sessionId,
          iteration,
          toolsRequested: llmOutput.toolCalls.map((t) => t.name),
        },
        'Executing tool calls requested by LLM'
      );

      const toolResponses = await toolRegistry.executeToolCalls(
        llmOutput.toolCalls,
        context
      );

      const toolTurn: ConversationMessage = {
        role: 'tool',
        toolResponses,
      };

      db.appendMessage(sessionId, toolTurn);
      history.push(toolTurn);
    }

    logger.warn(
      { sessionId, maxToolIterations },
      'Reached maximum tool call iterations limit'
    );

    return 'I executed several actions for your request but reached the step limit for a single message. Let me know if you would like me to continue.';
  }

  public clearSession(channel: string, chatId: string): number {
    const sessionId = AgentOrchestrator.buildSessionId(channel, chatId);
    return this.options.db.clearSessionHistory(sessionId);
  }
}
