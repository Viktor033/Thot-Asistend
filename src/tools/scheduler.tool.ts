import crypto from 'node:crypto';
import { Cron } from 'croner';
import type { Logger } from 'pino';
import type {
  AgentContext,
  ChannelType,
  OutgoingMessage,
  ScheduledJobRecord,
  ScheduleKind,
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';
import type { ThothDatabase } from '../storage/database.js';

export type DispatchMessageFn = (message: OutgoingMessage) => Promise<void>;

interface CreateScheduleArgs {
  title: string;
  message: string;
  kind: ScheduleKind;
  runAt?: string;
  cronExpression?: string;
  timezone?: string;
}

interface CancelScheduleArgs {
  jobId: string;
}

/**
 * Manages live in-memory Cron/Timer instances backed by SQLite persistence.
 * Supports crash recovery on application startup (`recoverJobs()`).
 */
export class SchedulerManager {
  private readonly activeRunners = new Map<string, Cron>();

  constructor(
    private readonly db: ThothDatabase,
    private readonly dispatchMessage: DispatchMessageFn,
    private readonly logger: Logger,
    private readonly defaultTimezone: string
  ) {}

  /**
   * Restores all active scheduled jobs from SQLite on boot.
   * For overdue one-off jobs, fires them immediately and marks them completed.
   */
  public async recoverJobs(): Promise<void> {
    const activeJobs = this.db.listScheduledJobs({ status: 'active' });
    this.logger.info({ count: activeJobs.length }, 'Recovering scheduled jobs from SQLite');

    const now = new Date();
    for (const job of activeJobs) {
      try {
        if (job.kind === 'once' && job.runAt) {
          const targetDate = new Date(job.runAt);
          if (Number.isNaN(targetDate.getTime())) {
            this.db.updateScheduledJobStatus(job.id, 'failed');
            continue;
          }

          if (targetDate.getTime() <= now.getTime()) {
            this.logger.info(
              { jobId: job.id, title: job.title, runAt: job.runAt },
              'Firing overdue one-off reminder during recovery'
            );
            await this.triggerReminder(job, true);
            continue;
          }
        }

        this.mountJobRunner(job);
      } catch (err) {
        this.logger.error(
          { jobId: job.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to recover scheduled job'
        );
      }
    }
  }

  public scheduleNewJob(params: {
    userId: string;
    channel: ChannelType;
    chatId: string;
    title: string;
    message: string;
    kind: ScheduleKind;
    runAt?: string;
    cronExpression?: string;
    timezone?: string;
  }): ScheduledJobRecord {
    const tz = params.timezone || this.defaultTimezone;

    if (params.kind === 'once') {
      if (!params.runAt) {
        throw new Error('Parameter "runAt" (ISO-8601 timestamp) is required when kind is "once".');
      }
      const parsedDate = new Date(params.runAt);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new Error(`Invalid ISO-8601 date provided for "runAt": ${params.runAt}`);
      }
      if (parsedDate.getTime() <= Date.now()) {
        throw new Error(
          `The requested "runAt" timestamp (${params.runAt}) is in the past. Please provide a future timestamp.`
        );
      }
    } else if (params.kind === 'cron') {
      if (!params.cronExpression) {
        throw new Error('Parameter "cronExpression" is required when kind is "cron".');
      }
      // Validate cron expression & timezone with Croner dry instantiation
      const testCron = new Cron(params.cronExpression, {
        timezone: tz,
        paused: true,
      });
      testCron.stop();
    } else {
      throw new Error(`Unsupported schedule kind: ${String(params.kind)}`);
    }

    const id = `job_${crypto.randomBytes(4).toString('hex')}`;
    const record = this.db.createScheduledJob({
      id,
      userId: params.userId,
      channel: params.channel,
      chatId: params.chatId,
      title: params.title.trim(),
      message: params.message.trim(),
      kind: params.kind,
      cronExpression: params.kind === 'cron' ? params.cronExpression!.trim() : null,
      runAt: params.kind === 'once' ? new Date(params.runAt!).toISOString() : null,
      timezone: tz,
    });

    this.mountJobRunner(record);
    return record;
  }

  public cancelJob(jobId: string, userId: string): ScheduledJobRecord {
    const existing = this.db.getScheduledJobById(jobId);
    if (!existing || existing.userId !== userId) {
      throw new Error(`Scheduled job "${jobId}" was not found for this user.`);
    }

    if (existing.status !== 'active') {
      throw new Error(`Scheduled job "${jobId}" is already ${existing.status}.`);
    }

    const runner = this.activeRunners.get(jobId);
    if (runner) {
      runner.stop();
      this.activeRunners.delete(jobId);
    }

    this.db.updateScheduledJobStatus(jobId, 'cancelled');
    return this.db.getScheduledJobById(jobId)!;
  }

  public getNextRunTime(jobId: string): string | null {
    const runner = this.activeRunners.get(jobId);
    if (!runner) return null;
    const next = runner.nextRun();
    return next ? next.toISOString() : null;
  }

  public stopAll(): void {
    for (const [jobId, runner] of this.activeRunners.entries()) {
      runner.stop();
      this.activeRunners.delete(jobId);
    }
    this.logger.info('Stopped all in-memory scheduled job runners');
  }

  private mountJobRunner(job: ScheduledJobRecord): void {
    const existing = this.activeRunners.get(job.id);
    if (existing) {
      existing.stop();
      this.activeRunners.delete(job.id);
    }

    if (job.kind === 'once' && job.runAt) {
      const targetDate = new Date(job.runAt);
      const runner = new Cron(
        targetDate,
        {
          timezone: job.timezone,
          maxRuns: 1,
        },
        async () => {
          await this.triggerReminder(job, false);
        }
      );

      this.activeRunners.set(job.id, runner);
      this.logger.debug(
        { jobId: job.id, title: job.title, runAt: job.runAt },
        'Mounted one-off scheduled reminder'
      );
      return;
    }

    if (job.kind === 'cron' && job.cronExpression) {
      const runner = new Cron(
        job.cronExpression,
        {
          timezone: job.timezone,
        },
        async () => {
          await this.triggerReminder(job, false);
        }
      );

      this.activeRunners.set(job.id, runner);
      this.logger.debug(
        {
          jobId: job.id,
          title: job.title,
          cronExpression: job.cronExpression,
          nextRun: runner.nextRun()?.toISOString(),
        },
        'Mounted recurring cron reminder'
      );
    }
  }

  private async triggerReminder(job: ScheduledJobRecord, isOverdueRecovery: boolean): Promise<void> {
    const nowIso = new Date().toISOString();
    const header = isOverdueRecovery
      ? `⏰ *Reminder (Recovered)*: *${job.title}*`
      : `⏰ *Reminder*: *${job.title}*`;

    const formattedText = `${header}\n\n${job.message}`;

    try {
      await this.dispatchMessage({
        channel: job.channel,
        chatId: job.chatId,
        text: formattedText,
        parseMode: 'Markdown',
      });

      if (job.kind === 'once') {
        this.db.updateScheduledJobStatus(job.id, 'completed', nowIso);
        const runner = this.activeRunners.get(job.id);
        if (runner) {
          runner.stop();
          this.activeRunners.delete(job.id);
        }
      } else {
        this.db.recordScheduledJobRun(job.id, nowIso);
      }

      this.logger.info({ jobId: job.id, title: job.title }, 'Dispatched scheduled reminder');
    } catch (err) {
      this.logger.error(
        {
          jobId: job.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to dispatch scheduled reminder'
      );
    }
  }
}

export function createSchedulerTools(
  scheduler: SchedulerManager,
  db: ThothDatabase
): ToolDefinition<any>[] {
  const scheduleReminderTool: ToolDefinition<CreateScheduleArgs> = {
    name: 'schedule_reminder',
    description:
      'Schedules a one-off reminder (at a specific ISO-8601 timestamp) or a recurring reminder (using a 5-field cron expression) to be sent directly to the user on their messaging channel.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short title for the reminder (e.g. "Daily Standup", "Pay Electricity Bill").',
        },
        message: {
          type: 'string',
          description: 'The reminder message content that Thoth will send when the timer fires.',
        },
        kind: {
          type: 'string',
          enum: ['once', 'cron'],
          description:
            'Use "once" for a single one-time reminder at "runAt", or "cron" for a recurring schedule with "cronExpression".',
        },
        runAt: {
          type: 'string',
          description:
            'Required if kind="once". Exact ISO-8601 datetime string (e.g. "2026-11-21T09:00:00-03:00" or UTC "2026-11-21T12:00:00Z"). Must be in the future.',
        },
        cronExpression: {
          type: 'string',
          description:
            'Required if kind="cron". Standard 5-field cron expression (minute hour day-of-month month day-of-week), e.g., "0 9 * * 1-5" for weekdays at 9:00 AM.',
        },
        timezone: {
          type: 'string',
          description:
            'Optional IANA timezone (e.g. "America/Argentina/Buenos_Aires", "UTC"). Defaults to the user runtime timezone.',
        },
      },
      required: ['title', 'message', 'kind'],
    },
    execute: (args: CreateScheduleArgs, context: AgentContext): ToolExecutionResult => {
      try {
        const record = scheduler.scheduleNewJob({
          userId: context.userId,
          channel: context.channel,
          chatId: context.chatId,
          title: args.title,
          message: args.message,
          kind: args.kind,
          runAt: args.runAt,
          cronExpression: args.cronExpression,
          timezone: args.timezone ?? context.timezone,
        });

        const nextRun = scheduler.getNextRunTime(record.id);

        return {
          success: true,
          data: {
            job: record,
            nextRunAt: nextRun,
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

  const listScheduledRemindersTool: ToolDefinition<{ includeInactive?: boolean }> = {
    name: 'list_scheduled_reminders',
    description:
      'Lists all active (or historical) one-off and recurring cron reminders scheduled for the current user.',
    parameters: {
      type: 'object',
      properties: {
        includeInactive: {
          type: 'boolean',
          description:
            'Set true to include completed or cancelled reminders. Defaults to false (only active reminders).',
        },
      },
    },
    execute: (
      args: { includeInactive?: boolean },
      context: AgentContext
    ): ToolExecutionResult => {
      const jobs = db.listScheduledJobs({
        userId: context.userId,
        ...(args.includeInactive ? {} : { status: 'active' }),
      });

      const enriched = jobs.map((job) => ({
        ...job,
        nextRunAt: scheduler.getNextRunTime(job.id),
      }));

      return {
        success: true,
        data: {
          count: enriched.length,
          jobs: enriched,
        },
      };
    },
  };

  const cancelScheduledReminderTool: ToolDefinition<CancelScheduleArgs> = {
    name: 'cancel_scheduled_reminder',
    description: 'Cancels an active one-off or recurring reminder by its job ID.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The unique ID of the scheduled job to cancel (e.g. "job_a1b2c3d4").',
        },
      },
      required: ['jobId'],
    },
    execute: (args: CancelScheduleArgs, context: AgentContext): ToolExecutionResult => {
      try {
        const cancelled = scheduler.cancelJob(args.jobId, context.userId);
        return {
          success: true,
          data: {
            message: `Reminder "${cancelled.title}" (${cancelled.id}) has been cancelled.`,
            job: cancelled,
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

  return [
    scheduleReminderTool,
    listScheduledRemindersTool,
    cancelScheduledReminderTool,
  ];
}
