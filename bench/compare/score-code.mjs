// Runs the hidden tests of a code task on a copy of what Claude left behind and prints "SCORE {json}" as its last line.
// Started by tasks.mjs as: node score-code.mjs <task> <folder with the work> <empty folder>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [task, dir, scratch] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(file).href);
// whatever the tested code prints must not look like the score
const print = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;

function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

let cases;
if (task === 'write-scheduler') {
  put(scratch, { 'package.json': '{ "type": "module" }', 'schedule.mjs': fs.readFileSync(path.join(dir, 'schedule.mjs'), 'utf8') });
  cases = (await import('./tasks/scheduler/hidden.mjs')).default(await load(path.join(scratch, 'schedule.mjs')));
} else {
  const { project, NAMES } = await import('./tasks/many-files/project.mjs');
  const { default: make, TEST_STORE } = await import('./tasks/many-files/hidden.mjs');
  const original = project('old');
  // helper files that Claude added come along; the store is always the one of the tests
  fs.cpSync(path.join(dir, 'src'), path.join(scratch, 'new', 'src'), { recursive: true });
  for (const n of NAMES) put(path.join(scratch, 'old'), { [`src/${n}.mjs`]: original[`src/${n}.mjs`] });
  for (const kind of ['old', 'new']) put(path.join(scratch, kind), { 'package.json': '{ "type": "module" }', 'src/store.mjs': TEST_STORE[kind] });
  cases = await make((kind, file) => load(path.join(scratch, kind, 'src', file)));
}

const failed = [];
for (const [name, run] of cases) {
  let timer;
  try {
    await Promise.race([run(), new Promise((_, no) => (timer = setTimeout(() => no(new Error('no answer within 5 s')), 5000)))]);
  } catch {
    failed.push(name);
  } finally {
    clearTimeout(timer);
  }
}
print(`\nSCORE ${JSON.stringify({ passed: cases.length - failed.length, total: cases.length, failed })}\n`, () => process.exit(0));
