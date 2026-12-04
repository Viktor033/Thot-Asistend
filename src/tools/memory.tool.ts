import type {
  AgentContext,
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';
import type { ThothDatabase } from '../storage/database.js';

interface SaveMemoryArgs {
  key: string;
  content: string;
  category?: string;
  tags?: string[];
}

interface SearchMemoryArgs {
  query?: string;
  category?: string;
  limit?: number;
}

interface DeleteMemoryArgs {
  key: string;
}

export function createMemoryTools(db: ThothDatabase): ToolDefinition<any>[] {
  const saveMemoryTool: ToolDefinition<SaveMemoryArgs> = {
    name: 'save_memory',
    description:
      'Saves or updates a durable fact, user preference, contact detail, project context, or recurring rule in persistent memory.',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description:
            'A short, unique snake_case identifier for the memory (e.g. "preferred_wake_time", "current_project_alpha", "wife_birthday").',
        },
        content: {
          type: 'string',
          description: 'The detailed fact or preference to remember.',
        },
        category: {
          type: 'string',
          description:
            'Category for grouping memories (e.g. "preference", "project", "person", "goal", "routine", "general").',
        },
        tags: {
          type: 'array',
          description: 'Optional list of keywords/tags for easier retrieval.',
          items: { type: 'string' },
        },
      },
      required: ['key', 'content'],
    },
    execute: (args: SaveMemoryArgs, context: AgentContext): ToolExecutionResult => {
      if (!args.key || !args.content) {
        return {
          success: false,
          error: 'Both "key" and "content" are required to save a memory.',
        };
      }

      const record = db.upsertMemory({
        userId: context.userId,
        key: args.key,
        content: args.content,
        category: args.category,
        tags: args.tags,
      });

      return {
        success: true,
        data: {
          message: `Memory "${record.key}" saved under category "${record.category}".`,
          memory: record,
        },
      };
    },
  };

  const searchMemoriesTool: ToolDefinition<SearchMemoryArgs> = {
    name: 'search_memories',
    description:
      'Searches persistent memories by keyword query and/or category for the current user.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword or phrase to match against memory keys, content, or tags.',
        },
        category: {
          type: 'string',
          description: 'Optional category filter (e.g. "preference", "project", "person").',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of matching memories to return (default: 20).',
        },
      },
    },
    execute: (args: SearchMemoryArgs, context: AgentContext): ToolExecutionResult => {
      const results = db.searchMemories({
        userId: context.userId,
        query: args.query,
        category: args.category,
        limit: args.limit ?? 20,
      });

      return {
        success: true,
        data: {
          count: results.length,
          memories: results,
        },
      };
    },
  };

  const listMemoriesTool: ToolDefinition<{ limit?: number }> = {
    name: 'list_memories',
    description: 'Lists all stored persistent memories for the current user.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Maximum number of memories to return (default: 50).',
        },
      },
    },
    execute: (args: { limit?: number }, context: AgentContext): ToolExecutionResult => {
      const results = db.listMemories(context.userId, args.limit ?? 50);
      return {
        success: true,
        data: {
          count: results.length,
          memories: results,
        },
      };
    },
  };

  const deleteMemoryTool: ToolDefinition<DeleteMemoryArgs> = {
    name: 'delete_memory',
    description: 'Deletes a previously stored memory by its key when it is obsolete or requested by the user.',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Exact key of the memory to delete.',
        },
      },
      required: ['key'],
    },
    execute: (args: DeleteMemoryArgs, context: AgentContext): ToolExecutionResult => {
      const deleted = db.deleteMemory(context.userId, args.key);
      return {
        success: deleted,
        data: deleted
          ? { message: `Memory "${args.key}" deleted.` }
          : undefined,
        error: deleted ? undefined : `No memory found with key "${args.key}".`,
      };
    },
  };

  return [saveMemoryTool, searchMemoriesTool, listMemoriesTool, deleteMemoryTool];
}
