export interface ClinicService {
  id: string;
  emoji: string;
  name: string;
  shortLabel: string;
  category: 'Evaluación' | 'Columna y Articulaciones' | 'Terapia Manual' | 'Rehabilitación';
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
    category: 'Evaluación',
    durationMinutes: 60,
    description:
      'Evaluación postural y funcional completa, diagnóstico kinésico y armado de plan de tratamiento personalizado.',
    preparation: 'Traer ropa cómoda y estudios médicos previos si tenés.',
  },
  {
    id: 'masajes_terapeuticos',
    emoji: '💆',
    name: 'Masajes Descontracturantes / Terapéuticos',
    shortLabel: 'Masajes Terapéuticos (45 min)',
    category: 'Terapia Manual',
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
    category: 'Rehabilitación',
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
    id: 'rpg_postural',
    emoji: '🧘',
    name: 'RPG / Reeducación Postural Global',
    shortLabel: 'RPG / Postural (60 min)',
    category: 'Rehabilitación',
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
    category: 'Rehabilitación',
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
    category: 'Rehabilitación',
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
    category: 'Terapia Manual',
    durationMinutes: 50,
    description:
      'Maniobras suaves para reducir edemas, inflamación localizada y favorecer la recuperación post-quirúrgica.',
    preparation: 'Traer ropa holgada y cómoda.',
  },
];

export function findClinicServiceById(id: string): ClinicService | undefined {
  return KINESIOLOGY_SERVICES.find((s) => s.id === id);
}

export function formatClinicServicesList(): string {
  const lines = KINESIOLOGY_SERVICES.map(
    (s) => `• ${s.emoji} *${s.name}* — ${s.durationMinutes} min`
  );
  return ['🏥 *Servicios del Consultorio Kinesiológico*', '', ...lines].join('\n');
}
