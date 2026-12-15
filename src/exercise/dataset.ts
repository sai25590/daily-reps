import type { Exercise } from './catalog';

/**
 * Turning free-exercise-db (github.com/yuhonas/free-exercise-db, public domain) into the app's exercise
 * library, for scripts/import-exercises.ts (README 3.7). Only bodyweight exercises that have an animation
 * (made by scripts/animations/make.py from the dataset's two photos) are kept.
 */

/** The dataset's `equipment` values kept in the library. */
export const KEPT_EQUIPMENT = ['body only'];

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

/** One dataset record as a library entry (without its media URL), or undefined if it's not one to keep. */
export function fromDataset(raw: Record<string, unknown>, equipment = KEPT_EQUIPMENT): Omit<Exercise, 'media'> | undefined {
  const id = str(raw.id);
  const name = str(raw.name);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !name) return undefined;
  if (!equipment.includes(str(raw.equipment))) return undefined;
  if (strings(raw.images).length < 2) return undefined;
  return {
    id,
    name: name.slice(0, 80),
    category: str(raw.category),
    target: strings(raw.primaryMuscles)[0] ?? '',
    instructions: strings(raw.instructions).slice(0, 6).map((s) => s.slice(0, 300)),
  };
}

/**
 * The library: kept exercises that have an animation (`<id>.webp` in `animations`), one per name, sorted by
 * name, with media URLs under `mediaBase`. `missing` lists kept exercises with no animation yet.
 */
export function buildLibrary(records: unknown[], animations: Set<string>, mediaBase: string): { library: Exercise[]; missing: string[] } {
  const base = mediaBase.replace(/\/+$/, '');
  const seen = new Set<string>();
  const library: Exercise[] = [];
  const missing: string[] = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const e = fromDataset(r as Record<string, unknown>);
    if (!e || seen.has(e.name.toLowerCase())) continue;
    seen.add(e.name.toLowerCase());
    if (!animations.has(`${e.id}.webp`)) {
      missing.push(e.id);
      continue;
    }
    library.push({ ...e, media: `${base}/${e.id}.webp` });
  }
  library.sort((a, b) => a.name.localeCompare(b.name));
  return { library, missing };
}
