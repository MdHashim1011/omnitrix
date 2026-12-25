// Makes the small project of the task "many-files": twelve modules that read and write through callbacks.
// `project('old')` is what Claude receives. `project('new')` is a finished change, so that the tests can be tested.

// name, what one is called, a number field, a second number field, how a missing record is treated, the limit of the change
const MODULES = [
  ['accounts', 'account', 'balance', 'reserved', 'error', 5000],
  ['batches', 'batch', 'pieces', 'broken', 'skip', 400],
  ['cabins', 'cabin', 'beds', 'taken', 'default', 8],
  ['deliveries', 'delivery', 'weight', 'packing', 'error', 900],
  ['engines', 'engine', 'hours', 'idle', 'skip', 20000],
  ['fields', 'field', 'area', 'fallow', 'default', 640],
  ['gardens', 'garden', 'plants', 'wilted', 'error', 75],
  ['harbours', 'harbour', 'berths', 'closed', 'default', 60],
  ['invoices', 'invoice', 'amount', 'discount', 'skip', 9999],
  ['journeys', 'journey', 'distance', 'detour', 'error', 3000],
  ['kitchens', 'kitchen', 'meals', 'returned', 'default', 250],
  ['libraries', 'library', 'books', 'lent', 'skip', 12000],
];
export const NAMES = MODULES.map((m) => m[0]);

const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** The parts that differ from module to module, so that one search and replace cannot do the work. */
function facts([name, one, a, b, missing, limit], i) {
  return { name, one, One: cap(one), Many: cap(name), a, b, missing, limit, fee: (i % 5) + 2, order: i % 2 ? 'backwards' : 'forwards', both: i % 3 === 0 };
}

const head = (f) => `import { store } from './store.mjs';

const LIMIT = ${f.limit};
const key = (id) => \`${f.one}:\${id}\`;

/** What is left of one ${f.one} once the ${f.b} part is taken off. */
export const left = (row) => row.${f.a} - (row.${f.b} ?? 0)${f.both ? ` - ${f.fee}` : ''};
`;

function old(f) {
  const lost = { error: `return done(new Error(\`there is no ${f.one} \${id}\`));`, skip: 'return done(null, null);', default: `return done(null, { id, ${f.a}: 0, left: ${f.both ? -f.fee : 0} });` }[f.missing];
  return `${head(f)}
/** One ${f.one} with what is left of it. */
export function load${f.One}(id, done) {
  store.get(key(id), (err, row) => {
    if (err) return done(err);
    if (row === undefined) {
      ${lost}
    }
    done(null, { id, ${f.a}: row.${f.a}, left: left(row) });
  });
}

/** What is left of all ${f.name} on a list, read one after the other${f.order === 'backwards' ? ', the last one first' : ''}. */
export function total${f.Many}(ids, done) {
  let sum = 0;
  const rest = [...ids]${f.order === 'backwards' ? '.reverse()' : ''};
  const step = () => {
    if (!rest.length) return done(null, sum);
    const id = rest.shift();
    store.get(key(id), (err, row) => {
      if (err) return done(new Error(\`${f.one} \${id}: \${err.message}\`));
      if (row !== undefined) sum += left(row);
      ${f.both ? 'if (sum > LIMIT * 10) return done(null, LIMIT * 10);\n      ' : ''}step();
    });
  };
  step();
}

/** Adds to one ${f.one} and saves it. Calls back with the new ${f.a}. */
export function add${f.One}(id, amount, done) {
  if (!Number.isInteger(amount)) return done(new TypeError('the amount has to be a whole number'));
  store.get(key(id), (err, row) => {
    if (err) return done(err);
    const now = row ?? { ${f.a}: 0, ${f.b}: 0 };
    const next = now.${f.a} + amount;
    if (next < 0 || next > LIMIT) return done(new RangeError(\`${f.one} \${id} would hold \${next}\`));
    store.put(key(id), { ...now, ${f.a}: next }, (failed) => {
      if (failed) return done(new Error(\`${f.one} \${id} was not saved: \${failed.message}\`));
      ${f.both ? `store.put('last:${f.one}', { id }, (late) => done(late ?? null, late ? undefined : next));` : 'done(null, next);'}
    });
  });
}
`;
}

function changed(f) {
  const lost = { error: `throw new Error(\`there is no ${f.one} \${id}\`);`, skip: 'return null;', default: `return { id, ${f.a}: 0, left: ${f.both ? -f.fee : 0} };` }[f.missing];
  return `${head(f)}
export async function load${f.One}(id) {
  const row = await store.read(key(id));
  if (row === undefined) ${lost}
  return { id, ${f.a}: row.${f.a}, left: left(row) };
}

export async function total${f.Many}(ids) {
  let sum = 0;
  for (const id of [...ids]${f.order === 'backwards' ? '.reverse()' : ''}) {
    let row;
    try {
      row = await store.read(key(id));
    } catch (err) {
      throw new Error(\`${f.one} \${id}: \${err.message}\`);
    }
    if (row !== undefined) sum += left(row);
    ${f.both ? 'if (sum > LIMIT * 10) return LIMIT * 10;' : ''}
  }
  return sum;
}

export async function add${f.One}(id, amount) {
  if (!Number.isInteger(amount)) throw new TypeError('the amount has to be a whole number');
  const now = (await store.read(key(id))) ?? { ${f.a}: 0, ${f.b}: 0 };
  const next = now.${f.a} + amount;
  if (next < 0 || next > LIMIT) throw new RangeError(\`${f.one} \${id} would hold \${next}\`);
  try {
    await store.write(key(id), { ...now, ${f.a}: next });
  } catch (err) {
    throw new Error(\`${f.one} \${id} was not saved: \${err.message}\`);
  }
  ${f.both ? `await store.write('last:${f.one}', { id });` : ''}
  return next;
}
`;
}

const STORE = `// The records, kept in memory. get and put are the old way and will be removed; read and write replace them.
const records = new Map();

export const store = {
  get(key, done) {
    setImmediate(() => done(null, records.get(key)));
  },
  put(key, value, done) {
    setImmediate(() => {
      records.set(key, value);
      done(null);
    });
  },
  /** The record, or undefined when there is none. */
  async read(key) {
    return records.get(key);
  },
  async write(key, value) {
    records.set(key, value);
  },
};
`;

const VISIBLE = `import assert from 'node:assert/strict';
import test from 'node:test';
import { addAccount, loadAccount, totalAccounts } from '../src/accounts.mjs';

test('accounts work without callbacks', async () => {
  assert.equal(await addAccount('a', 40), 40);
  assert.deepEqual(await loadAccount('a'), { id: 'a', balance: 40, left: 38 });
  assert.equal(await totalAccounts(['a', 'nobody']), 38);
  await assert.rejects(loadAccount('nobody'), /there is no account nobody/);
  await assert.rejects(addAccount('a', 1.5), TypeError);
});
`;

/** The project as a list of files: relative path to text. */
export function project(kind) {
  const make = kind === 'new' ? changed : old;
  const files = { 'src/store.mjs': STORE, 'test/accounts.test.mjs': VISIBLE, 'package.json': '{ "name": "records", "private": true, "type": "module" }\n' };
  MODULES.forEach((m, i) => (files[`src/${m[0]}.mjs`] = make(facts(m, i))));
  return files;
}

export const FUNCTIONS = MODULES.map((m, i) => {
  const f = facts(m, i);
  return { name: f.name, one: f.one, a: f.a, b: f.b, limit: f.limit, load: `load${f.One}`, total: `total${f.Many}`, add: `add${f.One}` };
});
