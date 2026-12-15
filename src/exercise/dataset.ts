import type { Exercise } from './catalog';

/**
 * Turning the downloaded ExerciseDB dataset into the app's exercise library (used by
 * scripts/import-exercises.ts). The dataset's field names are read in `fromDataset` only, with the
 * common spellings accepted; check it against the real files after downloading (README 3.7).
 */

/** Equipment kept in the library: what a small group can have at home. Everything else is left out. */
export const HOME_EQUIPMENT = ['body weight', 'dumbbell', 'band', 'resistance band', 'kettlebell', 'stability ball', 'medicine ball'];

export interface DatasetExercise {
  id: string;
  name: string;
  equipment: string;
  target: string;
  bodyPart: string;
  /** The GIF's file name in the dataset's folder, e.g. `0001.gif`. */
  gifFile: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const first = (v: unknown) => (Array.isArray(v) ? str(v[0]) : str(v));

/** One dataset record, or undefined if it lacks an id, a name or a GIF. */
export function fromDataset(raw: Record<string, unknown>): DatasetExercise | undefined {
  const id = str(raw.id ?? raw.exerciseId);
  const name = str(raw.name);
  const gif = str(raw.gifUrl ?? raw.gif ?? raw.gifFile ?? raw.image);
  if (!id || !name || !gif) return undefined;
  return {
    id,
    name,
    equipment: first(raw.equipment ?? raw.equipments).toLowerCase(),
    target: first(raw.target ?? raw.targetMuscles).toLowerCase(),
    bodyPart: first(raw.bodyPart ?? raw.bodyParts).toLowerCase(),
    gifFile: gif.split(/[\\/]/).pop()!.split('?')[0]!,
  };
}

/** Name case as people write it: "dumbbell goblet squat" → "Dumbbell goblet squat". */
const sentenceCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The library: home-equipment exercises only, one per name, sorted by name, GIF URLs under `gifBase`. */
export function buildLibrary(records: unknown[], gifBase: string, equipment = HOME_EQUIPMENT): { library: Exercise[]; files: string[] } {
  const base = gifBase.replace(/\/+$/, '');
  const seen = new Set<string>();
  const kept: DatasetExercise[] = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const e = fromDataset(r as Record<string, unknown>);
    if (!e || !equipment.includes(e.equipment)) continue;
    const key = e.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(e);
  }
  kept.sort((a, b) => a.name.localeCompare(b.name));
  return {
    library: kept.map((e) => ({
      id: e.id,
      name: sentenceCase(e.name).slice(0, 80),
      equipment: e.equipment,
      target: e.target,
      bodyPart: e.bodyPart,
      gif: `${base}/${encodeURIComponent(e.gifFile)}`,
    })),
    files: kept.map((e) => e.gifFile),
  };
}
