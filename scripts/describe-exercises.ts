/**
 * Write each library exercise's text for the Show me how page, once (README 3.7): a clean title, a one-line
 * summary, 3-5 short named steps and a form tip, rewritten by gpt-5.5 from free-exercise-db's instructions.
 *
 *   npm run describe-exercises                 # every bodyweight exercise that has no text yet
 *   npm run describe-exercises -- --only Pushups,Bodyweight_Squat
 *
 * Results go to .cache/animations/text/<id>.json (git-ignored); import-exercises puts them in the library.
 * It resumes: exercises that already have text are skipped, so it never pays twice. Needs AZURE_OPENAI_ENDPOINT
 * in .env and a current `az login`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultAzureCredential, getBearerTokenProvider } from '@azure/identity';
import OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { clipText, exerciseText, type ExerciseText } from '../src/exercise/catalog';
import { fromDataset } from '../src/exercise/dataset';

const ROOT = join(__dirname, '..');
const DATASET = join(ROOT, '.cache', 'fedb', 'exercises.json');
const TEXT = join(ROOT, '.cache', 'animations', 'text');

const SYSTEM = `You write the how-to text for one bodyweight exercise, shown on a phone under a short animation of it.
The reader is an adult beginner working out at home, alone. Be accurate, plain and brief; no emoji, no marketing.
- title: the exercise's common name in title case, under 40 characters (for example "Bodyweight Squat", "Push-Up").
- summary: one sentence on what it is and what it works, under 120 characters.
- steps: 3 to 5 steps in order. Each has a "name" of 1 to 3 words in sentence case ("Set up", "Lower", "Drive up", never "Set Up") and a "detail" of one short sentence, under 140 characters, saying exactly what to do.
- tip: the single most useful form cue or most common mistake to avoid, under 120 characters.
Stay faithful to the given instructions; don't add equipment.`;

async function main() {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  if (!endpoint) throw new Error('Set AZURE_OPENAI_ENDPOINT in .env (README 3.6).');
  if (!existsSync(DATASET)) throw new Error('No dataset yet: run scripts/animations/make.py first (README 3.7).');
  const model = process.env.PLANNER_MODEL || 'gpt-5.5';
  const client = new OpenAI({
    apiKey: getBearerTokenProvider(new DefaultAzureCredential(), 'https://ai.azure.com/.default'),
    baseURL: new URL('openai/v1/', endpoint.replace(/\/?$/, '/')).toString(),
  });
  const at = process.argv.indexOf('--only');
  const wanted = at >= 0 ? new Set((process.argv[at + 1] ?? '').split(',').filter(Boolean)) : undefined;

  mkdirSync(TEXT, { recursive: true });
  const records = JSON.parse(readFileSync(DATASET, 'utf8')) as Array<Record<string, unknown>>;
  let made = 0;
  for (const raw of records) {
    const ex = fromDataset(raw);
    if (!ex || (wanted && !wanted.has(ex.id))) continue;
    const file = join(TEXT, `${ex.id}.json`);
    if (existsSync(file) && !wanted) continue;

    const input = [
      `Exercise: ${ex.name}`,
      `Kind: ${ex.category}`,
      `Muscles: ${ex.muscles.join(', ')}`,
      `Level: ${String(raw.level ?? '')}`,
      `Instructions from the dataset:\n${ex.instructions.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
    ].join('\n');
    try {
      const res = await client.responses.parse({
        model,
        instructions: SYSTEM,
        input,
        reasoning: { effort: 'low' },
        max_output_tokens: 4000,
        text: { format: zodTextFormat(exerciseText, 'exercise_text') },
      });
      const text: ExerciseText | null = res.output_parsed;
      if (!text) throw new Error(`incomplete answer (${res.status})`);
      writeFileSync(file, JSON.stringify(clipText(text), null, 1) + '\n');
      made++;
      console.log(`${ex.id}: ${text.title}`);
    } catch (err) {
      console.log(`${ex.id}: FAILED ${err instanceof Error ? err.message : err}`);
    }
  }
  console.log(`done: ${made} written to ${TEXT}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
