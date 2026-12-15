/**
 * Import the ExerciseDB dataset (bought once and downloaded, README 3.7) into the app's exercise library.
 *
 *   npm run import-exercises -- <dataset folder>             # write data/exercises.json and upload the GIFs
 *   npm run import-exercises -- <dataset folder> --dry-run   # only say what it would do
 *
 * It reads the dataset's JSON (the first .json file in the folder with an array of exercises), keeps the
 * home-equipment exercises, writes data/exercises.json, and uploads their GIFs to the blob container
 * named by EXERCISE_GIFS_URL (an `azd env get-values` output) with your `az login` identity.
 * Commit data/exercises.json and deploy: the planner then picks from the library and the page shows GIFs.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOG_FILE } from '../src/exercise/catalog';
import { buildLibrary } from '../src/exercise/dataset';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function findFiles(dir: string, test: (name: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) findFiles(path, test, out);
    else if (test(name)) out.push(path);
  }
  return out;
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const folder = args.find((a) => !a.startsWith('--'));
if (!folder || !existsSync(folder)) fail('Usage: npm run import-exercises -- <dataset folder> [--dry-run]');

const gifBase = process.env.EXERCISE_GIFS_URL;
if (!gifBase) fail('Set EXERCISE_GIFS_URL first, e.g. from `azd env get-values` (README 3.7).');

let records: unknown[] | undefined;
for (const file of findFiles(folder, (n) => n.endsWith('.json'))) {
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(data) ? data : (data as { data?: unknown; exercises?: unknown }).exercises ?? (data as { data?: unknown }).data;
  if (Array.isArray(list) && list.length) {
    records = list;
    console.log(`Dataset: ${file} (${list.length} exercises)`);
    break;
  }
}
if (!records) fail(`No JSON file with a list of exercises in ${folder}.`);

const { library, files } = buildLibrary(records, gifBase);
if (!library.length) fail('No home-equipment exercises with a GIF found. Check fromDataset in src/exercise/dataset.ts against the dataset\'s field names.');

const gifs = new Map(findFiles(folder, (n) => n.toLowerCase().endsWith('.gif')).map((p) => [p.split(/[\\/]/).pop()!, p]));
const missing = files.filter((f) => !gifs.has(f));
if (missing.length) fail(`${missing.length} GIFs are missing from the folder, e.g. ${missing.slice(0, 3).join(', ')}.`);

console.log(`Library: ${library.length} exercises (${[...new Set(library.map((e) => e.equipment))].join(', ')}).`);
if (dryRun) process.exit(0);

// Upload the chosen GIFs only, from a staging folder, then write the library.
const staging = mkdtempSync(join(tmpdir(), 'exercise-gifs-'));
for (const f of files) copyFileSync(gifs.get(f)!, join(staging, f));
const url = new URL(gifBase);
const account = url.hostname.split('.')[0]!;
const container = url.pathname.replace(/^\/+|\/+$/g, '');
console.log(`Uploading ${files.length} GIFs to ${account}/${container}…`);
execFileSync(
  'az',
  ['storage', 'blob', 'upload-batch', '--auth-mode', 'login', '--account-name', account, '--destination', container,
    '--source', staging, '--overwrite', '--content-cache-control', 'public, max-age=31536000, immutable', '--only-show-errors'],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);

writeFileSync(CATALOG_FILE, JSON.stringify(library, null, 1) + '\n');
console.log(`Wrote ${CATALOG_FILE}. Commit it and deploy.`);
