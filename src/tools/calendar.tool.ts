import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentContext,
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';

export interface GoogleCalendarConfig {
  calendarId: string;
  serviceAccountKeyPath?: string;
  serviceAccountEmail?: string;
  privateKey?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
}

interface ServiceAccountJson {
  client_email?: string;
  private_key?: string;
}

interface CreateEventArgs {
  summary: string;
  startIso: string;
  endIso?: string;
  durationMinutes?: number;
  description?: string;
  location?: string;
  attendees?: string[];
  reminderMinutesBefore?: number;
  allowOverlap?: boolean;
}

interface ListEventsArgs {
  timeMinIso?: string;
  timeMaxIso?: string;
  query?: string;
  maxResults?: number;
}

interface UpdateEventArgs {
  eventId: string;
  summary?: string;
  startIso?: string;
  endIso?: string;
  description?: string;
  location?: string;
}

interface DeleteEventArgs {
  eventId: string;
}

export interface SimplifiedCalendarEvent {
  id: string;
  summary: string;
  start: string | null;
  end: string | null;
  location: string | null;
  description: string | null;
  status: string | null;
  htmlLink: string | null;
}

const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function simplifyEvent(raw: Record<string, any>): SimplifiedCalendarEvent {
  return {
    id: String(raw.id ?? ''),
    summary: String(raw.summary ?? '(Sin título)'),
    start: raw.start?.dateTime ?? raw.start?.date ?? null,
    end: raw.end?.dateTime ?? raw.end?.date ?? null,
    location: typeof raw.location === 'string' ? raw.location : null,
    description: typeof raw.description === 'string' ? raw.description : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    htmlLink: typeof raw.htmlLink === 'string' ? raw.htmlLink : null,
  };
}

export class GoogleCalendarClient {
  private cachedAccessToken: string | null = null;
  private tokenExpiresAtMs = 0;

  constructor(private readonly config: GoogleCalendarConfig) {}

  private resolveServiceAccountCredentials(): {
    clientEmail: string;
    privateKey: string;
  } | null {
    if (this.config.serviceAccountKeyPath) {
      const resolvedPath = path.resolve(
        process.cwd(),
        this.config.serviceAccountKeyPath
      );
      if (fs.existsSync(resolvedPath)) {
        const raw = fs.readFileSync(resolvedPath, 'utf-8');
        const parsed = JSON.parse(raw) as ServiceAccountJson;
        if (parsed.client_email && parsed.private_key) {
          return {
            clientEmail: parsed.client_email.trim(),
            privateKey: parsed.private_key,
          };
        }
      }
    }

    if (this.config.serviceAccountEmail && this.config.privateKey) {
      return {
        clientEmail: this.config.serviceAccountEmail.trim(),
        privateKey: this.config.privateKey.replace(/\\n/g, '\n'),
      };
    }

    return null;
  }

  private hasOAuthCredentials(): boolean {
    return Boolean(
      this.config.clientId &&
        this.config.clientSecret &&
        this.config.refreshToken
    );
  }

  public isConfigured(): boolean {
    return Boolean(
      this.resolveServiceAccountCredentials() || this.hasOAuthCredentials()
    );
  }

  public getAuthMode(): 'service_account' | 'oauth2' | 'none' {
    if (this.resolveServiceAccountCredentials()) return 'service_account';
    if (this.hasOAuthCredentials()) return 'oauth2';
    return 'none';
  }

  private async getAccessToken(): Promise<string> {
    if (
      this.cachedAccessToken &&
      Date.now() < this.tokenExpiresAtMs - 60_000
    ) {
      return this.cachedAccessToken;
    }

    const serviceAccount = this.resolveServiceAccountCredentials();
    if (serviceAccount) {
      return await this.fetchServiceAccountToken(
        serviceAccount.clientEmail,
        serviceAccount.privateKey
      );
    }

    if (this.hasOAuthCredentials()) {
      return await this.fetchOAuthRefreshToken();
    }

    throw new Error(
      'Google Calendar no está configurado. Configurá GOOGLE_SERVICE_ACCOUNT_KEY_PATH (y GOOGLE_CALENDAR_ID con tu Gmail) o las credenciales OAuth2 en tu archivo .env.'
    );
  }

