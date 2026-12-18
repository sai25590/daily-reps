import type { FastifyInstance } from 'fastify';
import { RECORD_LINK_DAYS, type RecordLinks } from '../card/link';
import { allCheckIns, pactRecords, type DayState, type MemberRecord, type RecordWeek } from '../checkin/record';
import { formatScore, sameKind, type Score } from '../checkin/score';
import type { GoalRecord } from '../goals/service';
import type { Member, Pact } from '../pact/model';
import { addDays } from '../plan/model';
import type { Store } from '../store/types';

export interface RecordPageDeps {
  links: RecordLinks;
  store: Pick<Store, 'getPact' | 'listCheckIns'>;
  /** The member's own weekly goals (src/goals). Unset: the page has no Goals section. */
  goals?: { record(pact: Pact, member: Member): Promise<GoalRecord | undefined> };
  /** A fresh code for the member's goals page (`/g/<code>`), linked from the Goals section. */
  goalsToken?: (pactId: string, memberId: string, today: string) => string;
  now?: () => Date;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const fmt = (date: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...o, timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
const shortDate = (date: string) => fmt(date, { month: 'short', day: 'numeric' });
const longDate = (date: string) => fmt(date, { weekday: 'long', month: 'short', day: 'numeric' });
const pct = (r: number | undefined) => (r === undefined ? '–' : `${Math.round(r * 100)}%`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Colors: the page's own surface and ink (as on the workout page), the reference data-viz palette's
 * series blue for the weekly bars and "you", and its fixed status colors for the calendar. Each status
 * also has a glyph and the legend, so no day's meaning rests on color alone.
 */
const STYLE = `
  :root { --bg: #f6f5f2; --card: #fff; --ink: #1d1d1f; --muted: #666666; --line: #e2e0da; --grid: #e7e7e7; --axis: #c2c2c2;
    --series: #257de0; --other: #a3a3a3; --good: #0aac23; --bonus-bg: #e3f5e6; --critical: #dc3c3d; --neutral: #9c9c9c;
    --rest: #efeeea; --on-fill: #ffffff; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0b0b0b; --card: #191919; --ink: #efefef; --muted: #9c9c9c; --line: #303030; --grid: #303030; --axis: #474747;
      --series: #338ced; --other: #6b6b6b; --good: #0aac23; --bonus-bg: #12301a; --critical: #dc3c3d; --neutral: #6e6e6e;
      --rest: #232323; --on-fill: #ffffff; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 600px; margin: 0 auto; padding: 20px 14px 48px; }
  header { display: flex; gap: 10px; align-items: center; margin-bottom: 6px; }
  header img { width: 32px; height: 32px; }
  h1 { font-size: 26px; margin: 6px 0 2px; }
  h2 { font-size: 17px; margin: 0 0 10px; }
  .muted { color: var(--muted); font-size: 14px; }
  section { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px; margin-top: 14px; }
  .tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 16px; }
  .tile { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 12px 14px; }
  .tile .k { color: var(--muted); font-size: 13px; }
  .tile .v { font-size: 30px; font-weight: 700; line-height: 1.15; margin: 2px 0; }
  .tile .s { color: var(--muted); font-size: 13px; }
  @media (min-width: 520px) { .tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); } }

  .cal { display: grid; grid-template-columns: 54px repeat(7, minmax(0, 1fr)); gap: 4px; align-items: center; }
  .cal .h { color: var(--muted); font-size: 12px; text-align: center; }
  .cal .wk { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .d { aspect-ratio: 1; max-height: 44px; border-radius: 8px; display: flex; align-items: center; justify-content: center;
    font-size: 14px; font-weight: 700; color: var(--on-fill); }
  .d.done, .d.steps { background: var(--good); }
  .d.steps { font-size: 11px; }
  .d.bonus { background: var(--bonus-bg); color: var(--good); box-shadow: inset 0 0 0 2px var(--good); }
  .d.missed { background: var(--critical); }
  .d.excused { background: var(--neutral); }
  .d.swapped { color: var(--muted); box-shadow: inset 0 0 0 2px var(--neutral); }
  .d.open { color: var(--muted); box-shadow: inset 0 0 0 2px var(--axis); border: 0; }
  .d.rest { background: var(--rest); color: var(--muted); font-weight: 400; }
  .d.before, .d.after { background: transparent; }
  .d.today { outline: 2px solid var(--ink); outline-offset: 1px; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 12px; font-size: 13px; color: var(--muted); }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend .d { width: 20px; height: 20px; font-size: 11px; border-radius: 5px; }

  svg { display: block; width: 100%; height: auto; overflow: visible; }
  svg text { fill: var(--muted); font: 12px system-ui, -apple-system, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums; }
  svg .lbl { fill: var(--ink); font-weight: 600; }
  svg .bar { fill: var(--series); }
  svg .grid { stroke: var(--grid); stroke-width: 1; }
  svg .base { stroke: var(--axis); stroke-width: 1; }
  svg .hit { fill: transparent; }
  svg .hit:hover + .bar, svg g:hover .bar { opacity: .8; }

  .people { list-style: none; margin: 0; padding: 0; }
  .people li { padding: 10px 0; border-top: 1px solid var(--line); }
  .people li:first-child { border-top: 0; padding-top: 0; }
  .row { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; }
  .who { font-weight: 650; }
  .fig { font-variant-numeric: tabular-nums; font-weight: 650; }
  .meter { height: 8px; border-radius: 4px; background: var(--rest); margin: 6px 0; overflow: hidden; }
  .meter i { display: block; height: 100%; border-radius: 4px; background: var(--other); }
  .people li.me .meter i { background: var(--series); }
  .goals .meter i { background: var(--series); }
  .goals li.hit .meter i { background: var(--good); }
  .strip { display: grid; grid-template-columns: repeat(14, minmax(0, 1fr)); gap: 3px; margin-top: 6px; }
  .strip .d { border-radius: 4px; font-size: 0; max-height: 18px; }

  h3.sub { font-size: 14px; color: var(--muted); font-weight: 600; margin: 12px 0 6px; }
  ul.bests { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 8px; }
  ul.bests li { border: 1px solid var(--line); border-radius: 10px; padding: 6px 10px; }
  details { margin-top: 12px; }
  summary { cursor: pointer; color: var(--series); font-weight: 600; font-size: 14px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 5px 6px; border-bottom: 1px solid var(--line); }
  th:first-child, td:first-child { text-align: left; }
  th { color: var(--muted); font-weight: 600; }
`;

/** What each state shows: a glyph inside the square and a word for the legend and hover text. */
const STATES: Record<DayState, { glyph: string; word: string }> = {
  done: { glyph: '✓', word: 'Done' },
  steps: { glyph: '10k', word: 'Walked 10k' },
  bonus: { glyph: '+', word: 'Bonus (optional day)' },
  excused: { glyph: 'E', word: 'Excused' },
  swapped: { glyph: '→', word: 'Swapped' },
  missed: { glyph: '✗', word: 'Missed' },
  open: { glyph: '', word: 'Not logged yet' },
  rest: { glyph: '·', word: 'Rest (optional)' },
  before: { glyph: '', word: '' },
  after: { glyph: '', word: '' },
};

function cell(state: DayState, date: string, today: string): string {
  const s = STATES[state];
  const title = s.word ? ` title="${esc(`${longDate(date)}: ${s.word}`)}"` : '';
  return `<div class="d ${state}${date === today ? ' today' : ''}"${title}>${s.glyph}</div>`;
}

function calendar(r: MemberRecord): string {
  const head = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d) => `<div class="h">${d}</div>`).join('');
  const rows = [...r.weeks]
    .reverse()
    .map((w) => `<div class="wk">${shortDate(w.monday)}</div>${w.days.map((d) => cell(d.state, d.date, r.today)).join('')}`)
    .join('\n');
  const used = new Set(r.weeks.flatMap((w) => w.days.map((d) => d.state)));
  const legend = (['done', 'steps', 'bonus', 'missed', 'excused', 'swapped', 'open', 'rest'] as const)
    .filter((s) => used.has(s) || s === 'done' || s === 'missed')
    .map((s) => `<span><div class="d ${s}">${STATES[s].glyph}</div>${STATES[s].word}</span>`)
    .join('');
  return `<div class="cal"><div></div>${head}\n${rows}</div><div class="legend">${legend}</div>`;
}

/** Done of counted days per week, one bar each: the last 12 weeks. Hover a bar for its numbers. */
function weeklyBars(weeks: RecordWeek[]): string {
  const shown = weeks.slice(-12);
  const W = 560;
  const H = 150;
  const top = 18;
  const bottom = 22;
  const left = 34;
  const plotH = H - top - bottom;
  const slot = (W - left) / shown.length;
  const barW = Math.min(36, slot * 0.6);
  const y = (v: number) => top + plotH * (1 - v);
  const grid = [0, 0.5, 1]
    .map((v) => `<line class="${v === 0 ? 'base' : 'grid'}" x1="${left}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${v * 100}%</text>`)
    .join('');
  const bars = shown
    .map((w, i) => {
      const cx = left + slot * i + slot / 2;
      const rate = w.counted ? w.done / w.counted : 0;
      const h = Math.max(0, plotH * rate);
      const x = cx - barW / 2;
      // A rounded top, square at the baseline.
      const r = Math.min(4, h);
      const path = h
        ? `M${x},${y(0)}V${y(0) - h + r}Q${x},${y(0) - h} ${x + r},${y(0) - h}H${x + barW - r}Q${x + barW},${y(0) - h} ${x + barW},${y(0) - h + r}V${y(0)}Z`
        : '';
      const tip = `Week of ${shortDate(w.monday)}: ${w.counted ? `${w.done} of ${w.counted} done (${pct(rate)})` : 'nothing counted yet'}${w.excused ? `, ${w.excused} excused` : ''}${w.bonus ? `, ${w.bonus} bonus` : ''}`;
      const label = w.counted ? `${w.done}/${w.counted}` : '–';
      return `<g><title>${esc(tip)}</title><rect class="hit" x="${cx - slot / 2}" y="${top}" width="${slot}" height="${plotH}"/>${path ? `<path class="bar" d="${path}"/>` : ''}
<text class="lbl" x="${cx}" y="${y(0) - h - 5}" text-anchor="middle">${label}</text><text x="${cx}" y="${H - 6}" text-anchor="middle">${shortDate(w.monday)}</text></g>`;
    })
    .join('\n');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Share of required days done, week by week">${grid}${bars}</svg>`;
}

function weekTable(r: MemberRecord): string {
  const rows = [...r.weeks]
    .reverse()
    .map((w) => `<tr><td>${shortDate(w.monday)}</td><td>${w.done}</td><td>${w.counted}</td><td>${w.missed}</td><td>${w.excused}</td><td>${w.bonus}</td></tr>`)
    .join('');
  return `<details><summary>Week by week, as a table</summary><table><thead><tr><th>Week of</th><th>Done</th><th>Counted</th><th>Missed</th><th>Excused</th><th>Bonus</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

/**
 * Challenge scores: the member's personal bests, then a table of every scored day (newest first, the last
 * 12) with each member's result, a ★ on each personal best. Nothing at all until someone has texted a score.
 */
function scoresSection(records: MemberRecord[], meId: string): string {
  if (!records.some((r) => r.scores.length)) return '';
  const me = records.find((r) => r.member.id === meId)!;
  const isBest = (r: MemberRecord, date: string, s: Score) => r.bests.some((b) => b.date === date && sameKind(b.score, s) && b.score.value === s.value);
  const bests = me.bests.length
    ? `<ul class="bests">${me.bests.map((b) => `<li><span class="fig">${esc(formatScore(b.score))}</span> <span class="muted">${esc(shortDate(b.date))}</span></li>`).join('')}</ul>`
    : '<p class="muted">No scores from you yet. After a challenge, text your result, like "score 142".</p>';
  // One row per day and kind of score.
  const rows = new Map<string, { date: string; kind: Score }>();
  for (const r of records) for (const s of r.scores) rows.set(`${s.date}|${s.score.unit}|${s.score.what ?? ''}`, { date: s.date, kind: s.score });
  const body = [...rows.values()]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 12)
    .map(({ date, kind }) => {
      const label = kind.what ? `${shortDate(date)} · ${kind.what}` : shortDate(date);
      const cells = records.map((r) => {
        const s = r.scores.find((x) => x.date === date && sameKind(x.score, kind));
        if (!s) return '<td class="muted">–</td>';
        const n = formatScore({ value: s.score.value, unit: s.score.unit });
        return `<td>${esc(n)}${isBest(r, date, s.score) ? ' <span title="Personal best">★</span>' : ''}</td>`;
      });
      return `<tr><td>${esc(label)}</td>${cells.join('')}</tr>`;
    })
    .join('');
  const head = records.map((r) => `<th>${esc(r.member.name)}${r.member.id === meId ? ' (you)' : ''}</th>`).join('');
  return `<section><h2>Challenge scores</h2><h3 class="sub">Your personal bests</h3>${bests}
<h3 class="sub">Everyone, by challenge</h3><table><thead><tr><th>Day</th>${head}</tr></thead><tbody>${body}</tbody></table>
<p class="muted" style="margin-bottom:0">★ a personal best. For time, a hold (plank, wall sit) counts the longest as best, anything else the fastest.</p></section>`;
}

/** The member's own goals: private, so only on their page and never their partners'. */
function goalsSection(g: GoalRecord | undefined, goalsUrl?: string): string {
  if (!g) return '';
  const edit = goalsUrl ? ` <a href="${esc(goalsUrl)}">See or change them</a>.` : '';
  const items = g.progress
    .map(
      (p) => `<li${p.hit ? ' class="hit"' : ''}>
<div class="row"><span class="who">${p.hit ? '✓ ' : ''}${esc(p.goal.title)}</span><span class="fig">${esc(p.label)}</span></div>
<div class="meter" role="img" aria-label="${esc(`${p.goal.title}: ${p.label}${p.hit ? ', hit' : ''}`)}"><i style="width:${Math.round(p.ratio * 100)}%"></i></div>
</li>`,
    )
    .join('\n');
  const now = g.progress.length
    ? `<ul class="people goals">${items}</ul>`
    : '<p class="muted">No goals for this week yet. Text "plan my week" to set them.</p>';
  const past = g.past.length
    ? `<h3 class="sub">Earlier weeks</h3><table><thead><tr><th>Week of</th><th>Goals hit</th><th>Rate</th></tr></thead><tbody>${g.past
        .map((w) => `<tr><td>${esc(shortDate(w.weekStart))}</td><td>${w.hit} of ${w.total}</td><td>${pct(w.total ? w.hit / w.total : undefined)}</td></tr>`)
        .join('')}</tbody></table>`
    : '';
  return `<section><h2>Your goals</h2><p class="muted" style="margin-top:-6px">Week of ${esc(shortDate(g.weekStart))}. Only you see these.${edit || ' Text "goals" for where you stand.'}</p>${now}${past}</section>`;
}

function people(records: MemberRecord[], meId: string): string {
  const items = records
    .map((r) => {
      const me = r.member.id === meId;
      const days = r.weeks.flatMap((w) => w.days).filter((d) => d.date <= r.today).slice(-14);
      const pad = Array.from({ length: 14 - days.length }, () => '<div class="d before"></div>').join('');
      const facts = [`streak ${r.streak}`, `best ${r.bestStreak}`, r.unpaid ? `owes ${r.unpaid}` : ''].filter(Boolean).join(' · ');
      return `<li${me ? ' class="me"' : ''}>
<div class="row"><span class="who">${esc(r.member.name)}${me ? ' (you)' : ''}</span><span class="fig">${pct(r.rate)}</span></div>
<div class="meter" role="img" aria-label="${esc(`${r.member.name}: ${pct(r.rate)} of required days done`)}"><i style="width:${Math.round((r.rate ?? 0) * 100)}%"></i></div>
<div class="row muted"><span>${r.done} of ${r.counted} done${r.excused ? ` · ${r.excused} excused` : ''}</span><span>${facts}</span></div>
<div class="strip" aria-label="Last 14 days">${pad}${days.map((d) => cell(d.state, d.date, r.today)).join('')}</div>
</li>`;
    })
    .join('\n');
  return `<ul class="people">${items}</ul>`;
}

export function renderRecord(pact: Pact & { startsOn: string }, records: MemberRecord[], meId: string, goals?: GoalRecord, goalsUrl?: string) {
  const me = records.find((r) => r.member.id === meId)!;
  const tiles = [
    { k: 'Current streak', v: String(me.streak), s: `Best: ${plural(me.bestStreak, 'day')}` },
    { k: 'Done rate', v: pct(me.rate), s: `${me.done} of ${plural(me.counted, 'required day')}` },
    { k: 'Workouts', v: String(me.workouts), s: me.workouts - me.done ? `${me.workouts - me.done} on optional days` : 'Logged since the start' },
    me.unpaid
      ? { k: 'Unpaid', v: me.unpaid, s: 'Send PAID once donated' }
      : { k: 'Missed', v: String(me.missed), s: me.paid ? `${me.paid} paid` : me.missed ? 'All paid' : 'Nothing owed' },
  ]
    .map((t) => `<div class="tile"><div class="k">${t.k}</div><div class="v">${esc(t.v)}</div><div class="s">${esc(t.s)}</div></div>`)
    .join('');
  const notYet = pact.startsOn > me.today;
  const body = `<p class="muted">${esc(pact.name)} · since ${esc(longDate(pact.startsOn))}</p>
<h1>${esc(me.member.name)}'s track record</h1>
${notYet ? `<p>The pact starts on ${esc(longDate(pact.startsOn))}. Your record fills in from then.</p>` : ''}
<div class="tiles">${tiles}</div>
${goalsSection(goals, goalsUrl)}
<section><h2>Every day</h2>${calendar(me)}</section>
<section><h2>Week by week</h2><p class="muted" style="margin-top:-6px">Required days done. Excused and swapped days don't count either way.</p>${weeklyBars(me.weeks)}${weekTable(me)}</section>
${scoresSection(records, meId)}
<section><h2>The pact</h2>${people(records, meId)}</section>
<p class="muted" style="margin-top:18px">This page is only for you. The link works for ${RECORD_LINK_DAYS} days; text "stats" for a fresh one.</p>`;
  return page(`${me.member.name}'s track record`, body);
}

function page(title: string, body: string) {
  return {
    html: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Daily Reps</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<meta name="theme-color" content="#14B8A6">
<style>${STYLE}</style>
</head>
<body><main>
<header><img src="/icons/icon.svg" alt=""><span class="muted">Daily Reps</span></header>
${body}
</main></body>
</html>
`,
    csp: `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}

function notFound() {
  return page('Link expired', `<h1>This link has expired</h1><p>Track-record links work for ${RECORD_LINK_DAYS} days. Text "stats" to the number for a fresh one.</p>`);
}

/** GET /me/:token: a member's track record, with their partners'. No key: the signed token is the key. */
export function registerRecordPageRoutes(app: FastifyInstance, deps: RecordPageDeps) {
  const now = deps.now ?? (() => new Date());

  app.get<{ Params: { token: string } }>('/me/:token', async (req, reply) => {
    const send = (code: number, p: { html: string; csp: string }) =>
      reply
        .code(code)
        .type('text/html; charset=utf-8')
        .header('Content-Security-Policy', p.csp)
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'no-store')
        .send(p.html);

    const at = now();
    const link = deps.links.read(req.params.token, at.toISOString().slice(0, 10));
    if (!link) return send(404, notFound());
    const pact = await deps.store.getPact(link.pactId);
    const member = pact?.members.find((m) => m.id === link.memberId);
    if (!pact || !member || !pact.startsOn) return send(404, notFound());
    const started = { ...pact, startsOn: pact.startsOn };
    // Up to tomorrow in UTC covers every member's today, whatever their time zone.
    const checkIns = await allCheckIns(deps.store, pact.id, pact.startsOn, addDays(at.toISOString().slice(0, 10), 1));
    const goals = await deps.goals?.record(pact, member).catch((err) => {
      req.log.error({ err }, 'goals for the track record failed');
      return undefined;
    });
    const goalsUrl = goals && deps.goalsToken ? `/g/${deps.goalsToken(pact.id, member.id, at.toISOString().slice(0, 10))}` : undefined;
    return send(200, renderRecord(started, pactRecords(started, checkIns, at), member.id, goals, goalsUrl));
  });
}
