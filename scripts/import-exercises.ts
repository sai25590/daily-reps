/**
 * Put the exercise library live (README 3.7), after scripts/animations/make.py has made the animations.
 *
 *   npm run import-exercises -- --dry-run   # say what it would do
 *   npm run import-exercises                # upload the animations, write data/exercises.json
 *
 * Reads free-exercise-db's exercises.json and the animations from .cache/ (where make.py left them), keeps
 * the bodyweight exercises that have an animation, uploads those to the blob container named by
 * EXERCISE_GIFS_URL (an `azd env get-values` output) with your `az login` identity, and writes
 * data/exercises.json. Commit that file and deploy: the planner then picks from the library.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOG_FILE } from '../src/exercise/catalog';
import { buildLibrary } from '../src/exercise/dataset';

const ROOT = join(__dirname, '..');
const DATASET = join(ROOT, '.cache', 'fedb', 'exercises.json');
const ANIMATIONS = join(ROOT, '.cache', 'animations', 'out');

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
const { library, missing } = buildLibrary(records, files, mediaBase);
if (!library.length) fail('No bodyweight exercise has an animation yet.');

console.log(`Library: ${library.length} exercises with animations.`);
if (missing.length) console.log(`No animation yet (left out; run make.py again to retry): ${missing.join(', ')}`);
if (dryRun) process.exit(0);

// Upload only the library's animations, from a staging folder.
const staging = mkdtempSync(join(tmpdir(), 'exercise-anims-'));
for (const e of library) copyFileSync(join(ANIMATIONS, `${e.id}.webp`), join(staging, `${e.id}.webp`));
const url = new URL(mediaBase);
const account = url.hostname.split('.')[0]!;
const container = url.pathname.replace(/^\/+|\/+$/g, '');
console.log(`Uploading ${library.length} animations to ${account}/${container}…`);
execFileSync(
  'az',
  ['storage', 'blob', 'upload-batch', '--auth-mode', 'login', '--account-name', account, '--destination', container,
    '--source', staging, '--overwrite', '--content-type', 'image/webp', '--content-cache-control', 'public, max-age=604800',
    '--only-show-errors'],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);

writeFileSync(CATALOG_FILE, JSON.stringify(library, null, 1) + '\n');
console.log(`Wrote ${CATALOG_FILE}. Commit it and deploy.`);
