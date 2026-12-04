import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  ChannelType,
  ConversationMessage,
  MemoryRecord,
  ScheduledJobRecord,
  ScheduleKind,
  ScheduleStatus,
  ToolCall,
  ToolResponsePart,
  TTSProviderType,
  UserVoicePreferences,
  VoiceReplyMode,
} from '../core/types.js';

interface RawSessionMessageRow {
  id: number;
  session_id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls_json: string | null;
  tool_responses_json: string | null;
  created_at: string;
}

interface RawMemoryRow {
  id: number;
  user_id: string;
  key: string;
  content: string;
  category: string;
  tags_json: string;
  created_at: string;
  updated_at: string;
}

interface RawScheduledJobRow {
  id: string;
  user_id: string;
  channel: ChannelType;
  chat_id: string;
  title: string;
  message: string;
  kind: ScheduleKind;
  cron_expression: string | null;
  run_at: string | null;
  timezone: string;
  status: ScheduleStatus;
  last_run_at: string | null;
  created_at: string;
}

interface RawUserVoicePreferencesRow {
  user_id: string;
  language: string | null;
  tts_provider: TTSProviderType | null;
  tts_model: string | null;
  tts_voice: string | null;
  stt_model: string | null;
  voice_reply_mode: VoiceReplyMode | null;
  updated_at: string;
}

export class ThothDatabase {
  private readonly db: DatabaseSync;

