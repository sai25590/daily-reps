import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * The exercise library: exercises the planner may pick from, each with a GIF showing how it's done.
 * Imported once from the ExerciseDB dataset by `scripts/import-exercises.ts` (README 3.7) into
 * data/exercises.json; the GIFs live in blob storage. Empty until the dataset is imported: plans then
 * use free-form exercise names and the workout page shows no GIFs.
 */
export interface Exercise {
  id: string;
  name: string;
  equipment: string;
  target: string;
  bodyPart: string;
  /** Full https URL of the GIF. */
  gif: string;
}

const entry = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  equipment: z.string().trim().default(''),
  target: z.string().trim().default(''),
  bodyPart: z.string().trim().default(''),
  gif: z.string().url().startsWith('https://'),
});

// data/ sits at the project root, next to src/ and dist/ (the Dockerfile copies it).
export const CATALOG_FILE = join(__dirname, '..', '..', 'data', 'exercises.json');

const key = (name: string) => name.trim().toLowerCase();

export class Catalog {
  private readonly ids: Map<string, Exercise>;
  private readonly names: Map<string, Exercise>;

  constructor(readonly entries: readonly Exercise[]) {
    this.ids = new Map(entries.map((e) => [e.id, e]));
    this.names = new Map(entries.map((e) => [key(e.name), e]));
  }

  static readonly empty = new Catalog([]);

  /** Read data/exercises.json. A missing file is an empty catalog; a malformed one is an error at startup. */
  static load(file = CATALOG_FILE): Catalog {
    if (!existsSync(file)) return Catalog.empty;
    return new Catalog(z.array(entry).parse(JSON.parse(readFileSync(file, 'utf8'))));
  }

  get size() {
    return this.entries.length;
  }

  byId(id: string | undefined): Exercise | undefined {
    return id ? this.ids.get(id) : undefined;
  }

  /**
   * The id to store for an exercise in a plan: the given id if it's in the catalog, else the id of a
   * catalog exercise with exactly this name (case ignored), else none (the exercise shows without a GIF).
   */
  resolve(id: string | undefined, name: string): string | undefined {
    return this.byId(id)?.id ?? this.names.get(key(name))?.id;
  }

  /** Origins the GIFs are served from, for the workout page's Content-Security-Policy. */
  gifOrigins(): string[] {
    return [...new Set(this.entries.map((e) => new URL(e.gif).origin))];
  }
}
