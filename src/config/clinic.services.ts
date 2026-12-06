export type ClinicServiceCategory =
  | 'Evaluación y Domicilio'
  | 'Columna y Articulaciones'
  | 'Terapia Manual y Técnicas'
  | 'Rehabilitación General'
  | 'Especialidades';

export interface ClinicServiceCategoryMeta {
  id: string;
  emoji: string;
  label: string;
  category: ClinicServiceCategory;
}

export const CLINIC_SERVICE_CATEGORIES: ClinicServiceCategoryMeta[] = [
  {
    id: 'eval',
    emoji: '🩺',
    label: 'Evaluación y Domicilio',
    category: 'Evaluación y Domicilio',
  },
  {
    id: 'columna',
    emoji: '🦴',
    label: 'Columna y Articulaciones',
    category: 'Columna y Articulaciones',
  },
  {
    id: 'manual',
    emoji: '💆',
    label: 'Terapia Manual y Técnicas',
    category: 'Terapia Manual y Técnicas',
  },
  {
    id: 'rehab',
    emoji: '🏃',
    label: 'Rehabilitación General',
    category: 'Rehabilitación General',
  },
  {
    id: 'especial',
    emoji: '🫁',
    label: 'Especialidades',
    category: 'Especialidades',
  },
];

export interface ClinicService {
  id: string;
  emoji: string;
  name: string;
  shortLabel: string;
  category: ClinicServiceCategory;
  durationMinutes: number;
  description: string;
  preparation: string;
}