  /**
   * Signs a JWT with RS256 using Node.js built-in `node:crypto` (zero extra dependencies)
   * and exchanges it for a Google OAuth2 access token.
   */
  private async fetchServiceAccountToken(
    clientEmail: string,
    privateKey: string
  ): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimSet = base64UrlEncode(
      JSON.stringify({
        iss: clientEmail,
        scope: GOOGLE_CALENDAR_SCOPE,
        aud: GOOGLE_TOKEN_URL,
        exp: nowSec + 3600,
        iat: nowSec,
      })
    );

    const unsignedToken = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedToken);
    signer.end();
    const signature = base64UrlEncode(signer.sign(privateKey));
    const assertion = `${unsignedToken}.${signature}`;

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(
        `Error autenticando Service Account con Google (HTTP ${response.status}): ${errBody}`
      );
    }

    const data = (await response.json()) as {
      access_token: string;
      expires_in?: number;
    };

    this.cachedAccessToken = data.access_token;
    this.tokenExpiresAtMs = Date.now() + (data.expires_in ?? 3600) * 1000;
    return this.cachedAccessToken;
  }

  private async fetchOAuthRefreshToken(): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.config.clientId!,
      client_secret: this.config.clientSecret!,
      refresh_token: this.config.refreshToken!,
      grant_type: 'refresh_token',
    });

    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(
        `Error renovando token OAuth2 de Google Calendar (HTTP ${response.status}): ${errBody}`
      );
    }

    const data = (await response.json()) as {
      access_token: string;
      expires_in?: number;
    };

    this.cachedAccessToken = data.access_token;
    this.tokenExpiresAtMs = Date.now() + (data.expires_in ?? 3600) * 1000;
    return this.cachedAccessToken;
  }

  public getServiceAccountEmail(): string | null {
    return this.resolveServiceAccountCredentials()?.clientEmail ?? null;
  }

  public async apiRequest<T = Record<string, any>>(params: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    pathSuffix: string;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
  }): Promise<T> {
    const token = await this.getAccessToken();
    const encodedCalId = encodeURIComponent(this.config.calendarId || 'primary');
    const url = new URL(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodedCalId}${params.pathSuffix}`
    );

    if (params.query) {
      for (const [k, v] of Object.entries(params.query)) {
        url.searchParams.set(k, v);
      }
    }

    const response = await fetch(url.toString(), {
      method: params.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(params.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(params.body ? { body: JSON.stringify(params.body) } : {}),
    });

    if (!response.ok) {
      const errText = await response.text();
      const saEmail = this.getServiceAccountEmail();

      if (response.status === 404 && saEmail) {
        throw new Error(
          `No se encontró acceso al calendario "${this.config.calendarId}" (HTTP 404). Asegurate de haber compartido tu Google Calendar con "${saEmail}" con permiso "Hacer cambios en eventos".`
        );
      }

      if (
        response.status === 403 &&
        saEmail &&
        !errText.includes('forbiddenForServiceAccounts')
      ) {
        throw new Error(
          `Permiso insuficiente en el calendario "${this.config.calendarId}" (HTTP 403). Verificá que "${saEmail}" tenga el permiso "Hacer cambios en eventos" (no solo "Ver").`
        );
      }

      throw new Error(
        `Google Calendar API HTTP ${response.status}: ${errText}`
      );
    }

    if (response.status === 204) {
      return {} as T;
    }

    return (await response.json()) as T;
  }
}

export async function verifyGoogleCalendarConnection(
  config: GoogleCalendarConfig
): Promise<{
  ok: boolean;
  calendarId: string;
  serviceAccountEmail: string | null;
  summary?: string;
  error?: string;
}> {
  const client = new GoogleCalendarClient(config);
  const serviceAccountEmail = client.getServiceAccountEmail();

  if (!client.isConfigured()) {
    return {
      ok: false,
      calendarId: config.calendarId,
      serviceAccountEmail,
      error: 'Credenciales de Google Calendar no configuradas.',
    };
  }

  try {
    const meta = await client.apiRequest<{ summary?: string; id?: string }>({
      method: 'GET',
      pathSuffix: '',
    });
    return {
      ok: true,
      calendarId: config.calendarId,
      serviceAccountEmail,
      summary: meta.summary ?? meta.id ?? config.calendarId,
    };
  } catch (err) {
    return {
      ok: false,
      calendarId: config.calendarId,
      serviceAccountEmail,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function createCalendarTools(
  config: GoogleCalendarConfig
): ToolDefinition<any>[] {
  const client = new GoogleCalendarClient(config);

  const ensureConfigured = (): ToolExecutionResult | null => {
    if (!client.isConfigured()) {
      return {
        success: false,
        error:
          'Google Calendar todavía no está configurado. Agregá GOOGLE_SERVICE_ACCOUNT_KEY_PATH (y GOOGLE_CALENDAR_ID con tu Gmail) en tu archivo .env y compartí tu calendario con el email de la Service Account.',
      };
    }

    if (
      client.getAuthMode() === 'service_account' &&
      (!config.calendarId || config.calendarId === 'primary')
    ) {
      return {
        success: false,
        error:
          'Al usar una Service Account de Google, debés configurar GOOGLE_CALENDAR_ID en .env con tu correo de Gmail (ej: tuemail@gmail.com) en lugar de "primary", y compartir tu calendario con el email de la Service Account.',
      };
    }

    return null;
  };

  const createEventTool: ToolDefinition<CreateEventArgs> = {
    name: 'calendar_create_event',
    description:
      'Creates a new appointment, meeting, or event in the user Google Calendar with title, start/end ISO-8601 timestamps, optional location, description, attendees, and popup reminder.',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description:
            'Title of the appointment or event (e.g. "Turno con el dentista", "Reunión de proyecto").',
        },
        startIso: {
          type: 'string',
          description:
            'Exact ISO-8601 start datetime including timezone offset (e.g. "2026-12-05T15:00:00-03:00").',
        },
        endIso: {
          type: 'string',
          description:
            'Optional exact ISO-8601 end datetime. If omitted, defaults to startIso + durationMinutes (60 min).',
        },
        durationMinutes: {
          type: 'integer',
          description:
            'Optional duration in minutes used when endIso is omitted (default: 60).',
        },
        description: {
          type: 'string',
          description: 'Optional notes, agenda, or details for the event.',
        },
        location: {
          type: 'string',
          description: 'Optional physical address or meeting link/place.',
        },
        attendees: {
          type: 'array',
          description: 'Optional list of attendee email addresses.',
          items: { type: 'string' },
        },
        reminderMinutesBefore: {
          type: 'integer',
          description:
            'Optional popup reminder minutes before the event (e.g. 15, 30, 60).',
        },
        allowOverlap: {
          type: 'boolean',
          description:
            'Set true ONLY if the user explicitly confirmed they want to double-book over an existing conflicting appointment. Defaults to false (checks availability first).',
        },
      },
      required: ['summary', 'startIso'],
    },
    execute: async (
      args: CreateEventArgs,
      context: AgentContext
    ): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const startDate = new Date(args.startIso);
        if (Number.isNaN(startDate.getTime())) {
          return {
            success: false,
            error: `Fecha de inicio inválida (startIso): "${args.startIso}". Usá formato ISO-8601 como "2026-12-05T15:00:00-03:00".`,
          };
        }

        const durationMin = Math.max(5, Math.min(args.durationMinutes ?? 60, 1440));
        const endDate = args.endIso
          ? new Date(args.endIso)
          : new Date(startDate.getTime() + durationMin * 60_000);
        const endIso = args.endIso ?? endDate.toISOString();

        // Check for overlapping appointments before booking unless user explicitly allowed overlap
        if (!args.allowOverlap) {
          const existingRes = await client.apiRequest<{
            items?: Record<string, any>[];
          }>({
            method: 'GET',
            pathSuffix: '/events',
            query: {
              singleEvents: 'true',
              orderBy: 'startTime',
              timeMin: startDate.toISOString(),
              timeMax: endDate.toISOString(),
              maxResults: '10',
            },
          });

          const conflicts = (existingRes.items ?? [])
            .filter((ev) => ev.status !== 'cancelled' && ev.transparency !== 'transparent')
            .map(simplifyEvent);

          if (conflicts.length > 0) {
            return {
              success: false,
              data: {
                hasConflict: true,
                requestedSlot: {
                  start: args.startIso,
                  end: endIso,
                },
                conflicts,
              },
              error: `Conflicto de horario detectado: ya existen ${conflicts.length} turno(s) superpuestos en ese rango. Avisale al usuario los turnos existentes y preguntale si prefiere otro horario o confirmar con allowOverlap=true.`,
            };
          }
        }

        const payload: Record<string, unknown> = {
          summary: args.summary.trim(),
          start: {
            dateTime: args.startIso,
            timeZone: context.timezone,
          },
          end: {
            dateTime: endIso,
            timeZone: context.timezone,
          },
          ...(args.description ? { description: args.description.trim() } : {}),
          ...(args.location ? { location: args.location.trim() } : {}),
          ...(args.attendees && args.attendees.length > 0
            ? {
                attendees: args.attendees
                  .map((email) => email.trim())
                  .filter(Boolean)
                  .map((email) => ({ email })),
              }
            : {}),
          ...(args.reminderMinutesBefore !== undefined
            ? {
                reminders: {
                  useDefault: false,
                  overrides: [
                    {
                      method: 'popup',
                      minutes: Math.max(0, args.reminderMinutesBefore),
                    },
                  ],
                },
              }
            : {}),
        };

        let created: Record<string, any>;
        let attendeeFallbackNote: string | undefined;

        try {
          created = await client.apiRequest({
            method: 'POST',
            pathSuffix: '/events',
            body: payload,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Service Accounts without Google Workspace Domain-Wide Delegation cannot directly invite attendees.
          // Gracefully retry without attendees and append them to the event description.
          if (
            payload.attendees &&
            (msg.includes('forbiddenForServiceAccounts') ||
              msg.includes('403'))
          ) {
            delete payload.attendees;
            const attendeeList = (args.attendees ?? []).join(', ');
            payload.description = [
              args.description?.trim(),
              `Invitados: ${attendeeList}`,
            ]
              .filter(Boolean)
              .join('\n');

            created = await client.apiRequest({
              method: 'POST',
              pathSuffix: '/events',
              body: payload,
            });
            attendeeFallbackNote =
              'Nota: los emails de invitados se agregaron en la descripción porque la Service Account no envía invitaciones externas sin Google Workspace.';
          } else {
            throw err;
          }
        }

        const event = simplifyEvent(created);
        return {
          success: true,
          data: {
            message: `Cita "${event.summary}" agendada en Google Calendar.`,
            ...(attendeeFallbackNote ? { note: attendeeFallbackNote } : {}),
            event,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Error al crear cita en Google Calendar: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const listEventsTool: ToolDefinition<ListEventsArgs> = {
    name: 'calendar_list_events',
    description:
      'Lists upcoming appointments and events from the user Google Calendar within an optional time range or keyword search.',
    parameters: {
      type: 'object',
      properties: {
        timeMinIso: {
          type: 'string',
          description:
            'Optional ISO-8601 lower bound timestamp. Defaults to current time.',
        },
        timeMaxIso: {
          type: 'string',
          description:
            'Optional ISO-8601 upper bound timestamp. Defaults to 7 days after timeMinIso.',
        },
        query: {
          type: 'string',
          description:
            'Optional keyword to search across event titles and descriptions.',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum number of events to return (default: 15, max: 50).',
        },
      },
    },
    execute: async (
      args: ListEventsArgs,
      context: AgentContext
    ): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const minDate = args.timeMinIso
          ? new Date(args.timeMinIso)
          : context.now;
        const maxDate = args.timeMaxIso
          ? new Date(args.timeMaxIso)
          : new Date(minDate.getTime() + 7 * 24 * 60 * 60 * 1000);

        const queryParams: Record<string, string> = {
          singleEvents: 'true',
          orderBy: 'startTime',
          timeMin: minDate.toISOString(),
          timeMax: maxDate.toISOString(),
          maxResults: String(Math.min(Math.max(args.maxResults ?? 15, 1), 50)),
        };

        if (args.query?.trim()) {
          queryParams.q = args.query.trim();
        }

        const res = await client.apiRequest<{ items?: Record<string, any>[] }>({
          method: 'GET',
          pathSuffix: '/events',
          query: queryParams,
        });

        const events = (res.items ?? []).map(simplifyEvent);
        return {
          success: true,
          data: {
            count: events.length,
            range: {
              from: minDate.toISOString(),
              to: maxDate.toISOString(),
            },
            events,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Error al consultar Google Calendar: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const updateEventTool: ToolDefinition<UpdateEventArgs> = {
    name: 'calendar_update_event',
    description:
      'Updates/reschedules an existing appointment in Google Calendar by its eventId.',
    parameters: {
      type: 'object',
      properties: {
        eventId: {
          type: 'string',
          description: 'Google Calendar event ID (obtainable from calendar_list_events).',
        },
        summary: {
          type: 'string',
          description: 'Updated title for the event.',
        },
        startIso: {
          type: 'string',
          description: 'Updated ISO-8601 start datetime.',
        },
        endIso: {
          type: 'string',
          description: 'Updated ISO-8601 end datetime.',
        },
        description: {
          type: 'string',
          description: 'Updated description or notes.',
        },
        location: {
          type: 'string',
          description: 'Updated location.',
        },
      },
      required: ['eventId'],
    },
    execute: async (
      args: UpdateEventArgs,
      context: AgentContext
    ): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        const body: Record<string, unknown> = {};
        if (args.summary) body.summary = args.summary.trim();
        if (args.description !== undefined) body.description = args.description.trim();
        if (args.location !== undefined) body.location = args.location.trim();
        if (args.startIso) {
          body.start = { dateTime: args.startIso, timeZone: context.timezone };
        }
        if (args.endIso) {
          body.end = { dateTime: args.endIso, timeZone: context.timezone };
        }

        const updated = await client.apiRequest({
          method: 'PATCH',
          pathSuffix: `/events/${encodeURIComponent(args.eventId)}`,
          body,
        });

        const event = simplifyEvent(updated);
        return {
          success: true,
          data: {
            message: `Cita "${event.summary}" actualizada en Google Calendar.`,
            event,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Error al actualizar cita en Google Calendar: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const deleteEventTool: ToolDefinition<DeleteEventArgs> = {
    name: 'calendar_delete_event',
    description: 'Cancels/deletes an appointment from Google Calendar by its eventId.',
    parameters: {
      type: 'object',
      properties: {
        eventId: {
          type: 'string',
          description: 'Google Calendar event ID to delete.',
        },
      },
      required: ['eventId'],
    },
    execute: async (args: DeleteEventArgs): Promise<ToolExecutionResult> => {
      const guard = ensureConfigured();
      if (guard) return guard;

      try {
        await client.apiRequest({
          method: 'DELETE',
          pathSuffix: `/events/${encodeURIComponent(args.eventId)}`,
        });

        return {
          success: true,
          data: {
            message: `Cita (${args.eventId}) eliminada de Google Calendar.`,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `Error al eliminar cita de Google Calendar: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  return [createEventTool, listEventsTool, updateEventTool, deleteEventTool];
}
