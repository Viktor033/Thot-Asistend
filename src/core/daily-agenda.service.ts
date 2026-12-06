import { Cron } from 'croner';
import type { Logger } from 'pino';
import type { ThothDatabase } from '../storage/database.js';
import {
  GoogleCalendarClient,
  simplifyEvent,
  type GoogleCalendarConfig,
  type SimplifiedCalendarEvent,
} from '../tools/calendar.tool.js';
import type { ClinicalRecord, OutgoingMessage } from './types.js';

export interface DailyAgendaServiceOptions {
  db: ThothDatabase;
  calendarConfig: GoogleCalendarConfig;
  sendTelegramMessage: (message: OutgoingMessage) => Promise<void>;
  logger: Logger;
  timezone: string;
  cronExpression: string;
  enabled: boolean;
  adminChatId?: string;
}

const WEEKDAY_SHORT_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function getLocalDateParts(
  date: Date,
  timeZone: string
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);

  const num = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const wd = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const wdMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: num('hour') % 24,
    minute: num('minute'),
    weekday: wdMap[wd] ?? 1,
  };
}

function getTimezoneOffsetString(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    const match = tzName.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (!match) return '+00:00';
    return `${match[1]}${pad2(Number(match[2]))}:${pad2(Number(match[3] ?? '0'))}`;
  } catch {
    return '+00:00';
  }
}

export class DailyAgendaService {
  private readonly calendarClient: GoogleCalendarClient;
  private cronRunner: Cron | null = null;

  constructor(private readonly options: DailyAgendaServiceOptions) {
    this.calendarClient = new GoogleCalendarClient(options.calendarConfig);
  }

  public start(): void {
    if (!this.options.enabled) {
      this.options.logger.info('DailyAgendaService disabled via ENABLE_DAILY_AGENDA=false');
      return;
    }

    if (!this.calendarClient.isConfigured() || !this.options.adminChatId) {
      this.options.logger.info(
        'DailyAgendaService skipped: Google Calendar or admin Telegram ID not configured.'
      );
      return;
    }

    if (this.cronRunner) {
      this.cronRunner.stop();
    }

    this.cronRunner = new Cron(
      this.options.cronExpression,
      { timezone: this.options.timezone },
      async () => {
        await this.sendTodayAgendaToAdmin();
      }
    );

    this.options.logger.info(
      {
        cronExpression: this.options.cronExpression,
        timezone: this.options.timezone,
        nextRun: this.cronRunner.nextRun()?.toISOString() ?? null,
      },
      '☀️ DailyAgendaService started (automated morning agenda summary)'
    );
  }

  public stop(): void {
    if (this.cronRunner) {
      this.cronRunner.stop();
      this.cronRunner = null;
      this.options.logger.info('DailyAgendaService stopped');
    }
  }

  /**
   * Builds the compact daily agenda summary for today (usable by both the 8 AM cron and `/hoy`).
   */
  public async buildTodayAgendaMessage(): Promise<string> {
    const now = new Date();
    const today = getLocalDateParts(now, this.options.timezone);
    const offset = getTimezoneOffsetString(now, this.options.timezone);

    const startIso = `${today.year}-${pad2(today.month)}-${pad2(today.day)}T00:00:00${offset}`;
    const endIso = `${today.year}-${pad2(today.month)}-${pad2(today.day)}T23:59:59${offset}`;
    const dayHeader = `${WEEKDAY_SHORT_ES[today.weekday]} ${pad2(today.day)}/${pad2(today.month)}`;

    if (!this.calendarClient.isConfigured()) {
      return '⚠️ Google Calendar no está configurado.';
    }

    const res = await this.calendarClient.apiRequest<{
      items?: Record<string, any>[];
    }>({
      method: 'GET',
      pathSuffix: '/events',
      query: {
        singleEvents: 'true',
        orderBy: 'startTime',
        timeMin: new Date(startIso).toISOString(),
        timeMax: new Date(endIso).toISOString(),
        maxResults: '50',
      },
    });

    const events = (res.items ?? [])
      .filter((ev) => ev.status !== 'cancelled')
      .map(simplifyEvent);

    if (events.length === 0) {
      return `☀️ *Agenda de hoy — ${dayHeader}*\nNo tenés turnos agendados para hoy.`;
    }

    // Load clinical records once to enrich appointments with session progress (e.g. [4/10] or [9/10 ⚠️])
    const clinicalRecords = this.options.db.findClinicalRecords(undefined, 100);
    const sortedRecords = [...clinicalRecords].sort(
      (a, b) => b.patientName.length - a.patientName.length
    );

    const lines = events.map((ev) =>
      this.formatEventLine(ev, sortedRecords)
    );

    const countLabel =
      events.length === 1 ? '1 turno' : `${events.length} turnos`;

    return [
      `☀️ *Agenda de hoy — ${dayHeader}* (${countLabel})`,
      '',
      ...lines,
    ].join('\n');
  }

  public async sendTodayAgendaToAdmin(): Promise<void> {
    if (!this.options.adminChatId) return;

    try {
      const text = await this.buildTodayAgendaMessage();
      await this.options.sendTelegramMessage({
        channel: 'telegram',
        chatId: this.options.adminChatId,
        text,
        parseMode: 'Markdown',
      });

      this.options.logger.info(
        { adminChatId: this.options.adminChatId },
        '☀️ [DAILY-AGENDA] Sent morning agenda summary to admin on Telegram'
      );
    } catch (err) {
      this.options.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        '❌ [DAILY-AGENDA] Failed to send daily morning agenda summary'
      );
    }
  }

  private formatEventLine(
    ev: SimplifiedCalendarEvent,
    clinicalRecords: ClinicalRecord[]
  ): string {
    const timeRange = this.formatTimeRange(ev.start, ev.end);
    const haystack = normalizeText(`${ev.summary} ${ev.description ?? ''}`);

    let sessionBadge = '';
    for (const rec of clinicalRecords) {
      const needle = normalizeText(rec.patientName);
      if (needle.length >= 3 && haystack.includes(needle)) {
        const counter = rec.sessionsTotal
          ? `${rec.sessionsCompleted}/${rec.sessionsTotal}`
          : `${rec.sessionsCompleted}`;
        const warn =
          rec.sessionsTotal && rec.sessionsTotal - rec.sessionsCompleted <= 1
            ? ' ⚠️'
            : '';
        sessionBadge = ` [${counter}${warn}]`;
        break;
      }
    }

    return `• ${timeRange} — *${ev.summary}*${sessionBadge}`;
  }

  private formatTimeRange(start: string | null, end: string | null): string {
    if (!start) return 'Sin horario';
    if (!start.includes('T')) return 'Todo el día';

    const sDate = new Date(start);
    if (Number.isNaN(sDate.getTime())) return start;
    const s = getLocalDateParts(sDate, this.options.timezone);
    const startStr = `${pad2(s.hour)}:${pad2(s.minute)}`;

    if (!end || !end.includes('T')) return startStr;
    const eDate = new Date(end);
    if (Number.isNaN(eDate.getTime())) return startStr;
    const e = getLocalDateParts(eDate, this.options.timezone);
    return `${startStr}–${pad2(e.hour)}:${pad2(e.minute)}`;
  }
}