  constructor(databasePath = './data/thoth.db') {
    const resolvedPath = path.resolve(process.cwd(), databasePath);
    const dir = path.dirname(resolvedPath);

    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');

    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool')),
        content TEXT,
        tool_calls_json TEXT,
        tool_responses_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_session_messages_session_id
        ON session_messages(session_id, id DESC);

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(user_id, key)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_user_id
        ON memories(user_id, category);

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('once', 'cron')),
        cron_expression TEXT,
        run_at TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'completed', 'cancelled', 'failed')),
        last_run_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_status
        ON scheduled_jobs(status, user_id);

      CREATE TABLE IF NOT EXISTS user_voice_settings (
        user_id TEXT PRIMARY KEY,
        language TEXT,
        tts_provider TEXT,
        tts_model TEXT,
        tts_voice TEXT,
        stt_model TEXT,
        voice_reply_mode TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  // ==========================================================================
  // SESSION & CONVERSATION HISTORY
  // ==========================================================================

  public appendMessage(sessionId: string, message: ConversationMessage): void {
    const stmt = this.db.prepare(`
      INSERT INTO session_messages (session_id, role, content, tool_calls_json, tool_responses_json)
      VALUES (?, ?, ?, ?, ?)
    `);

    stmt.run(
      sessionId,
      message.role,
      message.content ?? null,
      message.toolCalls ? JSON.stringify(message.toolCalls) : null,
      message.toolResponses ? JSON.stringify(message.toolResponses) : null
    );
  }

  /**
   * Retrieves the most recent messages for a session in chronological order.
   * Ensures the slice starts with a `user` turn so LLM tool-call pairing remains valid.
   */
  public getSessionHistory(sessionId: string, limit = 25): ConversationMessage[] {
    const stmt = this.db.prepare(`
      SELECT id, session_id, role, content, tool_calls_json, tool_responses_json, created_at
      FROM session_messages
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `);

    const rows = stmt.all(sessionId, limit) as unknown as RawSessionMessageRow[];
    const chronological = rows.reverse().map((row): ConversationMessage => {
      const msg: ConversationMessage = {
        role: row.role,
        createdAt: row.created_at,
      };
      if (row.content !== null) {
        msg.content = row.content;
      }
      if (row.tool_calls_json) {
        msg.toolCalls = JSON.parse(row.tool_calls_json) as ToolCall[];
      }
      if (row.tool_responses_json) {
        msg.toolResponses = JSON.parse(row.tool_responses_json) as ToolResponsePart[];
      }
      return msg;
    });

    // Drop orphaned leading assistant/tool turns caused by the LIMIT window
    const firstUserIdx = chronological.findIndex((m) => m.role === 'user');
    if (firstUserIdx === -1) {
      return [];
    }
    return chronological.slice(firstUserIdx);
  }

  public clearSessionHistory(sessionId: string): number {
    const stmt = this.db.prepare(`DELETE FROM session_messages WHERE session_id = ?`);
    const info = stmt.run(sessionId);
    return Number(info.changes);
  }

  // ==========================================================================
  // PERSISTENT MEMORY MANAGEMENT
  // ==========================================================================

  public upsertMemory(params: {
    userId: string;
    key: string;
    content: string;
    category?: string;
    tags?: string[];
  }): MemoryRecord {
    const normalizedKey = params.key.trim().toLowerCase().replace(/\s+/g, '_');
    const category = (params.category ?? 'general').trim().toLowerCase();
    const tags = params.tags ?? [];

    const stmt = this.db.prepare(`
      INSERT INTO memories (user_id, key, content, category, tags_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(user_id, key) DO UPDATE SET
        content = excluded.content,
        category = excluded.category,
        tags_json = excluded.tags_json,
        updated_at = datetime('now')
    `);

    stmt.run(params.userId, normalizedKey, params.content.trim(), category, JSON.stringify(tags));

    const row = this.db
      .prepare(`SELECT * FROM memories WHERE user_id = ? AND key = ?`)
      .get(params.userId, normalizedKey) as unknown as RawMemoryRow;

    return this.mapMemoryRow(row);
  }

  public searchMemories(params: {
    userId: string;
    query?: string;
    category?: string;
    limit?: number;
  }): MemoryRecord[] {
    const { userId, query, category, limit = 25 } = params;
    const conditions: string[] = ['user_id = ?'];
    const bindings: SQLInputValue[] = [userId];

    if (category) {
      conditions.push('category = ?');
      bindings.push(category.trim().toLowerCase());
    }

    if (query && query.trim().length > 0) {
      const pattern = `%${query.trim()}%`;
      conditions.push('(key LIKE ? OR content LIKE ? OR tags_json LIKE ? OR category LIKE ?)');
      bindings.push(pattern, pattern, pattern, pattern);
    }

    bindings.push(limit);

    const sql = `
      SELECT * FROM memories
      WHERE ${conditions.join(' AND ')}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...bindings) as unknown as RawMemoryRow[];
    return rows.map((row) => this.mapMemoryRow(row));
  }

  public listMemories(userId: string, limit = 50): MemoryRecord[] {
    return this.searchMemories({ userId, limit });
  }

  public deleteMemory(userId: string, key: string): boolean {
    const normalizedKey = key.trim().toLowerCase().replace(/\s+/g, '_');
    const info = this.db
      .prepare(`DELETE FROM memories WHERE user_id = ? AND key = ?`)
      .run(userId, normalizedKey);
    return Number(info.changes) > 0;
  }

  private mapMemoryRow(row: RawMemoryRow): MemoryRecord {
    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tags_json) as string[];
    } catch {
      tags = [];
    }
    return {
      id: Number(row.id),
      userId: row.user_id,
      key: row.key,
      content: row.content,
      category: row.category,
      tags,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ==========================================================================
  // SCHEDULED JOBS (ONE-OFF & CRON)
  // ==========================================================================

  public createScheduledJob(job: {
    id: string;
    userId: string;
    channel: ChannelType;
    chatId: string;
    title: string;
    message: string;
    kind: ScheduleKind;
    cronExpression?: string | null;
    runAt?: string | null;
    timezone: string;
  }): ScheduledJobRecord {
    const stmt = this.db.prepare(`
      INSERT INTO scheduled_jobs (
        id, user_id, channel, chat_id, title, message, kind,
        cron_expression, run_at, timezone, status, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'))
    `);

    stmt.run(
      job.id,
      job.userId,
      job.channel,
      job.chatId,
      job.title,
      job.message,
      job.kind,
      job.cronExpression ?? null,
      job.runAt ?? null,
      job.timezone
    );

    return this.getScheduledJobById(job.id)!;
  }

  public getScheduledJobById(id: string): ScheduledJobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM scheduled_jobs WHERE id = ?`)
      .get(id) as unknown as RawScheduledJobRow | undefined;

    return row ? this.mapScheduledJobRow(row) : null;
  }

  public listScheduledJobs(params?: {
    userId?: string;
    status?: ScheduleStatus;
  }): ScheduledJobRecord[] {
    const conditions: string[] = [];
    const bindings: SQLInputValue[] = [];

    if (params?.userId) {
      conditions.push('user_id = ?');
      bindings.push(params.userId);
    }

    if (params?.status) {
      conditions.push('status = ?');
      bindings.push(params.status);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM scheduled_jobs ${whereClause} ORDER BY created_at DESC`)
      .all(...bindings) as unknown as RawScheduledJobRow[];

    return rows.map((r) => this.mapScheduledJobRow(r));
  }

  public updateScheduledJobStatus(
    id: string,
    status: ScheduleStatus,
    lastRunAt?: string
  ): boolean {
    if (lastRunAt) {
      const info = this.db
        .prepare(`UPDATE scheduled_jobs SET status = ?, last_run_at = ? WHERE id = ?`)
        .run(status, lastRunAt, id);
      return Number(info.changes) > 0;
    }

    const info = this.db
      .prepare(`UPDATE scheduled_jobs SET status = ? WHERE id = ?`)
      .run(status, id);
    return Number(info.changes) > 0;
  }

  public recordScheduledJobRun(id: string, runTimestampIso: string): void {
    this.db
      .prepare(`UPDATE scheduled_jobs SET last_run_at = ? WHERE id = ?`)
      .run(runTimestampIso, id);
  }

  private mapScheduledJobRow(row: RawScheduledJobRow): ScheduledJobRecord {
    return {
      id: row.id,
      userId: row.user_id,
      channel: row.channel,
      chatId: row.chat_id,
      title: row.title,
      message: row.message,
      kind: row.kind,
      cronExpression: row.cron_expression,
      runAt: row.run_at,
      timezone: row.timezone,
      status: row.status,
      lastRunAt: row.last_run_at,
      createdAt: row.created_at,
    };
  }

  // ==========================================================================
  // USER VOICE & LANGUAGE PREFERENCES
  // ==========================================================================

  public getUserVoicePreferences(userId: string): UserVoicePreferences | null {
    const row = this.db
      .prepare(`SELECT * FROM user_voice_settings WHERE user_id = ?`)
      .get(userId) as unknown as RawUserVoicePreferencesRow | undefined;

    if (!row) return null;

    return {
      userId: row.user_id,
      language: row.language,
      ttsProvider: row.tts_provider,
      ttsModel: row.tts_model,
      ttsVoice: row.tts_voice,
      sttModel: row.stt_model,
      voiceReplyMode: row.voice_reply_mode,
      updatedAt: row.updated_at,
    };
  }

  public upsertUserVoicePreferences(
    userId: string,
    patch: {
      language?: string | null;
      ttsProvider?: TTSProviderType | null;
      ttsModel?: string | null;
      ttsVoice?: string | null;
      sttModel?: string | null;
      voiceReplyMode?: VoiceReplyMode | null;
    }
  ): UserVoicePreferences {
    const existing = this.getUserVoicePreferences(userId);

    const next = {
      language:
        patch.language !== undefined ? patch.language : (existing?.language ?? null),
      ttsProvider:
        patch.ttsProvider !== undefined
          ? patch.ttsProvider
          : (existing?.ttsProvider ?? null),
      ttsModel:
        patch.ttsModel !== undefined ? patch.ttsModel : (existing?.ttsModel ?? null),
      ttsVoice:
        patch.ttsVoice !== undefined ? patch.ttsVoice : (existing?.ttsVoice ?? null),
      sttModel:
        patch.sttModel !== undefined ? patch.sttModel : (existing?.sttModel ?? null),
      voiceReplyMode:
        patch.voiceReplyMode !== undefined
          ? patch.voiceReplyMode
          : (existing?.voiceReplyMode ?? null),
    };

    this.db
      .prepare(
        `
      INSERT INTO user_voice_settings (
        user_id, language, tts_provider, tts_model, tts_voice, stt_model, voice_reply_mode, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        language = excluded.language,
        tts_provider = excluded.tts_provider,
        tts_model = excluded.tts_model,
        tts_voice = excluded.tts_voice,
        stt_model = excluded.stt_model,
        voice_reply_mode = excluded.voice_reply_mode,
        updated_at = datetime('now')
    `
      )
      .run(
        userId,
        next.language,
        next.ttsProvider,
        next.ttsModel,
        next.ttsVoice,
        next.sttModel,
        next.voiceReplyMode
      );

    return this.getUserVoicePreferences(userId)!;
  }

  public resetUserVoicePreferences(userId: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM user_voice_settings WHERE user_id = ?`)
      .run(userId);
    return Number(info.changes) > 0;
  }

  public close(): void {
    this.db.close();
  }
}
