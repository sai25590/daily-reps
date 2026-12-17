/**
 * A challenge result a member texts in, e.g. "score 142", "score plank 1:35" or "score circuit 6:40".
 * It's kept on that day's check-in, shown on the track-record page, and given to the planner so a repeated
 * challenge can name the score to beat.
 */
export interface Score {
  value: number;
  /** reps (also the default for a bare number), seconds (from "95s", "2 min" or "1:35"), or points. */
  unit: 'reps' | 'seconds' | 'points';
  /** What was measured, if they said: "plank", "push-ups", "circuit". Lower case. */
  what?: string;
}

const HOLDS = /plank|hold|hang|wall ?sit|bridge|balance|stand|l-?sit|hollow/;

/**
 * Whether a bigger number is better. Reps and points: yes. Time: yes for a hold (plank, wall sit, hang),
 * no for anything else, which is a race against the clock ("as fast as possible").
 */
export function higherIsBetter(s: Pick<Score, 'unit' | 'what'>): boolean {
  return s.unit !== 'seconds' || HOLDS.test(s.what ?? '');
}

/** "score 142", "my score: plank 1:35", "result 40 push-ups", "pr 2 min wall sit". Undefined if it isn't one. */
export function parseScore(text: string): Score | undefined {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '').trim();
  const m = /^(?:my\s+)?(?:score|result|pr)\s*:?\s+(.+)$/.exec(t);
  if (!m) return undefined;
  const rest = m[1]!.trim();
  const NUM = String.raw`(\d{1,3}:\d{2}|\d+(?:\.\d+)?)`;
  const UNIT = String.raw`(reps?|s|secs?|seconds?|m|mins?|minutes?|points?|pts?)`;
  const WHAT = String.raw`([a-z][a-z' -]{0,30}?)`;
  // The number first ("142 reps", "40 push-ups", "2 min wall sit"), or a name first ("plank 1:35").
  const first = new RegExp(`^${NUM}\\s*${UNIT}?(?:\\s+(?:of\\s+)?${WHAT})?$`).exec(rest);
  const named = first ? undefined : new RegExp(`^${WHAT}\\s*:?\\s+${NUM}\\s*${UNIT}?$`).exec(rest);
  if (!first && !named) return undefined;
  const [num, unit, what] = first ? [first[1]!, first[2], first[3]] : [named![2]!, named![3], named![1]];
  let value: number;
  let kind: Score['unit'];
  if (num.includes(':')) {
    const [mm, ss] = num.split(':').map(Number) as [number, number];
    if (ss >= 60) return undefined;
    value = mm * 60 + ss;
    kind = 'seconds';
  } else {
    value = Number(num);
    if (unit && /^(m|mins?|minutes?)$/.test(unit)) {
      value = Math.round(value * 60);
      kind = 'seconds';
    } else if (unit && /^(s|secs?|seconds?)$/.test(unit)) kind = 'seconds';
    else if (unit && /^(points?|pts?)$/.test(unit)) kind = 'points';
    else kind = 'reps';
  }
  if (!Number.isFinite(value) || value <= 0 || value > 100_000) return undefined;
  const label = what?.trim().replace(/\s+/g, ' ');
  return { value, unit: kind, ...(label ? { what: label } : {}) };
}

/** "142 reps", "1:35", "45 s", "12 points", with what it was: "plank 1:35". */
export function formatScore(s: Score): string {
  const n =
    s.unit === 'seconds'
      ? s.value >= 60
        ? `${Math.floor(s.value / 60)}:${String(Math.round(s.value % 60)).padStart(2, '0')}`
        : `${s.value} s`
      : `${s.value} ${s.unit === 'reps' ? (s.value === 1 ? 'rep' : 'reps') : s.value === 1 ? 'point' : 'points'}`;
  return s.what ? `${s.what} ${n}` : n;
}

/** Scores compare only with the same kind of thing: the same unit and the same name (or both unnamed). */
export const sameKind = (a: Score, b: Score) => a.unit === b.unit && (a.what ?? '') === (b.what ?? '');

/** The best of `scores` of the same kind as `s`, or undefined if there's none. */
export function bestOf(scores: Score[], s: Score): Score | undefined {
  const up = higherIsBetter(s);
  return scores.filter((x) => sameKind(x, s)).reduce<Score | undefined>((b, x) => (!b || (up ? x.value > b.value : x.value < b.value) ? x : b), undefined);
}

/** Whether `s` beats `best` (a strictly better number of the same kind). */
export const beats = (s: Score, best: Score) => (higherIsBetter(s) ? s.value > best.value : s.value < best.value);
