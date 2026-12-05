import type { PatientReminderService } from '../core/patient-reminder.service.js';
import type {
  OutgoingMessage,
  ToolDefinition,
  ToolExecutionResult,
} from '../core/types.js';
import type { ThothDatabase } from '../storage/database.js';

interface RegisterPatientArgs {
  name: string;
  telegramChatId: string;
  phone?: string;
}

interface ListPatientsArgs {
  query?: string;
  includeInactive?: boolean;
}

interface DeletePatientArgs {
  telegramChatId: string;
}

interface SendPatientReminderNowArgs {
  patientQuery: string;
  message: string;
}

export function createPatientTools(params: {
  db: ThothDatabase;
  sendTelegramMessage: (message: OutgoingMessage) => Promise<void>;
  patientReminderService?: PatientReminderService;
}): ToolDefinition<any>[] {
  const { db, sendTelegramMessage, patientReminderService } = params;

  const registerPatientTool: ToolDefinition<RegisterPatientArgs> = {
    name: 'patient_register',
    description:
      'Registers or updates a patient in the directory with their full name and Telegram Chat ID so Thoth can automatically send them Telegram reminders 12 hours before their Google Calendar appointments.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Full name of the patient (e.g. "María González").',
        },
        telegramChatId: {
          type: 'string',
          description: 'Numeric Telegram user/chat ID of the patient.',
        },
        phone: {
          type: 'string',
          description: 'Optional phone number for reference.',
        },
      },
      required: ['name', 'telegramChatId'],
    },
    execute: (args: RegisterPatientArgs): ToolExecutionResult => {
      if (!args.name?.trim() || !args.telegramChatId?.trim()) {
        return {
          success: false,
          error: 'Se requiere nombre y telegramChatId del paciente.',
        };
      }

      const patient = db.upsertPatient({
        name: args.name,
        telegramChatId: args.telegramChatId,
        phone: args.phone,
        active: true,
      });

      return {
        success: true,
        data: {
          message: `Paciente "${patient.name}" registrado para recordatorios automáticos por Telegram.`,
          patient,
        },
      };
    },
  };

  const listPatientsTool: ToolDefinition<ListPatientsArgs> = {
    name: 'patient_list',
    description:
      'Lists or searches registered patients who can receive automated Telegram appointment reminders.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional name, username, phone, or chat ID to search for.',
        },
        includeInactive: {
          type: 'boolean',
          description: 'Set true to include opted-out/inactive patients.',
        },
      },
    },
    execute: (args: ListPatientsArgs): ToolExecutionResult => {
      const patients = db.listPatients({
        onlyActive: !args.includeInactive,
        query: args.query,
      });

      return {
        success: true,
        data: {
          count: patients.length,
          patients,
        },
      };
    },
  };

  const deletePatientTool: ToolDefinition<DeletePatientArgs> = {
    name: 'patient_delete',
    description: 'Removes a patient from automated Telegram reminders by their Telegram Chat ID.',
    parameters: {
      type: 'object',
      properties: {
        telegramChatId: {
          type: 'string',
          description: 'Telegram Chat ID of the patient to remove.',
        },
      },
      required: ['telegramChatId'],
    },
    execute: (args: DeletePatientArgs): ToolExecutionResult => {
      const deleted = db.deletePatient(args.telegramChatId);
      return {
        success: deleted,
        data: deleted
          ? { message: `Paciente (${args.telegramChatId}) eliminado de recordatorios.` }
          : undefined,
        error: deleted
          ? undefined
          : `No se encontró un paciente con Telegram Chat ID "${args.telegramChatId}".`,
      };
    },
  };

  const sendReminderNowTool: ToolDefinition<SendPatientReminderNowArgs> = {
    name: 'patient_send_reminder_now',
    description:
      'Sends an immediate Telegram reminder message directly to a registered patient (looked up by name or numeric Telegram Chat ID).',
    parameters: {
      type: 'object',
      properties: {
        patientQuery: {
          type: 'string',
          description: 'Patient full name (e.g. "María González") or numeric Telegram Chat ID.',
        },
        message: {
          type: 'string',
          description: 'Exact reminder message text to send to the patient on Telegram.',
        },
      },
      required: ['patientQuery', 'message'],
    },
    execute: async (
      args: SendPatientReminderNowArgs
    ): Promise<ToolExecutionResult> => {
      const query = args.patientQuery.trim();
      let targetChatId: string | null = null;
      let targetName = query;

      if (/^-?\d+$/.test(query)) {
        targetChatId = query;
        const found = db.getPatientByChatId(query);
        if (found) targetName = found.name;
      } else {
        const matches = db.listPatients({ onlyActive: true, query });
        if (matches.length === 0) {
          return {
            success: false,
            error: `No encontré ningún paciente registrado con "${query}". Pedile que abra el bot en Telegram y toque /start.`,
          };
        }
        if (matches.length > 1) {
          return {
            success: false,
            error: `Encontré varios pacientes que coinciden con "${query}": ${matches
              .map((m) => `${m.name} (${m.telegramChatId})`)
              .join(', ')}. Indicá el nombre completo o ID.`,
          };
        }
        targetChatId = matches[0]!.telegramChatId;
        targetName = matches[0]!.name;
      }

      try {
        await sendTelegramMessage({
          channel: 'telegram',
          chatId: targetChatId,
          text: args.message.trim(),
          parseMode: 'Markdown',
        });

        return {
          success: true,
          data: {
            message: `Recordatorio enviado por Telegram a ${targetName} (${targetChatId}).`,
            patientName: targetName,
            telegramChatId: targetChatId,
          },
        };
      } catch (err) {
        return {
          success: false,
          error: `No se pudo enviar el mensaje por Telegram a ${targetName} (${targetChatId}). Asegurate de que el paciente haya iniciado el bot con /start. Detalle: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  };

  const checkUpcomingRemindersTool: ToolDefinition<Record<string, never>> = {
    name: 'patient_check_upcoming_reminders',
    description:
      'Immediately runs the 12-hour Google Calendar scan and sends pending Telegram appointment reminders to matched registered patients.',
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: async (): Promise<ToolExecutionResult> => {
      if (!patientReminderService) {
        return {
          success: false,
          error:
            'El servicio automático de recordatorios a pacientes no está activo (verificá que Google Calendar y Telegram estén habilitados).',
        };
      }

      const result = await patientReminderService.checkAndSendReminders();
      return {
        success: true,
        data: result,
      };
    },
  };

  return [
    registerPatientTool,
    listPatientsTool,
    deletePatientTool,
    sendReminderNowTool,
    checkUpcomingRemindersTool,
  ];
}
