import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * The exercise library: bodyweight exercises the planner may pick from, each with a looping animation
 * showing how it's done and the steps in words. Built from free-exercise-db (public domain) by
 * scripts/animations/make.py and scripts/import-exercises.ts (README 3.7) into data/exercises.json; the
 * animations live in blob storage. Empty until imported: plans then use free-form exercise names and the
 * workout page shows no animations.
 */
export interface Exercise {
  id: string;
  name: string;
  /** strength, stretching, plyometrics or cardio. */
  category: string;
  /** The main muscle worked, e.g. quadriceps. */
  target: string;
  /** How to do it, a step per item. */
  instructions: string[];
  /** Full https URL of the animated WebP. */
  media: string;
}

const entry = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  category: z.string().trim().default(''),
  target: z.string().trim().default(''),
  instructions: z.array(z.string().trim().max(300)).max(6).default([]),
  media: z.string().url().startsWith('https://'),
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
   * catalog exercise with exactly this name (case ignored), else none (the exercise shows without an animation).
   */
  resolve(id: string | undefined, name: string): string | undefined {
    return this.byId(id)?.id ?? this.names.get(key(name))?.id;
  }

  /** Origins the animations are served from, for the workout page's Content-Security-Policy. */
  mediaOrigins(): string[] {
    return [...new Set(this.entries.map((e) => new URL(e.media).origin))];
  }
}
