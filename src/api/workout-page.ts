import type { FastifyInstance } from 'fastify';
import { dayOf } from '../card/card';
import type { WorkoutLinks } from '../card/link';
import type { Catalog } from '../exercise/catalog';
import { mondayOf, planId, type PlannedDay } from '../plan/model';
import type { Store } from '../store/types';

export interface WorkoutPageDeps {
  links: WorkoutLinks;
  catalog: Catalog;
  store: Pick<Store, 'getPact' | 'getPlan'>;
  now?: () => Date;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const longDate = (date: string) =>
  new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

const STYLE = `
  :root { --bg: #f6f5f2; --card: #fff; --ink: #1d1d1f; --muted: #6b6b70; --line: #e2e0da; --accent: #2f6f4f; --note-bg: #eef4f0; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #161615; --card: #20201f; --ink: #ececea; --muted: #a09f9a; --line: #353532; --accent: #6cbf91; --note-bg: #1f2a23; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 20px 14px 48px; }
  header { display: flex; gap: 10px; align-items: center; margin-bottom: 6px; }
  header img { width: 32px; height: 32px; }
  .muted { color: var(--muted); font-size: 15px; }
  h1 { font-size: 24px; margin: 8px 0 2px; }
  ol { list-style: none; margin: 16px 0 0; padding: 0; }
  li { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin-bottom: 12px; }
  .name { display: flex; gap: 10px; align-items: baseline; font-weight: 650; font-size: 19px; }
  .num { flex: none; width: 28px; height: 28px; border-radius: 50%; background: var(--accent); color: var(--card);
    display: inline-flex; align-items: center; justify-content: center; font-size: 15px; }
  .detail { margin: 6px 0 0 38px; }
  .anim { display: block; width: 100%; max-width: 480px; aspect-ratio: 3 / 2; object-fit: contain; margin: 12px auto 0;
    background: var(--note-bg); border-radius: 8px; }
  details { margin: 10px 0 0 38px; }
  summary { cursor: pointer; color: var(--accent); font-weight: 600; }
  details ol { margin: 6px 0 0; padding-left: 20px; list-style: decimal; }
  details li { background: none; border: none; border-radius: 0; padding: 2px 0; margin: 0; }
  .notes { background: var(--note-bg); border-radius: 10px; padding: 12px 14px; margin-top: 4px; }
`;

function page(title: string, body: string, imgSrc: string) {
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
    csp: `default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}

/** One day of a plan, an exercise to a block, each with its animation and steps when it's from the exercise library. */
export function renderWorkout(pactName: string, date: string, day: PlannedDay, catalog: Catalog) {
  const items = day.exercises
    .map((e, i) => {
      const ex = catalog.byId(e.exerciseId);
      const steps = ex?.instructions.length
        ? `<details><summary>How to</summary><ol>${ex.instructions.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></details>`
        : '';
      return `<li>
<div class="name"><span class="num">${i + 1}</span><span>${esc(e.name)}</span></div>
${e.detail ? `<p class="detail">${esc(e.detail)}</p>` : ''}
${ex ? `<img class="anim" src="${esc(ex.media)}" alt="How to do ${esc(e.name)}" loading="lazy" referrerpolicy="no-referrer">` : ''}
${steps}
</li>`;
    })
    .join('\n');
  const body = `<p class="muted">${esc(pactName)} · ${esc(longDate(date))}</p>
<h1>${esc(day.title)}</h1>
<p class="muted">About ${day.minutes} minutes</p>
${items ? `<ol>\n${items}\n</ol>` : '<p>Nothing set for today: your choice.</p>'}
${day.notes ? `<p class="notes">💡 ${esc(day.notes)}</p>` : ''}`;
  return page(day.title, body, ["'self'", ...catalog.mediaOrigins()].join(' '));
}

function notFound() {
  return page(
    'Link expired',
    `<h1>This link has expired</h1><p>Workout links work for two weeks. Today's card in the chat has a fresh one.</p>`,
    "'self'",
  );
}

/** GET /w/:token: the page the morning card's Show me how button opens. No key: the signed token is the key. */
export function registerWorkoutPageRoutes(app: FastifyInstance, deps: WorkoutPageDeps) {
  const now = deps.now ?? (() => new Date());

  app.get<{ Params: { token: string } }>('/w/:token', async (req, reply) => {
    const send = (code: number, p: { html: string; csp: string }) =>
      reply
        .code(code)
        .type('text/html; charset=utf-8')
        .header('Content-Security-Policy', p.csp)
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', code === 200 ? 'private, max-age=3600' : 'no-store')
        .send(p.html);

    const link = deps.links.read(req.params.token, now().toISOString().slice(0, 10));
    if (!link) return send(404, notFound());
    const [pact, plan] = await Promise.all([
      deps.store.getPact(link.pactId),
      deps.store.getPlan(planId(link.pactId, mondayOf(link.date))),
    ]);
    if (!pact || !plan) return send(404, notFound());
    return send(200, renderWorkout(pact.name, link.date, plan.days[dayOf(link.date)], deps.catalog));
  });
}
