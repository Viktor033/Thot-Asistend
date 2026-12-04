import type { Logger } from 'pino';
import type {
  AgentContext,
  ToolCall,
  ToolDefinition,
  ToolExecutionResult,
  ToolResponsePart,
} from '../core/types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly logger: Logger) {}

  public register<TArgs = Record<string, unknown>>(tool: ToolDefinition<TArgs>): void {
    if (this.tools.has(tool.name)) {
      this.logger.warn({ tool: tool.name }, 'Overwriting already registered tool');
    }
    this.tools.set(tool.name, tool as ToolDefinition);
    this.logger.debug({ tool: tool.name }, 'Registered agent tool');
  }

  public registerMany(tools: ToolDefinition<any>[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  public getAllTools(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  public hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  public async executeToolCalls(
    calls: ToolCall[],
    context: AgentContext
  ): Promise<ToolResponsePart[]> {
    const responses: ToolResponsePart[] = [];

    for (const call of calls) {
      const result = await this.executeSingleTool(call, context);
      responses.push({
        id: call.id,
        name: call.name,
        result,
      });
    }

    return responses;
  }

  private async executeSingleTool(
    call: ToolCall,
    context: AgentContext
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(call.name);

    if (!tool) {
      this.logger.warn({ tool: call.name }, 'LLM attempted to invoke unknown tool');
      return {
        success: false,
        error: `Tool "${call.name}" does not exist. Available tools: ${Array.from(
          this.tools.keys()
        ).join(', ')}`,
      };
    }

    const startMs = Date.now();
    try {
      this.logger.info(
        {
          tool: call.name,
          userId: context.userId,
          args: call.args,
        },
        'Executing tool'
      );

      const result = await tool.execute(call.args ?? {}, context);
      const durationMs = Date.now() - startMs;

      this.logger.info(
        {
          tool: call.name,
          success: result.success,
          durationMs,
        },
        'Tool execution completed'
      );

      return result;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error(
        {
          tool: call.name,
          err: errorMessage,
        },
        'Unhandled error during tool execution'
      );
      return {
        success: false,
        error: `Execution error in tool "${call.name}": ${errorMessage}`,
      };
    }
  }
}
