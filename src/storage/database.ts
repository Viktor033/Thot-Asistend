import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  AppointmentResponseStatus,
  ChannelType,
  ClinicalRecord,
  ClinicalSessionRecord,
  ConversationMessage,
  MemoryRecord,
  PatientRecord,
  ScheduledJobRecord,
  ScheduleKind,
  ScheduleStatus,
  SentAppointmentReminderRecord,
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

interface RawPatientRow {
  id: number;
  name: string;
  telegram_chat_id: string;
  telegram_username: string | null;
  phone: string | null;
  active: number;
  created_at: string;
  updated_at: string;
}

interface RawSentAppointmentReminderRow {
  event_id: string;
  token: string | null;
  patient_id: number | null;
  telegram_chat_id: string;
  event_summary: string;
  event_start_iso: string;
  response_status: AppointmentResponseStatus | null;
  responded_at: string | null;
  sent_at: string;
}

interface RawClinicalRecordRow {
  id: number;
  patient_key: string;
  patient_name: string;
  diagnosis: string | null;
  affected_area: string | null;
  insurance: string | null;
  sessions_completed: number;
  sessions_total: number | null;
  general_notes: string | null;
  created_at: string;
  updated_at: string;
}

interface RawClinicalSessionRow {
  id: number;
  record_id: number;
  session_number: number | null;
  treatment: string | null;
  evolution_notes: string;
  pain_level: number | null;
  session_date: string;
}

function normalizePatientKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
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

      CREATE TABLE IF NOT EXISTS patients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        telegram_chat_id TEXT NOT NULL UNIQUE,
        telegram_username TEXT,
        phone TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_patients_active_name
        ON patients(active, name);

      CREATE TABLE IF NOT EXISTS sent_appointment_reminders (
        event_id TEXT PRIMARY KEY,
        token TEXT,
        patient_id INTEGER,
        telegram_chat_id TEXT NOT NULL,
        event_summary TEXT NOT NULL,
        event_start_iso TEXT NOT NULL,
        response_status TEXT NOT NULL DEFAULT 'pending',
        responded_at TEXT,
        sent_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS clinical_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        patient_key TEXT NOT NULL UNIQUE,
        patient_name TEXT NOT NULL,
        diagnosis TEXT,
        affected_area TEXT,
        insurance TEXT,
        sessions_completed INTEGER NOT NULL DEFAULT 0,
        sessions_total INTEGER,
        general_notes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_clinical_records_patient_key
        ON clinical_records(patient_key);

      CREATE TABLE IF NOT EXISTS clinical_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER NOT NULL REFERENCES clinical_records(id) ON DELETE CASCADE,
        session_number INTEGER,
        treatment TEXT,
        evolution_notes TEXT NOT NULL,
        pain_level INTEGER,
        session_date TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_clinical_sessions_record_id
        ON clinical_sessions(record_id, id DESC);
    `);

    // Safe forward-compatible migrations for existing SQLite databases
    const safeMigrations = [
      `ALTER TABLE sent_appointment_reminders ADD COLUMN token TEXT`,
      `ALTER TABLE sent_appointment_reminders ADD COLUMN response_status TEXT NOT NULL DEFAULT 'pending'`,
      `ALTER TABLE sent_appointment_reminders ADD COLUMN responded_at TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_sent_appointment_reminders_token ON sent_appointment_reminders(token)`,
    ];

    for (const sql of safeMigrations) {
      try {
        this.db.exec(sql);
      } catch {
        // Ignore duplicate column error if already migrated
      }
    }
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

  // ==========================================================================
  // PATIENTS & AUTOMATED APPOINTMENT REMINDERS
  // ==========================================================================

  public upsertPatient(params: {
    name: string;
    telegramChatId: string;
    telegramUsername?: string | null;
    phone?: string | null;
    active?: boolean;
  }): PatientRecord {
    const cleanName = params.name.trim();
    const cleanChatId = params.telegramChatId.trim();
    const activeVal = params.active === false ? 0 : 1;

    this.db
      .prepare(
        `
      INSERT INTO patients (name, telegram_chat_id, telegram_username, phone, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(telegram_chat_id) DO UPDATE SET
        name = excluded.name,
        telegram_username = COALESCE(excluded.telegram_username, patients.telegram_username),
        phone = COALESCE(excluded.phone, patients.phone),
        active = excluded.active,
        updated_at = datetime('now')
    `
      )
      .run(
        cleanName,
        cleanChatId,
        params.telegramUsername?.trim() || null,
        params.phone?.trim() || null,
        activeVal
      );

    return this.getPatientByChatId(cleanChatId)!;
  }

  public getPatientByChatId(telegramChatId: string): PatientRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM patients WHERE telegram_chat_id = ?`)
      .get(telegramChatId.trim()) as unknown as RawPatientRow | undefined;

    return row ? this.mapPatientRow(row) : null;
  }

  public listPatients(params?: {
    onlyActive?: boolean;
    query?: string;
  }): PatientRecord[] {
    const conditions: string[] = [];
    const bindings: SQLInputValue[] = [];

    if (params?.onlyActive !== false) {
      conditions.push('active = 1');
    }

    if (params?.query && params.query.trim()) {
      const pattern = `%${params.query.trim()}%`;
      conditions.push(
        '(name LIKE ? OR telegram_chat_id LIKE ? OR COALESCE(telegram_username, \'\') LIKE ? OR COALESCE(phone, \'\') LIKE ?)'
      );
      bindings.push(pattern, pattern, pattern, pattern);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM patients ${whereClause} ORDER BY name ASC`)
      .all(...bindings) as unknown as RawPatientRow[];

    return rows.map((r) => this.mapPatientRow(r));
  }

  public setPatientActive(telegramChatId: string, active: boolean): boolean {
    const info = this.db
      .prepare(
        `UPDATE patients SET active = ?, updated_at = datetime('now') WHERE telegram_chat_id = ?`
      )
      .run(active ? 1 : 0, telegramChatId.trim());
    return Number(info.changes) > 0;
  }

  public deletePatient(telegramChatId: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM patients WHERE telegram_chat_id = ?`)
      .run(telegramChatId.trim());
    return Number(info.changes) > 0;
  }

  public hasSentAppointmentReminder(eventId: string): boolean {
    const row = this.db
      .prepare(`SELECT event_id FROM sent_appointment_reminders WHERE event_id = ?`)
      .get(eventId) as unknown as { event_id: string } | undefined;
    return Boolean(row);
  }

  public recordSentAppointmentReminder(params: {
    eventId: string;
    token: string;
    patientId?: number | null;
    telegramChatId: string;
    eventSummary: string;
    eventStartIso: string;
  }): void {
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO sent_appointment_reminders (
        event_id, token, patient_id, telegram_chat_id, event_summary, event_start_iso, response_status, responded_at, sent_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, datetime('now'))
    `
      )
      .run(
        params.eventId,
        params.token,
        params.patientId ?? null,
        params.telegramChatId,
        params.eventSummary,
        params.eventStartIso
      );
  }

  public getSentAppointmentReminderByToken(
    token: string
  ): SentAppointmentReminderRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM sent_appointment_reminders WHERE token = ?`)
      .get(token.trim()) as unknown as RawSentAppointmentReminderRow | undefined;

    return row ? this.mapSentAppointmentReminderRow(row) : null;
  }

  public updateAppointmentReminderResponse(
    token: string,
    status: 'confirmed' | 'cancelled'
  ): boolean {
    const info = this.db
      .prepare(
        `
      UPDATE sent_appointment_reminders
      SET response_status = ?, responded_at = datetime('now')
      WHERE token = ?
    `
      )
      .run(status, token.trim());
    return Number(info.changes) > 0;
  }

  public listSentAppointmentReminders(
    limit = 20
  ): SentAppointmentReminderRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sent_appointment_reminders ORDER BY sent_at DESC LIMIT ?`
      )
      .all(limit) as unknown as RawSentAppointmentReminderRow[];

    return rows.map((r) => this.mapSentAppointmentReminderRow(r));
  }

  private mapSentAppointmentReminderRow(
    row: RawSentAppointmentReminderRow
  ): SentAppointmentReminderRecord {
    return {
      eventId: row.event_id,
      token: row.token ?? null,
      patientId: row.patient_id,
      telegramChatId: row.telegram_chat_id,
      eventSummary: row.event_summary,
      eventStartIso: row.event_start_iso,
      responseStatus: row.response_status ?? 'pending',
      respondedAt: row.responded_at ?? null,
      sentAt: row.sent_at,
    };
  }

  private mapPatientRow(row: RawPatientRow): PatientRecord {
    return {
      id: Number(row.id),
      name: row.name,
      telegramChatId: row.telegram_chat_id,
      telegramUsername: row.telegram_username,
      phone: row.phone,
      active: row.active === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ==========================================================================
  // CLINICAL RECORDS & SESSION EVOLUTION TRACKING
  // ==========================================================================

  public upsertClinicalRecord(params: {
    patientName: string;
    diagnosis?: string;
    affectedArea?: string;
    insurance?: string;
    sessionsCompleted?: number;
    sessionsTotal?: number;
    generalNotes?: string;
  }): ClinicalRecord {
    const cleanName = params.patientName.trim();
    const patientKey = normalizePatientKey(cleanName);
    const existing = this.getClinicalRecordByKey(patientKey);

    const nextDiagnosis =
      params.diagnosis !== undefined
        ? params.diagnosis.trim() || null
        : (existing?.diagnosis ?? null);
    const nextArea =
      params.affectedArea !== undefined
        ? params.affectedArea.trim() || null
        : (existing?.affectedArea ?? null);
    const nextInsurance =
      params.insurance !== undefined
        ? params.insurance.trim() || null
        : (existing?.insurance ?? null);
    const nextCompleted =
      params.sessionsCompleted !== undefined
        ? Math.max(0, Math.floor(params.sessionsCompleted))
        : (existing?.sessionsCompleted ?? 0);
    const nextTotal =
      params.sessionsTotal !== undefined
        ? Math.max(1, Math.floor(params.sessionsTotal))
        : (existing?.sessionsTotal ?? null);
    const nextNotes =
      params.generalNotes !== undefined
        ? params.generalNotes.trim() || null
        : (existing?.generalNotes ?? null);

    this.db
      .prepare(
        `
      INSERT INTO clinical_records (
        patient_key, patient_name, diagnosis, affected_area, insurance,
        sessions_completed, sessions_total, general_notes, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(patient_key) DO UPDATE SET
        patient_name = excluded.patient_name,
        diagnosis = excluded.diagnosis,
        affected_area = excluded.affected_area,
        insurance = excluded.insurance,
        sessions_completed = excluded.sessions_completed,
        sessions_total = excluded.sessions_total,
        general_notes = excluded.general_notes,
        updated_at = datetime('now')
    `
      )
      .run(
        patientKey,
        cleanName,
        nextDiagnosis,
        nextArea,
        nextInsurance,
        nextCompleted,
        nextTotal,
        nextNotes
      );

    return this.getClinicalRecordByKey(patientKey)!;
  }

  public getClinicalRecordByKey(patientKey: string): ClinicalRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM clinical_records WHERE patient_key = ?`)
      .get(patientKey) as unknown as RawClinicalRecordRow | undefined;

    return row ? this.mapClinicalRecordRow(row) : null;
  }

  public findClinicalRecords(query?: string, limit = 25): ClinicalRecord[] {
    if (!query || !query.trim()) {
      const rows = this.db
        .prepare(
          `SELECT * FROM clinical_records ORDER BY updated_at DESC, id DESC LIMIT ?`
        )
        .all(limit) as unknown as RawClinicalRecordRow[];
      return rows.map((r) => this.mapClinicalRecordRow(r));
    }

    const normalized = normalizePatientKey(query);
    const exact = this.getClinicalRecordByKey(normalized);
    if (exact) {
      return [exact];
    }

    const pattern = `%${normalized}%`;
    const rawPattern = `%${query.trim()}%`;
    const rows = this.db
      .prepare(
        `
      SELECT * FROM clinical_records
      WHERE patient_key LIKE ? OR patient_name LIKE ? OR COALESCE(diagnosis, '') LIKE ? OR COALESCE(affected_area, '') LIKE ?
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `
      )
      .all(pattern, rawPattern, rawPattern, rawPattern, limit) as unknown as RawClinicalRecordRow[];

    return rows.map((r) => this.mapClinicalRecordRow(r));
  }

  public logClinicalSession(params: {
    patientName: string;
    evolutionNotes: string;
    treatment?: string;
    painLevel?: number;
    incrementSessionCount?: boolean;
    sessionsTotal?: number;
    diagnosis?: string;
    affectedArea?: string;
    insurance?: string;
  }): { record: ClinicalRecord; session: ClinicalSessionRecord } {
    // Match existing record by partial/exact key if unique, otherwise upsert by patientName
    const matches = this.findClinicalRecords(params.patientName, 5);
    const targetName =
      matches.length === 1 ? matches[0]!.patientName : params.patientName.trim();

    let record = this.upsertClinicalRecord({
      patientName: targetName,
      diagnosis: params.diagnosis,
      affectedArea: params.affectedArea,
      insurance: params.insurance,
      sessionsTotal: params.sessionsTotal,
    });

    const shouldIncrement = params.incrementSessionCount !== false;
    const nextSessionNumber = shouldIncrement
      ? record.sessionsCompleted + 1
      : record.sessionsCompleted || 1;

    if (shouldIncrement) {
      record = this.upsertClinicalRecord({
        patientName: record.patientName,
        sessionsCompleted: nextSessionNumber,
      });
    }

    const clampedPain =
      params.painLevel !== undefined
        ? Math.max(0, Math.min(10, Math.round(params.painLevel)))
        : null;

    const info = this.db
      .prepare(
        `
      INSERT INTO clinical_sessions (
        record_id, session_number, treatment, evolution_notes, pain_level, session_date
      )
      VALUES (?, ?, ?, ?, ?, datetime('now'))
    `
      )
      .run(
        record.id,
        nextSessionNumber,
        params.treatment?.trim() || null,
        params.evolutionNotes.trim(),
        clampedPain
      );

    const sessionRow = this.db
      .prepare(`SELECT * FROM clinical_sessions WHERE id = ?`)
      .get(Number(info.lastInsertRowid)) as unknown as RawClinicalSessionRow;

    return {
      record,
      session: this.mapClinicalSessionRow(sessionRow),
    };
  }

  public getClinicalSessions(
    recordId: number,
    limit = 10
  ): ClinicalSessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM clinical_sessions WHERE record_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(recordId, limit) as unknown as RawClinicalSessionRow[];

    return rows.map((r) => this.mapClinicalSessionRow(r));
  }

  private mapClinicalRecordRow(row: RawClinicalRecordRow): ClinicalRecord {
    return {
      id: Number(row.id),
      patientKey: row.patient_key,
      patientName: row.patient_name,
      diagnosis: row.diagnosis,
      affectedArea: row.affected_area,
      insurance: row.insurance,
      sessionsCompleted: Number(row.sessions_completed),
      sessionsTotal:
        row.sessions_total !== null && row.sessions_total !== undefined
          ? Number(row.sessions_total)
          : null,
      generalNotes: row.general_notes,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapClinicalSessionRow(row: RawClinicalSessionRow): ClinicalSessionRecord {
    return {
      id: Number(row.id),
      recordId: Number(row.record_id),
      sessionNumber:
        row.session_number !== null && row.session_number !== undefined
          ? Number(row.session_number)
          : null,
      treatment: row.treatment,
      evolutionNotes: row.evolution_notes,
      painLevel:
        row.pain_level !== null && row.pain_level !== undefined
          ? Number(row.pain_level)
          : null,
      sessionDate: row.session_date,
    };
  }

  public close(): void {
    this.db.close();
  }
}
