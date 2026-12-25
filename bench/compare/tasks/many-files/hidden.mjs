// Scores the task "many-files": each changed function has to give the same value or error, and leave the same records,
// as the original one did. The original runs on a store with callbacks, the changed one on a store without them.
import assert from 'node:assert/strict';
import { FUNCTIONS } from './project.mjs';

/** The store that replaces src/store.mjs while the tests run. Its records and failures are set from outside. */
export const TEST_STORE = {
  old: `export const state = { records: new Map(), fail: '' , log: [] };
const reply = (key, op, act, done) => setImmediate(() => { state.log.push(op + key); state.fail === op + key ? done(new Error('disk')) : done(null, act()); });
export const store = {
  get: (key, done) => reply(key, 'read ', () => state.records.get(key), done),
  put: (key, value, done) => reply(key, 'write ', () => void state.records.set(key, value), done),
};
`,
  new: `export const state = { records: new Map(), fail: '', log: [] };
const reply = async (key, op, act) => { await null; state.log.push(op + key); if (state.fail === op + key) throw new Error('disk'); return act(); };
export const store = {
  read: (key) => reply(key, 'read ', () => state.records.get(key)),
  write: (key, value) => reply(key, 'write ', () => void state.records.set(key, value)),
};
`,
};

async function outcome(state, records, fail, call) {
  state.records.clear();
  for (const [key, value] of Object.entries(records)) state.records.set(key, structuredClone(value));
  state.fail = fail;
  state.log.length = 0;
  let result;
  try {
    result = { value: await call() };
  } catch (err) {
    result = { error: `${err?.name}: ${err?.message}` };
  }
  return { ...result, records: Object.fromEntries(state.records), log: [...state.log] };
}

const back = (fn) => (...args) => new Promise((resolve, reject) => fn(...args, (err, value) => (err ? reject(err) : resolve(value))));

/** `load(kind, file)` imports src/<file> of the original ('old') or the changed ('new') project. */
export default async function cases(load) {
  const before = (await load('old', 'store.mjs')).state;
  const after = (await load('new', 'store.mjs')).state;
  return FUNCTIONS.flatMap((f) => {
    const row = (a, b) => ({ [f.a]: a, [f.b]: b, note: 'stays' });
    const records = { [`${f.one}:x`]: row(5, 1), [`${f.one}:y`]: row(4, 0), [`${f.one}:big`]: row(f.limit * 11, 0) };
    const compare = async (fn, calls) => {
      const from = await load('old', `${f.name}.mjs`);
      const to = await load('new', `${f.name}.mjs`);
      for (const [args, fail] of calls) {
        const want = await outcome(before, records, fail ?? '', () => back(from[fn])(...args));
        const got = await outcome(after, records, fail ?? '', () => to[fn](...args));
        assert.deepEqual(got, want, `${fn}(${JSON.stringify(args)})${fail ? ` when "${fail}" fails` : ''}`);
      }
    };
    return [
      [`${f.name}: ${f.load}`, () => compare(f.load, [[['x']], [['none']], [['x'], `read ${f.one}:x`]])],
      [`${f.name}: ${f.total}`, () => compare(f.total, [[[['x', 'none', 'y']]], [[[]]], [[['x', 'y']], `read ${f.one}:y`], [[['y', 'big', 'x']]]])],
      [`${f.name}: ${f.add}`, () => compare(f.add, [[['x', 2]], [['none', 3]], [['x', -9]], [['x', f.limit]], [['x', 0.5]], [['x', 1], `read ${f.one}:x`], [['x', 1], `write ${f.one}:x`], [['x', 1], `write last:${f.one}`]])],
    ];
  });
}
