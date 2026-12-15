import type { Exercise, ExerciseText } from './catalog';

/**
 * Turning free-exercise-db (github.com/yuhonas/free-exercise-db, public domain) into the app's exercise
 * library, for scripts/import-exercises.ts (README 3.7). Only bodyweight exercises with two photos and an
 * animation (made by scripts/animations/make.py) are kept; the text comes from scripts/describe-exercises.ts.
 */

/** The dataset's `equipment` values kept in the library. */
export const KEPT_EQUIPMENT = ['body only'];

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

export interface DatasetExercise {
  id: string;
  name: string;
  category: string;
  /** Primary muscles, then secondary ones. */
  muscles: string[];
  instructions: string[];
}

/** One dataset record, or undefined if it's not one to keep. */
export function fromDataset(raw: Record<string, unknown>, equipment = KEPT_EQUIPMENT): DatasetExercise | undefined {
  const id = str(raw.id);
  const name = str(raw.name);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !name) return undefined;
  if (!equipment.includes(str(raw.equipment))) return undefined;
  if (strings(raw.images).length < 2) return undefined;
  return {
    id,
    name: name.slice(0, 80),
    category: str(raw.category),
    muscles: [...new Set([...strings(raw.primaryMuscles), ...strings(raw.secondaryMuscles)])].slice(0, 8),
    instructions: strings(raw.instructions),
  };
}

/** Text to show when gpt-5.5 hasn't written any for an exercise: the dataset's own name and steps. */
function fallbackText(e: DatasetExercise): ExerciseText {
  return {
    title: e.name,
    summary: '',
    steps: e.instructions.slice(0, 6).map((detail, i) => ({ name: `Step ${i + 1}`, detail: detail.slice(0, 240) })),
    tip: '',
  };
}

/**
 * The library: kept exercises that have an animation (`<id>.webp` in `files`), one per name, sorted by
 * title, with clip URLs under `mediaBase`. `missing` lists kept exercises with no animation yet; `untexted`
 * those using the dataset's own steps because no text was written for them.
 */
export function buildLibrary(
  records: unknown[],
  files: Set<string>,
  texts: Map<string, ExerciseText>,
  mediaBase: string,
): { library: Exercise[]; missing: string[]; untexted: string[] } {
  const base = mediaBase.replace(/\/+$/, '');
  const seen = new Set<string>();
  const library: Exercise[] = [];
  const missing: string[] = [];
  const untexted: string[] = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const e = fromDataset(r as Record<string, unknown>);
    if (!e || seen.has(e.name.toLowerCase())) continue;
    seen.add(e.name.toLowerCase());
    if (!files.has(`${e.id}.webp`)) {
      missing.push(e.id);
      continue;
    }
    const text = texts.get(e.id);
    if (!text) untexted.push(e.id);
    const { title, summary, steps, tip } = text ?? fallbackText(e);
    library.push({
      id: e.id,
      name: e.name,
      title: title || e.name,
      category: e.category,
      muscles: e.muscles,
      summary,
      steps,
      tip,
      media: `${base}/${e.id}.webp`,
      ...(files.has(`${e.id}.fade.webp`) ? { fade: `${base}/${e.id}.fade.webp` } : {}),
    });
  }
  library.sort((a, b) => a.title.localeCompare(b.title));
  return { library, missing, untexted };
}
