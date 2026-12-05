import type { Logger } from 'pino';
import {
  findClinicServiceById,
  type ClinicService,
} from '../config/clinic.services.js';
import type { ThothDatabase } from '../storage/database.js';
import {
  GoogleCalendarClient,
  simplifyEvent,
  type GoogleCalendarConfig,
} from '../tools/calendar.tool.js';
import type { OutgoingMessage } from './types.js';

export interface ClinicBookingServiceOptions {
  db: ThothDatabase;
  calendarConfig: GoogleCalendarConfig;
  sendTelegramMessage: (message: OutgoingMessage) => Promise<void>;
  logger: Logger;
  timezone: string;
  workDays: number[]; // 0=Sun, 1=Mon, ..., 6=Sat
  startHour: number; // e.g. 9
  endHour: number; // e.g. 19
  slotStepMinutes: number; // e.g. 60 or 30
  daysAhead: number; // e.g. 7
  minLeadHours: number; // e.g. 2
  adminChatId?: string;
}

export interface AvailableDay {
  dateKey: string; // YYYY-MM-DD
  compactDate: string; // YYYYMMDD
  label: string; // e.g. "Lun 07/12"
  freeSlotsCount: number;
}

export interface AvailableSlot {
  timeLabel: string; // e.g. "15:00"
  compactTime: string; // e.g. "1500"
  startIso: string;
  endIso: string;
}

export interface BookingResult {
  ok: boolean;
  message: string;
  eventSummary?: string;
  formattedSlot?: string;
}

interface BusyInterval {
  startMs: number;
  endMs: number;
}

const WEEKDAY_SHORT_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Extracts local calendar date/time parts in an IANA timezone using standard Intl API.
 */
function getLocalParts(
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
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const getNum = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  return {
    year: getNum('year'),
    month: getNum('month'),
    day: getNum('day'),
    hour: getNum('hour') % 24,
    minute: getNum('minute'),
    weekday: weekdayMap[weekdayStr] ?? 1,
  };
}

/**
 * Resolves the UTC offset string (e.g. "-03:00") for an IANA timezone at a given instant.
 */
function getTimezoneOffsetString(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    const match = tzName.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (!match) return '+00:00';
    const sign = match[1]!;
    const hh = pad2(Number(match[2]!));
    const mm = pad2(Number(match[3] ?? '0'));
    return `${sign}${hh}:${mm}`;
  } catch {
    return '+00:00';
  }
}

/**
 * Builds an exact ISO-8601 timestamp with local timezone offset (e.g. "2026-12-07T15:00:00-03:00")
 * and returns both the ISO string and its corresponding UTC Date.
 */
function buildLocalDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): { iso: string; date: Date } {
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  const offset = getTimezoneOffsetString(probe, timeZone);
  const iso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00${offset}`;
  return { iso, date: new Date(iso) };
}

export class ClinicBookingService {
  private readonly calendarClient: GoogleCalendarClient;
  private readonly workDaySet: Set<number>;

  constructor(private readonly options: ClinicBookingServiceOptions) {
    this.calendarClient = new GoogleCalendarClient(options.calendarConfig);
    this.workDaySet = new Set(options.workDays);
  }

  public isReady(): boolean {
    return this.calendarClient.isConfigured();
  }

  /**
   * Lists upcoming working days that have at least one available slot for the given service.
   */
  public async getAvailableDays(serviceId: string): Promise<AvailableDay[]> {
    const service = findClinicServiceById(serviceId);
    if (!service || !this.calendarClient.isConfigured()) {
      return [];
    }

    const now = new Date();
    const todayLocal = getLocalParts(now, this.options.timezone);
    const candidateDays: Array<{
      year: number;
      month: number;
      day: number;
      weekday: number;
      dateKey: string;
      compactDate: string;
      label: string;
    }> = [];

    // Collect up to `daysAhead` upcoming working days (scanning up to 21 calendar days)
    for (let offset = 0; offset < 21 && candidateDays.length < this.options.daysAhead; offset++) {
      const probeUtc = new Date(
        Date.UTC(todayLocal.year, todayLocal.month - 1, todayLocal.day + offset, 12, 0, 0)
      );
      const p = getLocalParts(probeUtc, this.options.timezone);
      if (!this.workDaySet.has(p.weekday)) continue;

      const dateKey = `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
      const compactDate = `${p.year}${pad2(p.month)}${pad2(p.day)}`;
      const label = `${WEEKDAY_SHORT_ES[p.weekday]} ${pad2(p.day)}/${pad2(p.month)}`;
      candidateDays.push({
        year: p.year,
        month: p.month,
        day: p.day,
        weekday: p.weekday,
        dateKey,
        compactDate,
        label,
      });
    }

    if (candidateDays.length === 0) return [];

    const first = candidateDays[0]!;
    const last = candidateDays[candidateDays.length - 1]!;
    const rangeStart = buildLocalDateTime(
      first.year,
      first.month,
      first.day,
      0,
      0,
      this.options.timezone
    ).date;
    const rangeEnd = buildLocalDateTime(
      last.year,
      last.month,
      last.day,
      23,
      59,
      this.options.timezone
    ).date;

    const busyIntervals = await this.fetchBusyIntervals(rangeStart, rangeEnd);
    const availableDays: AvailableDay[] = [];

    for (const day of candidateDays) {
      const slots = this.computeFreeSlotsForDay(
        day.year,
        day.month,
        day.day,
        service,
        busyIntervals,
        now
      );
      if (slots.length > 0) {
        availableDays.push({
          dateKey: day.dateKey,
          compactDate: day.compactDate,
          label: day.label,
          freeSlotsCount: slots.length,
        });
      }
    }

    return availableDays;
  }

  /**
   * Lists exact free time slots for a specific day (`YYYY-MM-DD` or `YYYYMMDD`) and service.
   */
  public async getAvailableSlotsForDay(
    serviceId: string,
    rawDate: string
  ): Promise<{ dayLabel: string; dateKey: string; slots: AvailableSlot[] }> {
    const service = findClinicServiceById(serviceId);
    const parsed = this.parseDateKey(rawDate);
    if (!service || !parsed || !this.calendarClient.isConfigured()) {
      return { dayLabel: rawDate, dateKey: rawDate, slots: [] };
    }

    const { year, month, day } = parsed;
    const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
    const dayStart = buildLocalDateTime(
      year,
      month,
      day,
      0,
      0,
      this.options.timezone
    ).date;
    const dayEnd = buildLocalDateTime(
      year,
      month,
      day,
      23,
      59,
      this.options.timezone
    ).date;

    const parts = getLocalParts(
      new Date(Date.UTC(year, month - 1, day, 12, 0, 0)),
      this.options.timezone
    );
    const dayLabel = `${WEEKDAY_SHORT_ES[parts.weekday]} ${pad2(day)}/${pad2(month)}`;

    const busyIntervals = await this.fetchBusyIntervals(dayStart, dayEnd);
    const slots = this.computeFreeSlotsForDay(
      year,
      month,
      day,
      service,
      busyIntervals,
      new Date()
    );

    return { dayLabel, dateKey, slots };
  }

  /**
   * Books a selected slot directly into Google Calendar after verifying it is still free,
   * embeds `telegram_chat_id` for 12-hour automated reminders, and notifies the kinesiologist.
   */
  public async bookSlot(params: {
    serviceId: string;
    compactDate: string; // YYYYMMDD
    compactTime: string; // HHmm
    patientName: string;
    telegramChatId: string;
    telegramUsername?: string | null;
    isAdmin?: boolean;
  }): Promise<BookingResult> {
    const service = findClinicServiceById(params.serviceId);
    const parsedDate = this.parseDateKey(params.compactDate);
    const hour = Number(params.compactTime.slice(0, 2));
    const minute = Number(params.compactTime.slice(2, 4));

    if (
      !service ||
      !parsedDate ||
      !Number.isFinite(hour) ||
      !Number.isFinite(minute)
    ) {
      return {
        ok: false,
        message: '⚠️ Horario o servicio inválido. Probá nuevamente desde /servicios.',
      };
    }

    const { year, month, day } = parsedDate;
    const startObj = buildLocalDateTime(
      year,
      month,
      day,
      hour,
      minute,
      this.options.timezone
    );
    const endDate = new Date(
      startObj.date.getTime() + service.durationMinutes * 60_000
    );
    const endParts = getLocalParts(endDate, this.options.timezone);
    const endObj = buildLocalDateTime(
      endParts.year,
      endParts.month,
      endParts.day,
      endParts.hour,
      endParts.minute,
      this.options.timezone
    );

    if (startObj.date.getTime() <= Date.now()) {
      return {
        ok: false,
        message: '⚠️ Ese horario ya pasó. Elegí otro horario disponible.',
      };
    }

    // Re-check Google Calendar right before booking to prevent double-booking race conditions
    const busy = await this.fetchBusyIntervals(startObj.date, endObj.date);
    const overlaps = busy.some(
      (b) =>
        startObj.date.getTime() < b.endMs && endObj.date.getTime() > b.startMs
    );

    if (overlaps) {
      return {
        ok: false,
        message:
          '⚠️ Ese horario acaba de ser ocupado. Por favor elegí otro horario disponible en /servicios.',
      };
    }

    // Ensure patient is saved in SQLite for the 12-hour reminder watcher
    const patient = this.options.db.upsertPatient({
      name: params.patientName,
      telegramChatId: params.telegramChatId,
      telegramUsername: params.telegramUsername ?? null,
      active: true,
    });

    const summary = `${service.name} — ${patient.name}`;
    const description = [
      `Servicio: ${service.name} (${service.durationMinutes} min)`,
      `Paciente: ${patient.name}`,
      `telegram_chat_id:${patient.telegramChatId}`,
    ].join('\n');

    await this.calendarClient.apiRequest({
      method: 'POST',
      pathSuffix: '/events',
      body: {
        summary,
        description,
        start: {
          dateTime: startObj.iso,
          timeZone: this.options.timezone,
        },
        end: {
          dateTime: endObj.iso,
          timeZone: this.options.timezone,
        },
        reminders: {
          useDefault: false,
          overrides: [{ method: 'popup', minutes: 30 }],
        },
      },
    });

    const dayParts = getLocalParts(startObj.date, this.options.timezone);
    const formattedSlot = `${WEEKDAY_SHORT_ES[dayParts.weekday]} ${pad2(day)}/${pad2(month)}, ${pad2(hour)}:${pad2(minute)} a ${pad2(endParts.hour)}:${pad2(endParts.minute)}`;

    this.options.logger.info(
      {
        serviceId: service.id,
        patientName: patient.name,
        telegramChatId: patient.telegramChatId,
        startIso: startObj.iso,
        endIso: endObj.iso,
      },
      '✅ [CLINIC-BOOKING] Self-service appointment booked in Google Calendar'
    );

    // Notify kinesiologist on Telegram if booked by a patient
    if (
      this.options.adminChatId &&
      this.options.adminChatId !== params.telegramChatId
    ) {
      await this.options
        .sendTelegramMessage({
          channel: 'telegram',
          chatId: this.options.adminChatId,
          text: `🗓️ *Nuevo turno agendado*\n• *${summary}* — ${formattedSlot}`,
          parseMode: 'Markdown',
        })
        .catch(() => {});
    }

    return {
      ok: true,
      eventSummary: summary,
      formattedSlot,
      message: [
        `✅ *${service.name}* — ${formattedSlot}`,
        '',
        `💡 _${service.preparation}_`,
        '⏰ Te enviaremos un recordatorio automático 12 hs antes.',
      ].join('\n'),
    };
  }

  private async fetchBusyIntervals(
    timeMin: Date,
    timeMax: Date
  ): Promise<BusyInterval[]> {
    const res = await this.calendarClient.apiRequest<{
      items?: Record<string, any>[];
    }>({
      method: 'GET',
      pathSuffix: '/events',
      query: {
        singleEvents: 'true',
        orderBy: 'startTime',
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        maxResults: '100',
      },
    });

    const intervals: BusyInterval[] = [];
    for (const raw of res.items ?? []) {
      if (raw.status === 'cancelled' || raw.transparency === 'transparent') {
        continue;
      }
      const ev = simplifyEvent(raw);
      if (!ev.start || !ev.end) continue;

      // All-day events come as YYYY-MM-DD; convert to local day boundaries
      const startMs = ev.start.includes('T')
        ? new Date(ev.start).getTime()
        : this.parseAllDayBoundaryMs(ev.start, 0, 0);
      const endMs = ev.end.includes('T')
        ? new Date(ev.end).getTime()
        : this.parseAllDayBoundaryMs(ev.end, 0, 0);

      if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs) {
        intervals.push({ startMs, endMs });
      }
    }

    return intervals;
  }

  private computeFreeSlotsForDay(
    year: number,
    month: number,
    day: number,
    service: ClinicService,
    busyIntervals: BusyInterval[],
    now: Date
  ): AvailableSlot[] {
    const slots: AvailableSlot[] = [];
    const minStartMs = now.getTime() + this.options.minLeadHours * 60 * 60 * 1000;
    const closingMinutes = this.options.endHour * 60;
    const step = Math.max(15, this.options.slotStepMinutes);

    for (
      let totalMin = this.options.startHour * 60;
      totalMin + service.durationMinutes <= closingMinutes;
      totalMin += step
    ) {
      const hh = Math.floor(totalMin / 60);
      const mm = totalMin % 60;
      const startObj = buildLocalDateTime(
        year,
        month,
        day,
        hh,
        mm,
        this.options.timezone
      );

      if (startObj.date.getTime() < minStartMs) {
        continue;
      }

      const endMs = startObj.date.getTime() + service.durationMinutes * 60_000;
      const hasConflict = busyIntervals.some(
        (b) => startObj.date.getTime() < b.endMs && endMs > b.startMs
      );

      if (!hasConflict) {
        slots.push({
          timeLabel: `${pad2(hh)}:${pad2(mm)}`,
          compactTime: `${pad2(hh)}${pad2(mm)}`,
          startIso: startObj.iso,
          endIso: new Date(endMs).toISOString(),
        });
      }
    }

    return slots;
  }

  private parseDateKey(
    raw: string
  ): { year: number; month: number; day: number } | null {
    const clean = raw.replace(/-/g, '').trim();
    if (!/^\d{8}$/.test(clean)) return null;
    const year = Number(clean.slice(0, 4));
    const month = Number(clean.slice(4, 6));
    const day = Number(clean.slice(6, 8));
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { year, month, day };
  }

  private parseAllDayBoundaryMs(
    yyyyMmDd: string,
    hour: number,
    minute: number
  ): number {
    const parsed = this.parseDateKey(yyyyMmDd);
    if (!parsed) return Number.NaN;
    return buildLocalDateTime(
      parsed.year,
      parsed.month,
      parsed.day,
      hour,
      minute,
      this.options.timezone
    ).date.getTime();
  }
}
