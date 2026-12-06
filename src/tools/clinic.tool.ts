import { KINESIOLOGY_SERVICES } from '../config/clinic.services.js';
import type { ToolDefinition, ToolExecutionResult } from '../core/types.js';

export function createClinicTools(): ToolDefinition<any>[] {
  const listClinicServicesTool: ToolDefinition<{ category?: string }> = {
    name: 'clinic_list_services',
    description:
      'Returns the kinesiology clinic catalog of 16 appointment types (general consultation, home care, massages, knee pain, herniated disc, sports rehab, shoulder, TMJ/bruxism, RPG, physiotherapy, post-op, lymphatic drainage, dry needling, kinesiotaping, respiratory physio, pelvic floor) with standard durations in minutes.',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description:
            'Optional category or keyword filter (e.g. "Evaluación y Domicilio", "Columna y Articulaciones", "Terapia Manual y Técnicas", "Rehabilitación General", "Especialidades", or a treatment keyword like "respiratoria" or "ATM").',
        },
      },
    },
    execute: (args: { category?: string }): ToolExecutionResult => {
      const filter = args.category?.trim().toLowerCase();
      const services = filter
        ? KINESIOLOGY_SERVICES.filter(
            (s) =>
              s.category.toLowerCase().includes(filter) ||
              s.name.toLowerCase().includes(filter) ||
              s.description.toLowerCase().includes(filter)
          )
        : KINESIOLOGY_SERVICES;

      return {
        success: true,
        data: {
          count: services.length,
          services,
        },
      };
    },
  };

  return [listClinicServicesTool];
}
