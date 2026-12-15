import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import { registerWorkoutPageRoutes } from '../src/api/workout-page';
import { buildCard } from '../src/card/card';
import { WorkoutLinks } from '../src/card/link';
import { Catalog, type Exercise } from '../src/exercise/catalog';
import { buildLibrary, fromDataset } from '../src/exercise/dataset';
import { DAYS, DEFAULT_WEEK, type Day, type Pact } from '../src/pact/model';
import type { PlannedDay } from '../src/plan/model';
import type { Planner } from '../src/plan/planner';
import { unconfiguredPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import { noRoutine, silentLogger, testConfig } from './helpers';

const LIBRARY: Exercise[] = [
  { id: '0001', name: 'Push-up', equipment: 'body weight', target: 'pectorals', bodyPart: 'chest', gif: 'https://gifs.example.com/exercise-gifs/0001.gif' },
  { id: '0002', name: 'Bodyweight squat', equipment: 'body weight', target: 'glutes', bodyPart: 'upper legs', gif: 'https://gifs.example.com/exercise-gifs/0002.gif' },
];
const catalog = new Catalog(LIBRARY);
const links = new WorkoutLinks(testConfig.API_KEY);

const day = (exercises: PlannedDay['exercises'], extra: Partial<PlannedDay> = {}): PlannedDay => ({
  title: 'Push and Brace', minutes: 20, exercises, notes: 'Knees down if push-ups are too hard.', ...extra,
});
const week = (d: PlannedDay) => Object.fromEntries(DAYS.map((k) => [k, d])) as Record<Day, PlannedDay>;

function pact(): Pact {
  return {
    id: 'crew', name: 'Crew <3',
    members: [{ id: 'sai', name: 'Sai', phone: '15550000001', timeZone: 'America/New_York', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' } }],
    week: DEFAULT_WEEK, training: { minutes: 20, notes: '' }, startsOn: '2026-12-01',
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  };
}

describe('the exercise library', () => {
  it('finds exercises by id, or by exact name for hand-written ones', () => {
    expect(catalog.byId('0001')?.name).toBe('Push-up');
    expect(catalog.resolve('0002', 'anything')).toBe('0002');
    expect(catalog.resolve('9999', ' push-UP ')).toBe('0001');
    expect(catalog.resolve(undefined, 'Wall sit')).toBeUndefined();
    expect(catalog.gifOrigins()).toEqual(['https://gifs.example.com']);
  });

  it('loads data/exercises.json, treating a missing file as an empty library', () => {
    const dir = mkdtempSync(join(tmpdir(), 'catalog-'));
    expect(Catalog.load(join(dir, 'none.json')).size).toBe(0);
    writeFileSync(join(dir, 'ok.json'), JSON.stringify(LIBRARY));
    expect(Catalog.load(join(dir, 'ok.json')).size).toBe(2);
    writeFileSync(join(dir, 'bad.json'), JSON.stringify([{ id: 'x', name: 'y', gif: 'http://insecure/x.gif' }]));
    expect(() => Catalog.load(join(dir, 'bad.json'))).toThrow();
    expect(Catalog.load().size).toBe(0); // the repo's own file starts empty
  });

  it('keeps home-equipment exercises from the dataset, one per name, with blob GIF URLs', () => {
    expect(fromDataset({ exerciseId: 'a1', name: 'push-up', equipments: ['body weight'], targetMuscles: ['pectorals'], bodyParts: ['chest'], gifUrl: 'https://cdn.x/a1.gif?v=2' }))
      .toEqual({ id: 'a1', name: 'push-up', equipment: 'body weight', target: 'pectorals', bodyPart: 'chest', gifFile: 'a1.gif' });
    expect(fromDataset({ id: 'b', name: 'no gif' })).toBeUndefined();

    const { library, files } = buildLibrary(
      [
        { id: '2', name: 'squat', equipment: 'body weight', target: 'glutes', bodyPart: 'upper legs', gifUrl: '2.gif' },
        { id: '1', name: 'barbell bench press', equipment: 'barbell', target: 'pectorals', bodyPart: 'chest', gifUrl: '1.gif' },
        { id: '3', name: 'Squat', equipment: 'body weight', target: 'glutes', bodyPart: 'upper legs', gifUrl: '3.gif' },
        { id: '4', name: 'dumbbell curl', equipment: 'dumbbell', target: 'biceps', bodyPart: 'upper arms', gifUrl: 'gifs/4.gif' },
        null,
      ],
      'https://st.blob.core.windows.net/exercise-gifs/',
    );
    expect(library.map((e) => [e.id, e.name, e.gif])).toEqual([
      ['4', 'Dumbbell curl', 'https://st.blob.core.windows.net/exercise-gifs/4.gif'],
      ['2', 'Squat', 'https://st.blob.core.windows.net/exercise-gifs/2.gif'],
    ]);
    expect(files).toEqual(['4.gif', '2.gif']);
  });
});

describe('plans and the library', () => {
  it('keeps the planner\'s library ids, drops unknown ones, and matches hand-written names', async () => {
    const store = new MemoryStore();
    const planner: Planner = {
      configured: true, model: 'test',
      planWeek: async () => week(day([
        { name: 'Push-ups', detail: '3 x 8', exerciseId: '0001' },
        { name: 'Made-up move', detail: '', exerciseId: '7777' },
        { name: 'Walk', detail: '10 min', exerciseId: '' },
      ])),
    };
    const plans = new PlanService(store, planner, silentLogger, undefined, catalog);
    const saved = await plans.generate(pact(), '2026-12-07');
    expect(saved.ok && saved.plan.days.mon.exercises).toEqual([
      { name: 'Push-ups', detail: '3 x 8', exerciseId: '0001' },
      { name: 'Made-up move', detail: '' },
      { name: 'Walk', detail: '10 min' },
    ]);

    const edited = await plans.saveEdited(pact(), '2026-12-14', week(day([{ name: 'bodyweight squat', detail: '3 x 12' }])));
    expect(edited.ok && edited.plan.days.mon.exercises[0]).toEqual({ name: 'bodyweight squat', detail: '3 x 12', exerciseId: '0002' });
  });
});

describe('Show me how links', () => {
  it('round-trips a pact and date, and refuses tampered, foreign or old tokens', () => {
    const t = links.token('crew', '2026-12-07');
    expect(links.read(t, '2026-12-07')).toEqual({ pactId: 'crew', date: '2026-12-07' });
    expect(links.read(t, '2026-12-21')).toEqual({ pactId: 'crew', date: '2026-12-07' });
    expect(links.read(t, '2026-12-22')).toBeUndefined();

    const other = links.token('other', '2026-12-07');
    const [body] = other.split('.');
    expect(links.read(`${body}.${t.split('.')[1]}`, '2026-12-07')).toBeUndefined();
    expect(new WorkoutLinks('a-different-api-key-1234').read(t, '2026-12-07')).toBeUndefined();
    expect(links.read('not-a-token', '2026-12-07')).toBeUndefined();
  });

  it('puts the link button first on the card, the quick replies after it, and the notes on the page', () => {
    const p = pact();
    const d = day([{ name: 'Push-ups', detail: '3 x 8', exerciseId: '0001' }]);
    const card = buildCard({ name: 'workout_card_v2', language: 'en', links }, p, p.members[0]!, '2026-12-11', d, 'id', 'Swapped workout', '2026-12-08');
    const [body, url, ...quick] = card.template.components as Array<{ type: string; sub_type?: string; index?: string; parameters: Array<{ text?: string; payload?: string }> }>;
    expect(body!.parameters[4]!.text).toBe('① Push-ups: 3 x 8');
    expect(url).toEqual({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: links.token('crew', '2026-12-08') }] });
    expect(quick.map((q) => [q.index, q.parameters[0]!.payload])).toEqual([
      ['1', 'done:2026-12-11'], ['2', 'steps:2026-12-11'], ['3', 'swap:2026-12-11'], ['4', 'excuse:2026-12-11'],
    ]);
  });
});

describe('the workout page', () => {
  async function app() {
    const store = new MemoryStore();
    await store.createPact(pact());
    await store.createPlan({
      id: 'crew.2026-12-07', pactId: 'crew', weekStart: '2026-12-07', source: 'ai', createdAt: 'x', updatedAt: 'x',
      days: week(day([
        { name: 'Push-ups', detail: '3 x 8, chest to fist', exerciseId: '0001' },
        { name: 'Plank <hold>', detail: '' },
      ])),
    });
    const server = Fastify();
    registerWorkoutPageRoutes(server, { links, catalog, store, now: () => new Date('2026-12-09T12:00:00Z') });
    return server;
  }

  it('shows the day with a GIF for each library exercise, without a key', async () => {
    const res = await (await app()).inject({ method: 'GET', url: `/w/${links.token('crew', '2026-12-07')}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("img-src 'self' https://gifs.example.com;");
    expect(res.body).toContain('Crew &lt;3 · Monday, Dec 7');
    expect(res.body).toContain('<img class="gif" src="https://gifs.example.com/exercise-gifs/0001.gif" alt="How to do Push-ups"');
    expect(res.body).toContain('Plank &lt;hold&gt;');
    expect(res.body.match(/class="gif"/g)).toHaveLength(1);
    expect(res.body).toContain('💡 Knees down');
  });

  it('answers an expired, tampered or unknown link with a friendly 404', async () => {
    const server = await app();
    for (const url of ['/w/nope', `/w/${links.token('crew', '2026-11-20')}`, `/w/${links.token('gone', '2026-12-07')}`, `/w/${links.token('crew', '2026-12-21')}`]) {
      const res = await server.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('This link has expired');
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('is served by the app, and the library is listed for the setup page behind the API key', async () => {
    const store = new MemoryStore();
    const server = buildServer({
      config: testConfig, runner: { submit: async () => true, sweep: async () => ({}) } as never, store,
      plans: new PlanService(store, unconfiguredPlanner, silentLogger), cards: {} as never, routine: noRoutine, catalog, logger: silentLogger,
    });
    expect((await server.inject({ method: 'GET', url: '/w/nope' })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: '/api/exercises' })).statusCode).toBe(401);
    const res = await server.inject({ method: 'GET', url: '/api/exercises', headers: { 'x-api-key': testConfig.API_KEY } });
    expect(res.json()).toEqual({ exercises: LIBRARY.map((e) => ({ id: e.id, name: e.name, equipment: e.equipment })) });
  });
});