export const KINESIOLOGY_SERVICES: ClinicService[] = [
  {
    id: 'consulta_general',
    emoji: '🩺',
    name: 'Consulta Kinesiológica General',
    shortLabel: 'Consulta General (60 min)',
    category: 'Evaluación y Domicilio',
    durationMinutes: 60,
    description:
      'Evaluación postural y funcional completa, diagnóstico kinésico y armado de plan de tratamiento personalizado.',
    preparation: 'Traer ropa cómoda y estudios médicos previos si tenés.',
  },
  {
    id: 'kine_domicilio',
    emoji: '🏠',
    name: 'Kinesiología a Domicilio',
    shortLabel: 'Kinesiología a Domicilio (60 min)',
    category: 'Evaluación y Domicilio',
    durationMinutes: 60,
    description:
      'Atención kinésica personalizada en el domicilio del paciente, ideal para movilidad reducida, adultos mayores o post-operatorios.',
    preparation: 'Contar con un espacio cómodo para la sesión y estudios médicos a mano.',
  },
  {
    id: 'masajes_terapeuticos',
    emoji: '💆',
    name: 'Masajes Descontracturantes / Terapéuticos',
    shortLabel: 'Masajes Terapéuticos (45 min)',
    category: 'Terapia Manual y Técnicas',
    durationMinutes: 45,
    description:
      'Terapia manual focalizada para aliviar contracturas cervicales, dorsales, lumbares y tensión muscular.',
    preparation: 'Venir con ropa cómoda.',
  },
  {
    id: 'dolor_rodilla',
    emoji: '🦵',
    name: 'Rehabilitación de Dolor de Rodilla',
    shortLabel: 'Dolor de Rodilla (45 min)',
    category: 'Columna y Articulaciones',
    durationMinutes: 45,
    description:
      'Tratamiento para meniscos, ligamentos (LCA/LCP), tendinitis rotuliana, síndrome patelofemoral y artrosis.',
    preparation: 'Traer short o pantalón cómodo que permita descubrir la rodilla.',
  },
  {
    id: 'hernia_disco',
    emoji: '🦴',
    name: 'Hernia de Disco / Columna (Lumbar y Cervical)',
    shortLabel: 'Hernia de Disco / Columna (50 min)',
    category: 'Columna y Articulaciones',
    durationMinutes: 50,
    description:
      'Manejo de dolor lumbar, ciatalgia y cervicalgia: descompresión, movilidad segura y fortalecimiento de core.',
    preparation: 'Traer resonancia o radiografía si tenés, y ropa deportiva.',
  },
  {
    id: 'kinesiologia_deportiva',
    emoji: '🏃',
    name: 'Kinesiología Deportiva',
    shortLabel: 'Kinesiología Deportiva (45 min)',
    category: 'Rehabilitación General',
    durationMinutes: 45,
    description:
      'Recuperación de desgarros, esguinces, pubalgias, sobrecargas y readaptación progresiva al deporte.',
    preparation: 'Traer ropa deportiva y calzado de entrenamiento.',
  },
  {
    id: 'hombro_manguito',
    emoji: '💪',
    name: 'Rehabilitación de Hombro / Manguito Rotador',
    shortLabel: 'Dolor de Hombro (45 min)',
    category: 'Columna y Articulaciones',
    durationMinutes: 45,
    description:
      'Tratamiento para tendinitis del supraespinoso, bursitis, pinzamiento subacromial y rigidez articular.',
    preparation: 'Traer musculosa o remera holgada.',
  },
  {
    id: 'atm_bruxismo',
    emoji: '😬',
    name: 'Rehabilitación de ATM (Mandíbula y Bruxismo)',
    shortLabel: 'ATM / Mandíbula y Bruxismo (45 min)',
    category: 'Columna y Articulaciones',
    durationMinutes: 45,
    description:
      'Tratamiento de dolor mandibular, chasquidos articulares, bruxismo, cefaleas tensionales y sobrecarga cervical asociada.',
    preparation: 'Traer placa de descanso o estudios odontológicos si utilizás.',
  },
  {
    id: 'rpg_postural',
    emoji: '🧘',
    name: 'RPG / Reeducación Postural Global',
    shortLabel: 'RPG / Postural (60 min)',
    category: 'Rehabilitación General',
    durationMinutes: 60,
    description:
      'Trabajo global de cadenas musculares para escoliosis, rectificación cervical, hipercifosis y ergonomía.',
    preparation: 'Traer ropa cómoda y flexible.',
  },
  {
    id: 'fisioterapia_dolor',
    emoji: '⚡',
    name: 'Fisioterapia y Agentes Físicos',
    shortLabel: 'Fisioterapia / Dolor Agudo (40 min)',
    category: 'Rehabilitación General',
    durationMinutes: 40,
    description:
      'Magnetoterapia, ultrasonido, TENS y terapia térmica para disminuir inflamación y dolor agudo.',
    preparation: 'Traer ropa cómoda en la zona a tratar.',
  },
  {
    id: 'post_quirurgica',
    emoji: '🏥',
    name: 'Rehabilitación Post-Quirúrgica / Traumatológica',
    shortLabel: 'Post-Quirúrgica (50 min)',
    category: 'Rehabilitación General',
    durationMinutes: 50,
    description:
      'Recuperación guiada luego de cirugías traumatológicas, prótesis, fracturas o inmovilizaciones.',
    preparation: 'Traer indicación médica y estudios post-operatorios.',
  },
  {
    id: 'drenaje_linfatico',
    emoji: '🫧',
    name: 'Drenaje Linfático Manual',
    shortLabel: 'Drenaje Linfático (50 min)',
    category: 'Terapia Manual y Técnicas',
    durationMinutes: 50,
    description:
      'Maniobras suaves para reducir edemas, inflamación localizada y favorecer la recuperación post-quirúrgica.',
    preparation: 'Traer ropa holgada y cómoda.',
  },
  {
    id: 'puncion_seca',
    emoji: '🎯',
    name: 'Punción Seca / Puntos Gatillo Miofasciales',
    shortLabel: 'Punción Seca (40 min)',
    category: 'Terapia Manual y Técnicas',
    durationMinutes: 40,
    description:
      'Liberación profunda de puntos gatillo miofasciales para desactivar dolor muscular persistente y contracturas rebeldes.',
    preparation: 'Venir con ropa cómoda y avisar si tomás anticoagulantes.',
  },
  {
    id: 'kinesiotaping',
    emoji: '🩹',
    name: 'Vendaje Neuromuscular (Kinesiotaping)',
    shortLabel: 'Kinesiotaping / Vendaje (30 min)',
    category: 'Terapia Manual y Técnicas',
    durationMinutes: 30,
    description:
      'Aplicación de vendaje neuromuscular para estabilización articular, descarga muscular, soporte deportivo y drenaje.',
    preparation: 'Venir con la piel limpia, seca y sin cremas en la zona a vendar.',
  },
  {
    id: 'kine_respiratoria',
    emoji: '🫁',
    name: 'Kinesiología Respiratoria',
    shortLabel: 'Kinesiología Respiratoria (45 min)',
    category: 'Especialidades',
    durationMinutes: 45,
    description:
      'Técnicas de higiene bronquial, expansión pulmonar y rehabilitación respiratoria para EPOC, asma y recuperación post-infecciones.',
    preparation: 'Traer indicación médica y broncodilatadores si utilizás.',
  },
  {
    id: 'suelo_pelvico',
    emoji: '🌸',
    name: 'Rehabilitación de Suelo Pélvico',
    shortLabel: 'Suelo Pélvico (50 min)',
    category: 'Especialidades',
    durationMinutes: 50,
    description:
      'Evaluación y fortalecimiento del piso pélvico para recuperación post-parto, incontinencia urinaria y dolor pélvico.',
    preparation: 'Traer ropa cómoda y estudios médicos previos si tenés.',
  },
];

