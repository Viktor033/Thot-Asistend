import crypto from 'node:crypto';
import { Cron } from 'croner';
import type { Logger } from 'pino';
import type { ThothDatabase } from '../storage/database.js';
import {
  GoogleCalendarClient,
  simplifyEvent,
  type GoogleCalendarConfig,
  type SimplifiedCalendarEvent,
} from '../tools/calendar.tool.js';
import type { OutgoingMessage, PatientRecord } from './types.js';

export type SendTelegramFn = (message: OutgoingMessage) => Promise<void>;

export interface PatientReminderServiceOptions {
  db: ThothDatabase;
  calendarConfig: GoogleCalendarConfig;
  sendTelegramMessage: SendTelegramFn;
  logger: Logger;
  timezone: string;
  hoursBefore: number;
  checkCron: string;
  adminChatId?: string;
}

export interface ReminderCheckSummary {
  checkedEvents: number;
  remindersSent: number;
  skippedAlreadySent: number;
  unmatchedEvents: string[];
  errors: string[];
}

function normalizeForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export class PatientReminderService {
  private readonly calendarClient: GoogleCalendarClient;
  private cronRunner: Cron | null = null;
  private isChecking = false;

  constructor(private readonly options: PatientReminderServiceOptions) {
    this.calendarClient = new GoogleCalendarClient(options.calendarConfig);
  }

  public start(): void {
    if (!this.calendarClient.isConfigured()) {
      this.options.logger.info(
        'PatientReminderService skipped: Google Calendar is not configured.'
      );
      return;
    }

    if (this.cronRunner) {
      this.cronRunner.stop();
    }

    this.cronRunner = new Cron(
      this.options.checkCron,
      { timezone: this.options.timezone },
      async () => {
        await this.checkAndSendReminders();
      }
    );

    this.options.logger.info(
      {
        hoursBefore: this.options.hoursBefore,
        checkCron: this.options.checkCron,
        timezone: this.options.timezone,
        nextCheck: this.cronRunner.nextRun()?.toISOString() ?? null,
      },
      '🏥 PatientReminderService started (automated Telegram reminders before appointments)'
    );

    // Run an initial check 8 seconds after boot so pending appointments within 12h are caught immediately
    setTimeout(() => {
      void this.checkAndSendReminders();
    }, 8000);
  }

  public stop(): void {
    if (this.cronRunner) {
      this.cronRunner.stop();
      this.cronRunner = null;
      this.options.logger.info('PatientReminderService stopped');
    }
  }

  /**
   * Scans Google Calendar for appointments starting within the next `hoursBefore` hours (default: 12h)
   * and dispatches a Telegram reminder to each matched patient once per event ID.
   */
  public async checkAndSendReminders(): Promise<ReminderCheckSummary> {
    const summary: ReminderCheckSummary = {
      checkedEvents: 0,
      remindersSent: 0,
      skippedAlreadySent: 0,
      unmatchedEvents: [],
      errors: [],
    };

    if (this.isChecking || !this.calendarClient.isConfigured()) {
      return summary;
    }

    this.isChecking = true;

    try {
      const now = new Date();
      const windowEnd = new Date(
        now.getTime() + this.options.hoursBefore * 60 * 60 * 1000
      );

      const res = await this.calendarClient.apiRequest<{
        items?: Record<string, any>[];
      }>({
        method: 'GET',
        pathSuffix: '/events',
        query: {
          singleEvents: 'true',
          orderBy: 'startTime',
          timeMin: now.toISOString(),
          timeMax: windowEnd.toISOString(),
          maxResults: '50',
        },
      });

      const events = (res.items ?? [])
        .filter((ev) => ev.status !== 'cancelled')
        .map(simplifyEvent);

      summary.checkedEvents = events.length;

      if (events.length === 0) {
        return summary;
      }

      const activePatients = this.options.db.listPatients({ onlyActive: true });

      for (const event of events) {
        if (!event.id || !event.start) continue;

        // Ensure appointment actually starts in the future (ignore already-started events)
        const startDate = new Date(event.start);
        if (Number.isNaN(startDate.getTime()) || startDate.getTime() <= now.getTime()) {
          continue;
        }

        if (this.options.db.hasSentAppointmentReminder(event.id)) {
          summary.skippedAlreadySent += 1;
          continue;
        }

        const matched = this.matchPatientForEvent(event, activePatients);
        if (!matched) {
          summary.unmatchedEvents.push(`${event.summary} (${event.start})`);
          continue;
        }

        try {
          const token = crypto.randomBytes(4).toString('hex');
          const formattedDateTime = this.formatAppointmentTime(startDate);
          const patientGreeting = matched.patientName
            ? `Hola *${matched.patientName}*`
            : 'Hola';

          const reminderText = [
            '⏰ *Recordatorio de turno*',
            '',
            `${patientGreeting}, te recordamos tu próximo turno:`,
            `• *Cita:* ${event.summary}`,
            `• *Fecha y hora:* ${formattedDateTime}`,
            event.location ? `• *Lugar:* ${event.location}` : null,
            '',
            'Por favor confirmá tu asistencia con los botones de abajo:',
          ]
            .filter((line) => line !== null)
            .join('\n');

          // Save token BEFORE dispatching so rapid clicks immediately after delivery always resolve
          this.options.db.recordSentAppointmentReminder({
            eventId: event.id,
            token,
            patientId: matched.patientId,
            telegramChatId: matched.telegramChatId,
            eventSummary: event.summary,
            eventStartIso: event.start,
          });

          await this.options.sendTelegramMessage({
            channel: 'telegram',
            chatId: matched.telegramChatId,
            text: reminderText,
            parseMode: 'Markdown',
            buttons: [
              [
                {
                  text: '✅ Confirmo asistencia',
                  callbackData: `appt:confirm:${token}`,
                },
                {
                  text: '❌ Cancelar turno',
                  callbackData: `appt:cancel:${token}`,
                },
              ],
            ],
          });

          summary.remindersSent += 1;

          this.options.logger.info(
            {
              eventId: event.id,
              eventSummary: event.summary,
              patientName: matched.patientName,
              telegramChatId: matched.telegramChatId,
            },
            '✅ [PATIENT-REMINDER] Sent 12h Telegram appointment reminder to patient'
          );

          // Notify admin concisely that the reminder was dispatched
          if (
            this.options.adminChatId &&
            this.options.adminChatId !== matched.telegramChatId
          ) {
            await this.options
              .sendTelegramMessage({
                channel: 'telegram',
                chatId: this.options.adminChatId,
                text: `📩 Recordatorio enviado a *${matched.patientName ?? matched.telegramChatId}* — ${event.summary} (${formattedDateTime})`,
                parseMode: 'Markdown',
              })
              .catch(() => {});
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          summary.errors.push(`${event.summary}: ${errMsg}`);
          this.options.logger.error(
            {
              eventId: event.id,
              telegramChatId: matched.telegramChatId,
              err: errMsg,
            },
            '❌ [PATIENT-REMINDER] Failed to send Telegram reminder to patient'
          );
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      summary.errors.push(errMsg);
      this.options.logger.warn(
        { err: errMsg },
        '[PATIENT-REMINDER] Error scanning Google Calendar for upcoming appointments'
      );
    } finally {
      this.isChecking = false;
    }

    return summary;
  }

  /**
   * Handles a patient's tap on "✅ Confirmo asistencia" or "❌ Cancelar turno"
   * in their 12-hour Telegram reminder message.
   */
  public async handleAppointmentButtonAction(params: {
    token: string;
    action: 'confirm' | 'cancel';
    responderChatId: string;
    isAdmin: boolean;
  }): Promise<{
    ok: boolean;
    alreadyHandled?: boolean;
    patientMessage: string;
  }> {
    const { token, action, responderChatId, isAdmin } = params;
    const record = this.options.db.getSentAppointmentReminderByToken(token);

    if (!record) {
      return {
        ok: false,
        patientMessage: '⚠️ Este recordatorio ya expiró o no fue encontrado.',
      };
    }

    if (!isAdmin && record.telegramChatId !== responderChatId) {
      return {
        ok: false,
        patientMessage: '⚠️ No tenés permiso para modificar este turno.',
      };
    }

    if (record.responseStatus !== 'pending') {
      return {
        ok: true,
        alreadyHandled: true,
        patientMessage:
          record.responseStatus === 'confirmed'
            ? '✅ Este turno ya estaba confirmado.'
            : '❌ Este turno ya había sido cancelado.',
      };
    }

    const patient = this.options.db.getPatientByChatId(record.telegramChatId);
    const patientName = patient?.name ?? `Paciente (${record.telegramChatId})`;
    const startDate = new Date(record.eventStartIso);
    const formattedTime = Number.isNaN(startDate.getTime())
      ? record.eventStartIso
      : this.formatAppointmentTime(startDate);

    if (action === 'confirm') {
      this.options.db.updateAppointmentReminderResponse(token, 'confirmed');

      // Visually mark the event as confirmed in Google Calendar (non-fatal if already edited)
      if (!record.eventSummary.startsWith('✅')) {
        try {
          await this.calendarClient.apiRequest({
            method: 'PATCH',
            pathSuffix: `/events/${encodeURIComponent(record.eventId)}`,
            body: {
              summary: `✅ ${record.eventSummary}`,
            },
          });
        } catch (err) {
          this.options.logger.warn(
            {
              eventId: record.eventId,
              err: err instanceof Error ? err.message : String(err),
            },
            '[PATIENT-REMINDER] Could not prefix ✅ on Google Calendar event'
          );
        }
      }

      this.options.logger.info(
        {
          eventId: record.eventId,
          patientName,
          telegramChatId: record.telegramChatId,
        },
        '✅ [PATIENT-REMINDER] Patient confirmed appointment via inline button'
      );

      if (
        this.options.adminChatId &&
        this.options.adminChatId !== responderChatId
      ) {
        await this.options
          .sendTelegramMessage({
            channel: 'telegram',
            chatId: this.options.adminChatId,
            text: `✅ *Turno confirmado* — ${patientName}: *${record.eventSummary}* (${formattedTime})`,
            parseMode: 'Markdown',
          })
          .catch(() => {});
      }

      return {
        ok: true,
        patientMessage: `✅ ¡Gracias! Tu turno quedó *confirmado*:\n• *${record.eventSummary}* — ${formattedTime}\n\n¡Te esperamos!`,
      };
    }

    // action === 'cancel': delete from Google Calendar to free the slot immediately
    try {
      await this.calendarClient.apiRequest({
        method: 'DELETE',
        pathSuffix: `/events/${encodeURIComponent(record.eventId)}`,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // Ignore 404/410 if the event was already removed manually from Google Calendar
      if (!errMsg.includes('404') && !errMsg.includes('410')) {
        this.options.logger.error(
          { eventId: record.eventId, err: errMsg },
          '❌ [PATIENT-REMINDER] Failed to delete cancelled event from Google Calendar'
        );
        return {
          ok: false,
          patientMessage:
            '⚠️ Hubo un error temporal al liberar tu turno en el calendario. Por favor intentá nuevamente en unos segundos.',
        };
      }
    }

    this.options.db.updateAppointmentReminderResponse(token, 'cancelled');

    this.options.logger.info(
      {
        eventId: record.eventId,
        patientName,
        telegramChatId: record.telegramChatId,
      },
      '❌ [PATIENT-REMINDER] Patient cancelled appointment and freed Google Calendar slot'
    );

    if (
      this.options.adminChatId &&
      this.options.adminChatId !== responderChatId
    ) {
      await this.options
        .sendTelegramMessage({
          channel: 'telegram',
          chatId: this.options.adminChatId,
          text: `❌ *Turno cancelado y horario liberado* — ${patientName}: *${record.eventSummary}* (${formattedTime})`,
          parseMode: 'Markdown',
        })
        .catch(() => {});
    }

    return {
      ok: true,
      patientMessage: `❌ Tu turno (*${record.eventSummary}* — ${formattedTime}) fue *cancelado* y liberamos el horario.\n\nSi querés pedir un nuevo turno, tocá /servicios.`,
    };
  }

  /**
   * Matches a Google Calendar event to a patient's Telegram chat ID via:
   * 1. Explicit `telegram_chat_id:<id>` tag in the event description.
   * 2. Accent- and case-insensitive patient name match against event summary/description.
   */
  private matchPatientForEvent(
    event: SimplifiedCalendarEvent,
    activePatients: PatientRecord[]
  ): {
    patientId: number | null;
    patientName: string | null;
    telegramChatId: string;
  } | null {
    const desc = event.description ?? '';

    // 1. Explicit telegram_chat_id:<digits> tag in event description
    const tagMatch = desc.match(/(?:telegram_chat_id|chat_id)\s*[:=]\s*(-?\d+)/i);
    if (tagMatch?.[1]) {
      const chatId = tagMatch[1];
      const existing = activePatients.find((p) => p.telegramChatId === chatId);
      return {
        patientId: existing?.id ?? null,
        patientName: existing?.name ?? null,
        telegramChatId: chatId,
      };
    }

    // 2. Match against registered patients by name (longest full name first to avoid partial ambiguity)
    const haystack = normalizeForMatch(`${event.summary} ${desc}`);
    const sortedByLength = [...activePatients].sort(
      (a, b) => b.name.length - a.name.length
    );

    for (const patient of sortedByLength) {
      const needle = normalizeForMatch(patient.name);
      if (needle.length >= 3 && haystack.includes(needle)) {
        return {
          patientId: patient.id,
          patientName: patient.name,
          telegramChatId: patient.telegramChatId,
        };
      }
    }

    return null;
  }

  private formatAppointmentTime(date: Date): string {
    try {
      const formatter = new Intl.DateTimeFormat('es-AR', {
        timeZone: this.options.timezone,
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      return `${formatter.format(date)} hs`;
    } catch {
      return date.toISOString();
    }
  }
}
