import type {
  ClinicalRecord,
  ClinicalSessionRecord,
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';
import type { ThothDatabase } from '../storage/database.js';

interface UpsertClinicalRecordArgs {
  patientName: string;
  diagnosis?: string;
  affectedArea?: string;
  insurance?: string;
  sessionsCompleted?: number;
  sessionsTotal?: number;
  generalNotes?: string;
}

interface LogClinicalSessionArgs {
  patientName: string;
  evolutionNotes: string;
  treatment?: string;
  painLevel?: number;
  incrementSessionCount?: boolean;
  sessionsTotal?: number;
  diagnosis?: string;
  affectedArea?: string;
  insurance?: string;
}

interface GetClinicalRecordArgs {
  patientName?: string;
  sessionsLimit?: number;
}

function buildOrderAlert(record: ClinicalRecord): string | null {
  if (!record.sessionsTotal) return null;
  const remaining = record.sessionsTotal - record.sessionsCompleted;
  if (remaining === 1) {
    return `⚠️ Atención: queda solo 1 sesión en la orden médica (${record.sessionsCompleted}/${record.sessionsTotal}) — recordar pedir renovación.`;
  }
  if (remaining <= 0) {
    return `🔔 Orden médica completada (${record.sessionsCompleted}/${record.sessionsTotal}) — solicitar nueva orden médica para continuar.`;
  }
  return null;
}

export function formatClinicalRecordSummary(
  record: ClinicalRecord,
  sessions: ClinicalSessionRecord[]
): string {
  const sessionCounter = record.sessionsTotal
    ? `${record.sessionsCompleted}/${record.sessionsTotal}`
    : `${record.sessionsCompleted}`;

  const orderAlert = buildOrderAlert(record);

  const lines: Array<string | null> = [
    `📋 *Ficha Clínica — ${record.patientName}*`,
    record.diagnosis ? `• *Diagnóstico:* ${record.diagnosis}` : null,
    record.affectedArea ? `• *Zona:* ${record.affectedArea}` : null,
    record.insurance ? `• *Obra social:* ${record.insurance}` : null,
    `• *Sesiones:* ${sessionCounter}`,
    record.generalNotes ? `• *Notas:* ${record.generalNotes}` : null,
    orderAlert ? `\n${orderAlert}` : null,
  ];

  if (sessions.length > 0) {
    lines.push('', '*Últimas evoluciones:*');
    for (const s of sessions) {
      const numLabel = s.sessionNumber ? `Sesión #${s.sessionNumber}` : 'Sesión';
      const dateShort = s.sessionDate.slice(0, 10);
      const painTag = s.painLevel !== null ? ` | EVA ${s.painLevel}/10` : '';
      const txTag = s.treatment ? ` (${s.treatment})` : '';
      lines.push(
        `• *${numLabel}* [${dateShort}${painTag}]${txTag}: ${s.evolutionNotes}`
      );
    }
  } else {
    lines.push('', '_Sin evoluciones registradas todavía._');
  }

  return lines.filter((l): l is string => l !== null).join('\n');
}

export function createClinicalRecordTools(
  db: ThothDatabase
): ToolDefinition<any>[] {
  const upsertRecordTool: ToolDefinition<UpsertClinicalRecordArgs> = {
    name: 'clinical_upsert_record',
    description:
      'Creates or updates a patient clinical profile in SQLite (diagnosis, affected area, health insurance / particular, authorized total sessions, completed sessions count, and general clinical notes).',
    parameters: {
      type: 'object',
      properties: {
        patientName: {
          type: 'string',
          description: 'Full name of the patient (e.g. "Juan Pérez").',
        },
        diagnosis: {
          type: 'string',
          description: 'Clinical diagnosis (e.g. "Hernia discal L4-L5", "Tendinitis rotuliana").',
        },
        affectedArea: {
          type: 'string',
          description: 'Anatomical area treated (e.g. "Rodilla derecha", "Columna lumbar").',
        },
        insurance: {
          type: 'string',
          description: 'Health insurance plan or "Particular" (e.g. "OSDE 310", "IOSCOR", "Particular").',
        },
        sessionsCompleted: {
          type: 'integer',
          description: 'Completed session count (use when initializing or resetting a new medical order to 0).',
        },
        sessionsTotal: {
          type: 'integer',
          description: 'Total authorized sessions in the medical order (e.g. 10).',
        },
        generalNotes: {
          type: 'string',
          description: 'Relevant medical history, red flags, or general precautions.',
        },
      },
      required: ['patientName'],
    },
    execute: (args: UpsertClinicalRecordArgs): ToolExecutionResult => {
      if (!args.patientName?.trim()) {
        return { success: false, error: 'Se requiere patientName.' };
      }

      const record = db.upsertClinicalRecord({
        patientName: args.patientName,
        diagnosis: args.diagnosis,
        affectedArea: args.affectedArea,
        insurance: args.insurance,
        sessionsCompleted: args.sessionsCompleted,
        sessionsTotal: args.sessionsTotal,
        generalNotes: args.generalNotes,
      });

      const orderAlert = buildOrderAlert(record);
      return {
        success: true,
        data: {
          record,
          ...(orderAlert ? { orderAlert } : {}),
        },
      };
    },
  };

  const logSessionTool: ToolDefinition<LogClinicalSessionArgs> = {
    name: 'clinical_log_session',
    description:
      'Logs a kinesiology session evolution note for a patient, automatically increments sessionsCompleted, tracks optional EVA pain level (0-10) and treatment performed, and alerts if the medical order is almost finished (e.g. 9/10 or 10/10).',
    parameters: {
      type: 'object',
      properties: {
        patientName: {
          type: 'string',
          description: 'Patient name (matches existing clinical record automatically).',
        },
        evolutionNotes: {
          type: 'string',
          description: 'Brief clinical evolution note from the session (e.g. "Bajó dolor lumbar, buena tolerancia a movilidad y core").',
        },
        treatment: {
          type: 'string',
          description: 'Optional treatment/exercises applied (e.g. "Masoterapia + magnetoterapia + fortalecimiento").',
        },
        painLevel: {
          type: 'integer',
          description: 'Optional pain level on EVA scale from 0 (no pain) to 10 (max pain).',
        },
        incrementSessionCount: {
          type: 'boolean',
          description: 'Defaults to true (increments sessionsCompleted by 1). Set false only for add-on notes.',
        },
        sessionsTotal: {
          type: 'integer',
          description: 'Optional total authorized sessions if mentioned (e.g. 10).',
        },
        diagnosis: {
          type: 'string',
          description: 'Optional diagnosis to set/update on the profile.',
        },
        affectedArea: {
          type: 'string',
          description: 'Optional affected area to set/update on the profile.',
        },
        insurance: {
          type: 'string',
          description: 'Optional health insurance / particular.',
        },
      },
      required: ['patientName', 'evolutionNotes'],
    },
    execute: (args: LogClinicalSessionArgs): ToolExecutionResult => {
      if (!args.patientName?.trim() || !args.evolutionNotes?.trim()) {
        return {
          success: false,
          error: 'Se requiere patientName y evolutionNotes.',
        };
      }

      const { record, session } = db.logClinicalSession({
        patientName: args.patientName,
        evolutionNotes: args.evolutionNotes,
        treatment: args.treatment,
        painLevel: args.painLevel,
        incrementSessionCount: args.incrementSessionCount,
        sessionsTotal: args.sessionsTotal,
        diagnosis: args.diagnosis,
        affectedArea: args.affectedArea,
        insurance: args.insurance,
      });

      const orderAlert = buildOrderAlert(record);
      return {
        success: true,
        data: {
          record,
          session,
          ...(orderAlert ? { orderAlert } : {}),
        },
      };
    },
  };

  const getRecordTool: ToolDefinition<GetClinicalRecordArgs> = {
    name: 'clinical_get_record',
    description:
      'Retrieves a patient clinical record and latest session evolution notes (or lists all patients with clinical records if patientName is omitted).',
    parameters: {
      type: 'object',
      properties: {
        patientName: {
          type: 'string',
          description: 'Optional patient name or diagnosis keyword to search. Omit to list all clinical records.',
        },
        sessionsLimit: {
          type: 'integer',
          description: 'Number of most recent session notes to include (default: 5).',
        },
      },
    },
    execute: (args: GetClinicalRecordArgs): ToolExecutionResult => {
      const records = db.findClinicalRecords(args.patientName, 20);

      if (records.length === 0) {
        return {
          success: true,
          data: {
            count: 0,
            records: [],
            message: args.patientName
              ? `No se encontró ficha clínica para "${args.patientName}".`
              : 'Todavía no hay fichas clínicas cargadas.',
          },
        };
      }

      if (records.length === 1 && args.patientName) {
        const record = records[0]!;
        const sessions = db.getClinicalSessions(
          record.id,
          Math.min(Math.max(args.sessionsLimit ?? 5, 1), 25)
        );
        const orderAlert = buildOrderAlert(record);
        return {
          success: true,
          data: {
            record,
            sessions,
            ...(orderAlert ? { orderAlert } : {}),
          },
        };
      }

      return {
        success: true,
        data: {
          count: records.length,
          records: records.map((r) => ({
            ...r,
            orderAlert: buildOrderAlert(r),
          })),
        },
      };
    },
  };

  return [upsertRecordTool, logSessionTool, getRecordTool];
}