export function findClinicServiceById(id: string): ClinicService | undefined {
  return KINESIOLOGY_SERVICES.find((s) => s.id === id);
}

export function findClinicCategoryById(
  id: string
): ClinicServiceCategoryMeta | undefined {
  return CLINIC_SERVICE_CATEGORIES.find((c) => c.id === id);
}

export function getClinicServicesByCategory(
  category: ClinicServiceCategory
): ClinicService[] {
  return KINESIOLOGY_SERVICES.filter((s) => s.category === category);
}

export function getCategoryMetaForService(
  service: ClinicService
): ClinicServiceCategoryMeta | undefined {
  return CLINIC_SERVICE_CATEGORIES.find((c) => c.category === service.category);
}

export function formatClinicServicesList(): string {
  const sections = CLINIC_SERVICE_CATEGORIES.map((cat) => {
    const items = getClinicServicesByCategory(cat.category).map(
      (s) => `• ${s.emoji} *${s.name}* — ${s.durationMinutes} min`
    );
    return [`${cat.emoji} *${cat.label}*`, ...items].join('\n');
  });

  return [
    `🏥 *Servicios del Consultorio Kinesiológico* (${KINESIOLOGY_SERVICES.length} tratamientos)`,
    '',
    sections.join('\n\n'),
  ].join('\n');
}

export interface ClinicInfoConfig {
  name: string;
  address: string;
  mapsUrl?: string;
  insurances: string;
  pricingInfo: string;
  hoursText: string;
  contactPhone?: string;
}

export function formatClinicLocationMessage(info: ClinicInfoConfig): string {
  return [
    `📍 *Ubicación — ${info.name}*`,
    '',
    `• *Dirección:* ${info.address}`,
    info.contactPhone ? `• *Teléfono / WhatsApp:* ${info.contactPhone}` : null,
    info.mapsUrl ? `• *Google Maps:* ${info.mapsUrl}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

export function formatClinicInsurancePricingMessage(
  info: ClinicInfoConfig
): string {
  return [
    `💳 *Obras Sociales y Aranceles — ${info.name}*`,
    '',
    `• *Obras sociales / cobertura:* ${info.insurances}`,
    `• *Aranceles y medios de pago:* ${info.pricingInfo}`,
  ].join('\n');
}

export function formatClinicHoursMessage(info: ClinicInfoConfig): string {
  return [
    `🕒 *Horarios de Atención — ${info.name}*`,
    '',
    `• ${info.hoursText}`,
    '',
    '_Podés ver horarios libres reales y reservar tu turno desde /servicios._',
  ].join('\n');
}

export function formatClinicFullInfoMessage(info: ClinicInfoConfig): string {
  return [
    `ℹ️ *${info.name}*`,
    '',
    `📍 *Dirección:* ${info.address}`,
    info.mapsUrl ? `🗺️ *Mapa:* ${info.mapsUrl}` : null,
    `🕒 *Horarios:* ${info.hoursText}`,
    `💳 *Obras sociales:* ${info.insurances}`,
    `💵 *Pagos / Aranceles:* ${info.pricingInfo}`,
    info.contactPhone ? `📞 *Contacto:* ${info.contactPhone}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}
