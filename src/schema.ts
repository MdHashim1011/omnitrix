import { createRequire } from 'node:module';
import type { z as Zod } from 'zod';
import type { JobStructured } from './types.js';

// zod takes about a sixth of a second to load, and every omnitrix command (the status line runs one after each
// Claude reply) loads this file through the engine; only a task with an answer format needs it
let zod: typeof Zod | undefined;
const z = (): typeof Zod => (zod ??= (createRequire(import.meta.url)('zod') as { z: typeof Zod }).z);

/** A schema longer than this is more likely a mistake than a format, and it fills the worker's prompt. */
const MAX_SCHEMA_CHARS = 20_000;
const MAX_ERRORS = 10;

/** Why this JSON Schema cannot be used, or undefined when it can. */
export function schemaProblem(schema: unknown): string | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'a JSON Schema is an object, such as {"type": "object", "properties": {...}}';
  try {
    // JSON.stringify fails on a schema that is nested too deep or contains itself
    if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) return 'the schema is longer than 20,000 characters';
    z().fromJSONSchema(schema as Parameters<typeof Zod.fromJSONSchema>[0]);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

/** The part of the prompt that asks for the format; it comes last, so the model reads it just before answering. */
export function answerFormat(schema: Record<string, unknown>): string[] {
  return [
    '## Answer format',
    'Answer with only one JSON value that matches this JSON Schema: no explanation before or after it, and no code fence.',
    '```json', JSON.stringify(schema, null, 2), '```',
  ];
}

/**
 * The JSON value in an answer. Models often wrap it in a code fence or a sentence despite the instruction,
 * so after the whole text this tries the first fenced block, then the span from the first bracket to the last.
 */
export function extractJson(text: string): { value: unknown } | undefined {
  const tries = [text.trim()];
  const fenced = /```(?:json)?[^\S\n]*\n([\s\S]*?)\n?```/.exec(text);
  if (fenced) tries.push(fenced[1]!.trim());
  const start = text.search(/[[{]/);
  if (start >= 0) {
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    if (end > start) tries.push(text.slice(start, end + 1));
  }
  for (const t of tries) {
    try {
      return { value: JSON.parse(t) };
    } catch {
      // try the next way of reading it
    }
  }
  return undefined;
}

/**
 * Where the value holds a number that JSON.parse read as Infinity (such as 1e400), or undefined. Such a number
 * matches a schema that does not type it, and JSON.stringify turns it into null on its way to the client.
 * Walked without recursion, because an answer can be nested deeper than the call stack allows.
 */
function infinitePath(value: unknown): string | undefined {
  // each entry links to its parent, so the path is built only for the number found
  type Entry = { v: unknown; key?: string; up?: Entry };
  const stack: Entry[] = [{ v: value }];
  while (stack.length) {
    const e = stack.pop()!;
    if (typeof e.v === 'number' && !Number.isFinite(e.v)) {
      const at: string[] = [];
      for (let p: Entry | undefined = e; p?.key !== undefined; p = p.up) at.push(p.key);
      return at.reverse().join('.') || '(top level)';
    }
    // pushed last to first, so the first such number in the answer is the one named
    if (e.v && typeof e.v === 'object') for (const [key, v] of Object.entries(e.v).reverse()) stack.push({ v, key, up: e });
  }
  return undefined;
}

/** Whether the answer holds a JSON value that matches the schema, and if not, what is wrong. */
export function readStructured(text: string, schema: Record<string, unknown>): JobStructured {
  const found = extractJson(text);
  if (!found) return { status: 'not_json', errors: ['the answer contains no JSON value'] };
  const infinite = infinitePath(found.value);
  const errors = infinite === undefined ? [] : [`${infinite}: the number is too large to represent`.slice(0, 300)];
  // the schema's own complaints are listed too, so a retry hears about everything that is wrong
  const r = z().fromJSONSchema(schema as Parameters<typeof Zod.fromJSONSchema>[0]).safeParse(found.value);
  if (!r.success) errors.push(...r.error.issues.slice(0, MAX_ERRORS).map((i) => `${i.path.join('.') || '(top level)'}: ${i.message}`.slice(0, 300)));
  return errors.length ? { status: 'invalid', errors: errors.slice(0, MAX_ERRORS) } : { status: 'valid' };
}
