import { Client } from '@notionhq/client';
import type {
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';

export interface NotionToolConfig {
  apiKey: string;
  databaseId: string;
  titleProperty: string;
  statusProperty: string;
  dueDateProperty: string;
  priorityProperty: string;
}

interface CreateNotionTaskArgs {
  title: string;
  status?: string;
  dueDate?: string;
  priority?: string;
  notes?: string;
}

interface QueryNotionTasksArgs {
  status?: string;
  searchTitle?: string;
  limit?: number;
}

interface UpdateNotionTaskStatusArgs {
  pageId: string;
  status: string;
}

interface SimplifiedNotionTask {
  id: string;
  url?: string;
  title: string;
  status: string | null;
  dueDate: string | null;
  priority: string | null;
  createdTime?: string;
}

/**
 * Extracts a simplified task representation from a raw Notion Page object,
 * handling both `status` and `select` column types gracefully.
 */
function parseNotionPageToTask(
  page: Record<string, any>,
  config: NotionToolConfig
): SimplifiedNotionTask {
  const props = (page.properties ?? {}) as Record<string, any>;

  // Extract Title (fallback to first 'title' type property if custom name doesn't match)
  let titleProp = props[config.titleProperty];
  if (!titleProp || titleProp.type !== 'title') {
    titleProp = Object.values(props).find((p: any) => p?.type === 'title');
  }
  const title =
    (titleProp?.title ?? []).map((t: any) => t?.plain_text ?? '').join('') ||
    '(Untitled)';

  // Extract Status (supports Notion 'status' or 'select' or 'rich_text' column types)
  const statusProp = props[config.statusProperty];
  let status: string | null = null;
  if (statusProp?.type === 'status' && statusProp.status?.name) {
    status = statusProp.status.name;
  } else if (statusProp?.type === 'select' && statusProp.select?.name) {
    status = statusProp.select.name;
  } else if (statusProp?.type === 'rich_text') {
    status = (statusProp.rich_text ?? []).map((t: any) => t?.plain_text ?? '').join('') || null;
  }

  // Extract Due Date
  const dueProp = props[config.dueDateProperty];
  const dueDate: string | null =
    dueProp?.type === 'date' && dueProp.date?.start ? dueProp.date.start : null;

  // Extract Priority
  const priorityProp = props[config.priorityProperty];
  let priority: string | null = null;
  if (priorityProp?.type === 'select' && priorityProp.select?.name) {
    priority = priorityProp.select.name;
  } else if (priorityProp?.type === 'status' && priorityProp.status?.name) {
    priority = priorityProp.status.name;
  }

  return {
    id: String(page.id),
    url: typeof page.url === 'string' ? page.url : undefined,
    title,
    status,
    dueDate,
    priority,
    createdTime: typeof page.created_time === 'string' ? page.created_time : undefined,
  };
}

export function createNotionTools(config: NotionToolConfig): ToolDefinition<any>[] {
  const isConfigured = Boolean(config.apiKey && config.databaseId);
  const notion = isConfigured ? new Client({ auth: config.apiKey }) : null;

  const ensureConfigured = (): ToolExecutionResult | null => {
    if (!isConfigured || !notion) {
      return {
        success: false,
        error:
          'Notion integration is not configured. Please set NOTION_API_KEY and NOTION_TASKS_DATABASE_ID in your .env file.',
      };
    }
    return null;
  };

  /**
   * Inspects the target Notion database schema once per call when creating/updating
   * so that we format `status` vs `select` properties according to the user's actual Notion DB.
   */
  const getDatabasePropertyTypes = async (): Promise<Record<string, string>> => {
    if (!notion) return {};
    try {
      const dbMeta = (await notion.databases.retrieve({
        database_id: config.databaseId,
      })) as Record<string, any>;
      const map: Record<string, string> = {};
      for (const [propName, propDef] of Object.entries(dbMeta.properties ?? {})) {
        map[propName] = (propDef as any)?.type ?? 'unknown';
      }
      return map;
    } catch {
      return {};
    }
  };

  const createTaskTool: ToolDefinition<CreateNotionTaskArgs> = {
    name: 'notion_create_task',
    description:
      'Creates a new task in the user Notion tasks database with a title, optional status, due date, priority, and page body notes.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Title or name of the task.',
        },
        status: {
          type: 'string',
          description:
            'Optional task status (e.g. "To Do", "In Progress", "Done"). Only set if supported by the database.',
        },
        dueDate: {
          type: 'string',
          description:
            'Optional ISO-8601 date or datetime string (e.g. "2026-11-25" or "2026-11-25T14:00:00-03:00").',
        },
        priority: {
          type: 'string',
          description: 'Optional priority label (e.g. "High", "Medium", "Low").',
        },
        notes: {
          type: 'string',
          description: 'Optional detailed notes or description to append inside the Notion page body.',
        },
      },
      required: ['title'],
    },
    execute: async (args: CreateNotionTaskArgs): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const propTypes = await getDatabasePropertyTypes();

        // Resolve actual title property name in case user's DB uses "Task" or "Title" instead of "Name"
        let resolvedTitleProp = config.titleProperty;
        if (
          Object.keys(propTypes).length > 0 &&
          propTypes[resolvedTitleProp] !== 'title'
        ) {
          const foundTitleEntry = Object.entries(propTypes).find(
            ([, type]) => type === 'title'
          );
          if (foundTitleEntry) {
            resolvedTitleProp = foundTitleEntry[0];
          }
        }

        const properties: Record<string, any> = {
          [resolvedTitleProp]: {
            title: [{ text: { content: args.title.trim() } }],
          },
        };

        if (args.status) {
          const statusType = propTypes[config.statusProperty];
          if (statusType === 'status') {
            properties[config.statusProperty] = { status: { name: args.status } };
          } else if (statusType === 'select') {
            properties[config.statusProperty] = { select: { name: args.status } };
          }
        }

        if (args.dueDate && propTypes[config.dueDateProperty] === 'date') {
          properties[config.dueDateProperty] = {
            date: { start: args.dueDate },
          };
        }

        if (args.priority) {
          const priorityType = propTypes[config.priorityProperty];
          if (priorityType === 'select') {
            properties[config.priorityProperty] = { select: { name: args.priority } };
          } else if (priorityType === 'status') {
            properties[config.priorityProperty] = { status: { name: args.priority } };
          }
        }

        const children: any[] = args.notes
          ? [
              {
                object: 'block',
                type: 'paragraph',
                paragraph: {
                  rich_text: [
                    {
                      type: 'text',
                      text: { content: args.notes.trim() },
                    },
                  ],
                },
              },
            ]
          : [];

        const createdPage = await notion!.pages.create({
          parent: { database_id: config.databaseId },
          properties,
          ...(children.length > 0 ? { children } : {}),
        });

        const task = parseNotionPageToTask(
          createdPage as unknown as Record<string, any>,
          { ...config, titleProperty: resolvedTitleProp }
        );

        return {
          success: true,
          data: {
            message: `Task "${task.title}" created in Notion.`,
            task,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Notion API error while creating task: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const queryTasksTool: ToolDefinition<QueryNotionTasksArgs> = {
    name: 'notion_query_tasks',
    description:
      'Queries tasks from the user Notion tasks database, with optional filtering by status or title substring.',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: 'Optional status filter (e.g. "To Do", "In Progress", "Done").',
        },
        searchTitle: {
          type: 'string',
          description: 'Optional keyword or phrase to filter task titles.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of tasks to return (default: 15, max: 50).',
        },
      },
    },
    execute: async (args: QueryNotionTasksArgs): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const pageSize = Math.min(Math.max(args.limit ?? 15, 1), 50);
        const response = await notion!.databases.query({
          database_id: config.databaseId,
          page_size: pageSize,
          sorts: [{ timestamp: 'created_time', direction: 'descending' }],
        });

        let tasks = response.results.map((page) =>
          parseNotionPageToTask(page as unknown as Record<string, any>, config)
        );

        // Apply resilient client-side filters so schema variations don't cause 400 errors
        if (args.status) {
          const targetStatus = args.status.trim().toLowerCase();
          tasks = tasks.filter(
            (t) => (t.status ?? '').toLowerCase() === targetStatus
          );
        }

        if (args.searchTitle) {
          const query = args.searchTitle.trim().toLowerCase();
          tasks = tasks.filter((t) => t.title.toLowerCase().includes(query));
        }

        return {
          success: true,
          data: {
            count: tasks.length,
            tasks,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Notion API error while querying tasks: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const updateTaskStatusTool: ToolDefinition<UpdateNotionTaskStatusArgs> = {
    name: 'notion_update_task_status',
    description: 'Updates the status of an existing Notion task by its page ID.',
    parameters: {
      type: 'object',
      properties: {
        pageId: {
          type: 'string',
          description: 'The Notion page ID of the task to update.',
        },
        status: {
          type: 'string',
          description: 'The new status value (e.g. "In Progress", "Done").',
        },
      },
      required: ['pageId', 'status'],
    },
    execute: async (args: UpdateNotionTaskStatusArgs): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const propTypes = await getDatabasePropertyTypes();
        const statusType = propTypes[config.statusProperty] ?? 'status';

        const statusPayload =
          statusType === 'select'
            ? { select: { name: args.status } }
            : { status: { name: args.status } };

        const updatedPage = await notion!.pages.update({
          page_id: args.pageId,
          properties: {
            [config.statusProperty]: statusPayload,
          },
        });

        const task = parseNotionPageToTask(
          updatedPage as unknown as Record<string, any>,
          config
        );

        return {
          success: true,
          data: {
            message: `Task "${task.title}" updated to status "${args.status}".`,
            task,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Notion API error while updating task status: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  return [createTaskTool, queryTasksTool, updateTaskStatusTool];
}
