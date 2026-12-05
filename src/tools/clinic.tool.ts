import { KINESIOLOGY_SERVICES } from '../config/clinic.services.js';
import type { ToolDefinition, ToolExecutionResult } from '../core/types.js';

export function createClinicTools(): ToolDefinition<any>[] {
  const listClinicServicesTool: ToolDefinition<{ category?: string }> = {
    name: 'clinic_list_services',
    description:
      'Returns the kinesiology clinic catalog of appointment types (general consultation, massages, knee pain, herniated disc, sports rehab, shoulder, RPG, physiotherapy, post-op, lymphatic drainage) with their standard durations in minutes.',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description:
            'Optional category filter (e.g. "Evaluación", "Columna y Articulaciones", "Terapia Manual", "Rehabilitación").',
        },
      },
    },
    execute: (args: { category?: string }): ToolExecutionResult => {
      const filter = args.category?.trim().toLowerCase();
      const services = filter
        ? KINESIOLOGY_SERVICES.filter((s) =>
            s.category.toLowerCase().includes(filter)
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
