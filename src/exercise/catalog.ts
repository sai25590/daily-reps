import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * The exercise library: bodyweight exercises the planner may pick from, each with two looping clips (an
 * AI-made animation and a crossfade of the real photos) and how-to text. Built once from free-exercise-db
 * (public domain) by scripts/animations/make.py, scripts/describe-exercises.ts and
 * scripts/import-exercises.ts (README 3.7) into data/exercises.json; the clips live in blob storage. Empty
 * until imported: plans then use free-form exercise names and the workout page shows no clips.
 */
export interface Exercise {
  id: string;
  /** The dataset's own name, which hand-typed exercise names are matched against too. */
  name: string;
  /** Clean display name, e.g. "Bodyweight Squat". */
  title: string;
  /** strength, stretching, plyometrics or cardio. */
  category: string;
  /** Main muscles first, e.g. ["quadriceps", "glutes"]. */
  muscles: string[];
  /** One sentence: what it is and what it works. */
  summary: string;
  /** How to do it: a short name per step ("Lower") and what to do. */
  steps: Array<{ name: string; detail: string }>;
  /** The most useful form cue. */
  tip: string;
  /** https URL of the AI-made animation (animated WebP). */
  media: string;
  /** https URL of the crossfade of the two real photos (animated WebP, no AI). */
  fade?: string;
}

/** The how-to text gpt-5.5 writes for an exercise (scripts/describe-exercises.ts). No length limits: clipText applies them. */
export const exerciseText = z.object({
  title: z.string(),
  summary: z.string(),
  steps: z.array(z.object({ name: z.string(), detail: z.string() })),
  tip: z.string(),
});
export type ExerciseText = z.infer<typeof exerciseText>;

const cut = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** Fit generated text into the library's limits instead of rejecting it for one long line. */
export function clipText(t: ExerciseText): ExerciseText {
  return {
    title: cut(t.title, 60),
    summary: cut(t.summary, 200),
    steps: t.steps.slice(0, 6).map((s) => ({ name: cut(s.name, 30), detail: cut(s.detail, 240) })).filter((s) => s.detail),
    tip: cut(t.tip, 200),
  };
}

const https = z.string().url().startsWith('https://');
const entry = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(60),
  category: z.string().trim().default(''),
  muscles: z.array(z.string().trim()).max(8).default([]),
  summary: z.string().trim().max(200).default(''),
  steps: z.array(z.object({ name: z.string().trim().max(30), detail: z.string().trim().min(1).max(240) })).max(6).default([]),
  tip: z.string().trim().max(200).default(''),
  media: https,
  fade: https.optional(),
});

// data/ sits at the project root, next to src/ and dist/ (the Dockerfile copies it).
export const CATALOG_FILE = join(__dirname, '..', '..', 'data', 'exercises.json');

const key = (name: string) => name.trim().toLowerCase();

export class Catalog {
  private readonly ids: Map<string, Exercise>;
  private readonly names: Map<string, Exercise>;

  constructor(readonly entries: readonly Exercise[]) {
    this.ids = new Map(entries.map((e) => [e.id, e]));
    this.names = new Map(entries.flatMap((e) => [[key(e.name), e] as const, [key(e.title), e] as const]));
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
   * The id to store for an exercise in a plan: the given id if it's in the catalog, else the id of a catalog
   * exercise with exactly this name or title (case ignored), else none (the exercise shows without clips).
   */
  resolve(id: string | undefined, name: string): string | undefined {
    return this.byId(id)?.id ?? this.names.get(key(name))?.id;
  }

  /** Origins the clips are served from, for the workout page's Content-Security-Policy. */
  mediaOrigins(): string[] {
    return [...new Set(this.entries.flatMap((e) => [e.media, ...(e.fade ? [e.fade] : [])]).map((u) => new URL(u).origin))];
  }
}
