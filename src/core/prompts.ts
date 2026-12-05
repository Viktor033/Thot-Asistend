import fs from 'node:fs';
import path from 'node:path';
import type { AgentContext, MemoryRecord, ToolDefinition } from './types.js';

const DEFAULT_FALLBACK_PROMPT = `You are Thoth, a 24/7 personal AI assistant and workflow orchestrator.
Use your tools proactively to store important user facts, schedule reminders, and manage Notion tasks.
Be concise, accurate, and helpful.`;

export class PromptBuilder {
  private cachedBasePrompt: string | null = null;
  private cachedMtimeMs = 0;

  constructor(private readonly systemPromptPath: string) {}

  /**
   * Loads the externalized base prompt from disk (`prompts/system.md`),
   * automatically reloading if the file was modified on disk.
   */
  public loadBasePrompt(forceReload = false): string {
    const resolvedPath = path.resolve(process.cwd(), this.systemPromptPath);
    try {
      if (fs.existsSync(resolvedPath)) {
        const mtimeMs = fs.statSync(resolvedPath).mtimeMs;
        if (!forceReload && this.cachedBasePrompt && mtimeMs === this.cachedMtimeMs) {
          return this.cachedBasePrompt;
        }
        this.cachedBasePrompt = fs.readFileSync(resolvedPath, 'utf-8').trim();
        this.cachedMtimeMs = mtimeMs;
        return this.cachedBasePrompt;
      }
    } catch {
      // Fallback to built-in prompt if file read fails
    }

    if (this.cachedBasePrompt && !forceReload) {
      return this.cachedBasePrompt;
    }

    this.cachedBasePrompt = DEFAULT_FALLBACK_PROMPT;
    return this.cachedBasePrompt;
  }

  /**
   * Builds the complete system instruction for the current turn, injecting:
   * 1. Base system prompt from `prompts/system.md`
   * 2. Live runtime context (current timestamp, local time in user timezone, channel, user info)
   * 3. Relevant persistent memories for the user
   * 4. Active tool catalog overview
   */
  public buildSystemInstruction(params: {
    context: AgentContext;
    memories: MemoryRecord[];
    tools: ToolDefinition[];
  }): string {
    const { context, memories, tools } = params;
    const basePrompt = this.loadBasePrompt();

    const localTimeFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: context.timezone,
      dateStyle: 'full',
      timeStyle: 'long',
    });

    let formattedLocalTime: string;
    try {
      formattedLocalTime = localTimeFormatter.format(context.now);
    } catch {
      formattedLocalTime = context.now.toISOString();
    }

    const runtimeSection = [
      '<runtime_context>',
      `current_iso_utc: ${context.now.toISOString()}`,
      `current_local_time: ${formattedLocalTime}`,
      `timezone: ${context.timezone}`,
      `channel: ${context.channel}`,
      `user_id: ${context.userId}`,
      context.userName ? `user_name: ${context.userName}` : null,
      `chat_id: ${context.chatId}`,
      '</runtime_context>',
    ]
      .filter(Boolean)
      .join('\n');

    const memoryLines =
      memories.length > 0
        ? memories.map(
            (m) =>
              `- [${m.category}] ${m.key}: ${m.content}${
                m.tags.length > 0 ? ` (tags: ${m.tags.join(', ')})` : ''
              }`
          )
        : ['(No persistent memories saved for this user yet.)'];

    const memorySection = [
      '<persistent_user_memory>',
      ...memoryLines,
      '</persistent_user_memory>',
    ].join('\n');

    const channelFormattingSection =
      context.channel === 'whatsapp'
        ? [
            '<channel_formatting_rules>',
            'You are replying on WhatsApp. Format all responses using ONLY WhatsApp-compatible markup:',
            '- Bold: *bold* (single asterisks, NEVER double **bold**)',
            '- Italic: _italic_ (single underscores)',
            '- Strikethrough: ~strikethrough~ (single tildes)',
            '- Monospace / code: ```code``` or `inline`',
            '- Lists: simple bullet points using "• " or "- "',
            '- Do NOT use Markdown headers (#, ##, ###), Markdown links ([text](url) — write raw URLs instead), or HTML tags.',
            '</channel_formatting_rules>',
          ].join('\n')
        : [
            '<channel_formatting_rules>',
            'You are replying on Telegram. Use clean, mobile-friendly Markdown formatting.',
            '</channel_formatting_rules>',
          ].join('\n');

    // Note: Tool schemas are already provided natively via the LLM API's `tools` parameter;
    // omit duplicating them here to keep prompt token usage compact.
    void tools;

    return [
      basePrompt,
      runtimeSection,
      channelFormattingSection,
      memorySection,
    ].join('\n\n');
  }
}
