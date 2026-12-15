/**
 * Put the exercise library live (README 3.7), after scripts/animations/make.py has made the clips and
 * scripts/describe-exercises.ts the text.
 *
 *   npm run import-exercises -- --dry-run   # say what it would do
 *   npm run import-exercises                # upload the animations, write data/exercises.json
 *
 * Reads free-exercise-db's exercises.json, the clips (make.py) and the text (describe-exercises) from .cache/,
 * keeps the bodyweight exercises that have an animation, uploads their clips to the blob container named by
 * EXERCISE_GIFS_URL (an `azd env get-values` output) with your `az login` identity, and writes
 * data/exercises.json. Commit that file and deploy: the planner then picks from the library.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOG_FILE, exerciseText, type ExerciseText } from '../src/exercise/catalog';
import { buildLibrary } from '../src/exercise/dataset';

const ROOT = join(__dirname, '..');
const DATASET = join(ROOT, '.cache', 'fedb', 'exercises.json');
const ANIMATIONS = join(ROOT, '.cache', 'animations', 'out');
const TEXT = join(ROOT, '.cache', 'animations', 'text');

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const dryRun = process.argv.includes('--dry-run');
const mediaBase = process.env.EXERCISE_GIFS_URL;
if (!mediaBase) fail('Set EXERCISE_GIFS_URL first, from `azd env get-value EXERCISE_GIFS_URL` (README 3.7).');
if (!existsSync(DATASET) || !existsSync(ANIMATIONS)) fail('No animations yet: run scripts/animations/make.py first (README 3.7).');

const records: unknown = JSON.parse(readFileSync(DATASET, 'utf8'));
if (!Array.isArray(records)) fail(`${DATASET} is not a list of exercises.`);
const files = new Set(readdirSync(ANIMATIONS).filter((f) => f.endsWith('.webp') && !f.endsWith('.tmp.webp')));
const texts = new Map<string, ExerciseText>(
  existsSync(TEXT)
    ? readdirSync(TEXT).filter((f) => f.endsWith('.json')).map((f) => [f.slice(0, -5), exerciseText.parse(JSON.parse(readFileSync(join(TEXT, f), 'utf8')))])
    : [],
);
const { library, missing, untexted } = buildLibrary(records, files, texts, mediaBase);
if (!library.length) fail('No bodyweight exercise has an animation yet.');

console.log(`Library: ${library.length} exercises with animations.`);
if (missing.length) console.log(`No animation yet (left out; run make.py again to retry): ${missing.join(', ')}`);
if (untexted.length) console.log(`No written text yet (the dataset's own steps are used; run describe-exercises): ${untexted.join(', ')}`);
if (dryRun) process.exit(0);

// Upload only the library's animations, from a staging folder.
const staging = mkdtempSync(join(tmpdir(), 'exercise-anims-'));
for (const e of library) {
  for (const f of [`${e.id}.webp`, ...(e.fade ? [`${e.id}.fade.webp`] : [])]) copyFileSync(join(ANIMATIONS, f), join(staging, f));
}
const url = new URL(mediaBase);
const account = url.hostname.split('.')[0]!;
const container = url.pathname.replace(/^\/+|\/+$/g, '');
console.log(`Uploading the clips of ${library.length} exercises to ${account}/${container}…`);
execFileSync(
  'az',
  ['storage', 'blob', 'upload-batch', '--auth-mode', 'login', '--account-name', account, '--destination', container,
    '--source', staging, '--overwrite', '--content-type', 'image/webp', '--content-cache-control', 'public,max-age=604800', // no spaces: on Windows the args go through a shell unquoted
    '--only-show-errors'],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);

writeFileSync(CATALOG_FILE, JSON.stringify(library, null, 1) + '\n');
console.log(`Wrote ${CATALOG_FILE}. Commit it and deploy.`);
