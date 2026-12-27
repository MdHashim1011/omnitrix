// The arithmetic of the comparison, without files or programs, so that every rule can be tested by itself.

/** What one token of each kind counts, relative to one token of plain input. An assumption about cost, not a published rule. */
export const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };

/**
 * About how many weighted tokens fill one 5-hour window of a Claude Pro plan. Measured on one account: six windows
 * between 22 and 24 December 2026 ended at the limit after 18.1 to 21.4 million. Not a published figure.
 */
export const PRO_WINDOW = 19_000_000;

export const LARGE_MIN = 100_000;
export const PROMISED_SAVING = 0.25;
export const QUALITY_MARGIN = 0.05;
export const FIRST_LOOK_RUNS = 3;
export const FULL_RUNS = 5;

/** Outcomes that say nothing about a way of working. The run is shown and its tokens count, and its place is run again. */
export const REPEATED = ['interrupted', 'limit', 'signed-out', 'not-started'];

const count = (n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

export function emptyUsage() {
  return { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
}

export function addUsage(a, b) {
  return { input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output };
}

export function weighted(u) {
  return u.input * WEIGHTS.input + u.cacheWrite * WEIGHTS.cacheWrite + u.cacheRead * WEIGHTS.cacheRead + u.output * WEIGHTS.output;
}

/** How much each kind of token adds to the weighted sum. */
export function weightedParts(u) {
  return Object.fromEntries(Object.keys(WEIGHTS).map((kind) => [kind, u[kind] * WEIGHTS[kind]]));
}

/**
 * The same run as if nothing had been cached before it began. Claude Code's own instructions stay cached for a while,
 * so a session that starts soon after another reads them cheaply. That depends on the order of the runs, not on the way
 * of working, so what the first request read from the cache is counted as written by this session.
 */
export function coldWeighted(u, firstCacheRead) {
  return weighted(u) + count(firstCacheRead) * (WEIGHTS.cacheWrite - WEIGHTS.cacheRead);
}

/**
 * The tokens of a session from the lines of its files. One reply is written over several lines that repeat its usage,
 * and a forked session copies lines, so each reply counts once, with the largest figure seen for each kind.
 */
export function readUsage(texts) {
  const replies = new Map();
  const models = {};
  const tools = {};
  const toolIds = new Set();
  let unreadable = 0;
  let nameless = 0;
  for (const { text, main } of texts) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        unreadable++;
        continue;
      }
      if (o?.type !== 'assistant' || !o.message || typeof o.message !== 'object') continue;
      for (const part of Array.isArray(o.message.content) ? o.message.content : []) {
        if (part?.type !== 'tool_use' || toolIds.has(part.id)) continue;
        if (part.id) toolIds.add(part.id);
        tools[part.name] = (tools[part.name] ?? 0) + 1;
      }
      const u = o.message.usage;
      if (!u || o.message.model === '<synthetic>') continue;
      const id = o.message.id ?? o.requestId ?? `line-${nameless++}`;
      const now = { input: count(u.input_tokens), cacheWrite: count(u.cache_creation_input_tokens), cacheRead: count(u.cache_read_input_tokens), output: count(u.output_tokens) };
      const old = replies.get(id);
      if (!old) {
        replies.set(id, { ...now, main: !!main, at: Date.parse(o.timestamp) || 0 });
        const model = o.message.model ?? 'unknown';
        models[model] = (models[model] ?? 0) + 1;
      } else for (const k of Object.keys(now)) old[k] = Math.max(old[k], now[k]);
    }
  }
  let usage = emptyUsage();
  let first;
  for (const r of replies.values()) {
    usage = addUsage(usage, r);
    if (r.main && (!first || r.at < first.at)) first = r;
  }
  return { usage, requests: replies.size, firstCacheRead: first?.cacheRead ?? 0, models, tools, unreadable };
}

/** Whether the session files miss more than a tenth of what Claude Code itself reports for the run (`modelUsage`). */
export function filesFallShort(usage, modelUsage) {
  const own = Object.values(modelUsage ?? {}).reduce((sum, m) => addUsage(sum, { input: count(m?.inputTokens), cacheWrite: count(m?.cacheCreationInputTokens), cacheRead: count(m?.cacheReadInputTokens), output: count(m?.outputTokens) }), emptyUsage());
  return weighted(usage) < 0.9 * weighted(own);
}

/** How a run ended, from what claude printed. */
export function outcomeOf({ code, out, err, late }) {
  if (late) return { outcome: 'timeout', reason: 'stopped after the time limit' };
  let r;
  try {
    r = JSON.parse(out.trim().split('\n').pop());
  } catch {
    // no result; the text below says why
  }
  const text = `${r?.result ?? ''} ${r?.api_error ?? ''} ${r ? '' : `${out} ${err}`}`.trim();
  if (r && !r.is_error && code === 0) return { outcome: 'done', result: r };
  const reason = text.slice(0, 300) || `claude ended with exit code ${code}`;
  if (r?.api_error === 'no_credential' || /not logged in|please run \/login|invalid api key/i.test(text)) return { outcome: 'signed-out', reason, result: r };
  if (r?.api_error_status === 429 || r?.api_error === 'rate_limit' || /(usage|session|weekly|5-hour|opus|sonnet) limit|hit your .*limit|limit reached/i.test(text)) return { outcome: 'limit', reason, result: r };
  return { outcome: 'failed', reason, result: r };
}

export function median(list) {
  if (!list.length) return undefined;
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : undefined);

/** The same numbers for the same seed on every computer (mulberry32). */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Every task and way once per round, in a new random order each round. Whenever the comparison stops, each pair has
 * had the same number of runs, give or take one. More rounds later leave the earlier ones as they were.
 */
export function schedule(tasks, ways, runs, seed) {
  const next = random(seed);
  const out = [];
  for (let round = 1; round <= runs; round++) {
    const block = tasks.flatMap((task) => ways.map((way) => ({ task, way, round })));
    for (let i = block.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [block[i], block[j]] = [block[j], block[i]];
    }
    out.push(...block);
  }
  return out;
}

export const place = (r) => `${r.task}/${r.way}/${r.round}`;

/** Runs of the schedule that have no lasting result yet. */
export function remaining(plan, results) {
  const done = new Set(results.filter((r) => !REPEATED.includes(r.outcome)).map(place));
  return plan.filter((p) => !done.has(place(p)));
}

/** What a run will probably use: the largest use seen for this task and way, or the estimate while there is none. */
export function expected(slot, results, estimate) {
  const seen = results.filter((r) => r.task === slot.task && r.way === slot.way && !REPEATED.includes(r.outcome) && typeof r.spent === 'number').map((r) => r.spent);
  return seen.length ? Math.max(...seen) : estimate;
}

/** All use so far, runs without a usable result included. A run whose tokens could not be read counts with its estimate. */
export function spentSoFar(results, estimateOf) {
  return results.reduce((sum, r) => sum + (typeof r.spent === 'number' ? r.spent : estimateOf(r)), 0);
}

export const fitsBudget = (spent, next, budget) => spent + next <= budget;

/** One row per task and way. Every final run is in it, failed ones with score 0; nothing is dropped as an outlier. */
export function summarise(results, tasks, ways) {
  const rows = [];
  for (const task of tasks) {
    for (const way of ways) {
      const all = results.filter((r) => r.task === task && r.way === way);
      const final = all.filter((r) => !REPEATED.includes(r.outcome));
      const known = final.filter((r) => typeof r.cold === 'number').map((r) => r.cold);
      const scores = final.map((r) => r.score ?? 0);
      const good = final.filter((r) => r.good).length;
      const workers = final.map((r) => r.workerTokens).filter((n) => typeof n === 'number');
      rows.push({
        task,
        way,
        runs: final.length,
        failed: final.filter((r) => r.outcome !== 'done').length,
        repeated: all.length - final.length,
        unknown: final.length - known.length,
        gap: final.filter((r) => r.gap).length,
        unsure: final.reduce((a, r) => a + (r.unsureJobs ?? 0), 0),
        failedJobs: final.reduce((a, r) => a + (r.failedJobs ?? 0), 0),
        notUsed: final.filter((r) => r.wayUsed === false).length,
        median: median(known),
        min: known.length ? Math.min(...known) : undefined,
        max: known.length ? Math.max(...known) : undefined,
        score: mean(scores),
        scoreMin: scores.length ? Math.min(...scores) : undefined,
        scoreMax: scores.length ? Math.max(...scores) : undefined,
        good,
        // what a good result costs when the runs that gave none are paid for too
        perGood: good && known.length === final.length ? known.reduce((a, b) => a + b, 0) / good : undefined,
        workers: median(workers),
        minutes: median(final.map((r) => r.minutes).filter((n) => typeof n === 'number')),
      });
    }
  }
  return rows;
}

/** The saving against Claude alone: from the medians, and the worst and best that the spread allows. */
export function saving(alone, other) {
  if (!alone?.median || other?.median === undefined) return undefined;
  return { median: 1 - other.median / alone.median, low: 1 - other.max / alone.min, high: 1 - other.min / alone.max };
}

/** What may be said about one task: a range that includes zero is no difference that was shown. */
export function reading(alone, other) {
  const s = saving(alone, other);
  if (!s) return 'no figures';
  if (Math.min(alone.runs - alone.unknown, other.runs - other.unknown) < FIRST_LOOK_RUNS) return 'too few runs';
  if (s.low > 0) return 'uses less';
  if (s.high < 0) return 'uses more';
  return 'not clear';
}

/** The rule written down before the first run. See README.md next to this file. */
export function decide(rows, large) {
  const pairs = large.map((task) => ({ task, alone: rows.find((r) => r.task === task && r.way === 'alone'), pool: rows.find((r) => r.task === task && r.way === 'omnitrix') }));
  const none = (why) => ({ verdict: 'not decided', why });
  if (!pairs.length || pairs.some((p) => p.alone?.median === undefined || p.pool?.median === undefined)) return none('not every large task has figures for Claude alone and for omnitrix');
  if (pairs.some((p) => p.alone.unknown || p.pool.unknown)) return none('the tokens of a run could not be read');
  const runs = Math.min(...pairs.flatMap((p) => [p.alone.runs, p.pool.runs]));
  if (runs < FIRST_LOOK_RUNS) return none(`fewer than ${FIRST_LOOK_RUNS} runs for a task and way`);
  const small = pairs.find((p) => p.alone.median < LARGE_MIN);
  if (small) return none(`${small.task} was not large: Claude alone used less than ${LARGE_MIN.toLocaleString('en')} weighted tokens`);
  const sum = (way, key) => pairs.reduce((a, p) => a + p[way][key], 0);
  const s = { median: 1 - sum('pool', 'median') / sum('alone', 'median'), low: 1 - sum('pool', 'max') / sum('alone', 'min'), high: 1 - sum('pool', 'min') / sum('alone', 'max') };
  // a hair of room, because 0.95 - 0.9 is a little more than 0.05 in binary
  const worse = pairs.find((p) => p.alone.score - p.pool.score > QUALITY_MARGIN + 1e-9);
  if (runs < FULL_RUNS) {
    if (worse) return { ...none(`lower quality on ${worse.task} so far, but fewer than ${FULL_RUNS} runs`), saving: s };
    if (s.low >= PROMISED_SAVING) return { verdict: 'keep the promise', why: `every run saved enough, with ${runs} runs each`, saving: s };
    if (s.high < PROMISED_SAVING) return { verdict: 'change the promise', why: `no run saved enough, with ${runs} runs each`, saving: s };
    return { ...none(`the spread reaches both sides of ${PROMISED_SAVING * 100}%; go on to ${FULL_RUNS} runs`), saving: s };
  }
  if (worse) return { verdict: 'change the promise', why: `lower quality on ${worse.task}`, saving: s };
  return s.median >= PROMISED_SAVING ? { verdict: 'keep the promise', why: `${runs} runs each at equal quality`, saving: s } : { verdict: 'change the promise', why: `saving below ${PROMISED_SAVING * 100}%, with ${runs} runs each`, saving: s };
}

const less = (saved) => (saved < 0 ? `${pct(-saved)} more` : `${pct(saved)} less`);

/**
 * The rule for a round that holds the task `needed`, changed after the first round. See README.md next to this file.
 * decide() judges each task by itself. Tasks that were too small are left out and named; every other one has to pass.
 */
export function decideEach(rows, candidates, needed) {
  const of = (task, way) => rows.find((r) => r.task === task && r.way === way);
  const judged = candidates.map((task) => {
    const alone = of(task, 'alone');
    const pool = of(task, 'omnitrix');
    if (!alone && !pool) return { task, state: 'absent', text: `${task} was not run` };
    const d = decide(rows, [task]);
    // decide() gives a saving for every task that is large enough and has the runs and figures it needs
    if (d.saving) return { task, state: 'counts', verdict: d.verdict, text: `${task}: ${less(d.saving.median)}, ${d.why}` };
    const measured = alone?.median !== undefined && pool?.median !== undefined && !alone.unknown && !pool.unknown && Math.min(alone.runs, pool.runs) >= FIRST_LOOK_RUNS;
    if (measured) return { task, state: 'small', text: `${task} was not large: ${less(saving(alone, pool).median)}, not counted` };
    return { task, state: 'open', text: `${task}: ${d.why}` };
  });
  const counted = judged.filter((j) => j.state === 'counts');
  const why = judged.map((j) => j.text).join('; ');
  if (!counted.some((j) => j.task === needed)) return { verdict: 'not decided', why };
  if (counted.some((j) => j.verdict === 'change the promise')) return { verdict: 'change the promise', why };
  const passed = counted.every((j) => j.verdict === 'keep the promise') && !judged.some((j) => j.state === 'open');
  return { verdict: passed ? 'keep the promise' : 'not decided', why };
}

/** What the weighted tokens of every run consist of. Runs without readable figures show a dash. */
export function partsTable(results) {
  return [
    '| Task | Way | Round | Requests | Plain input | Cache writes | Cache reads | Output |',
    '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => {
      const known = typeof r.spent === 'number' && r.usage;
      const parts = known ? Object.values(weightedParts(r.usage)).map(Math.round) : ['-', '-', '-', '-'];
      return `| ${[r.task, r.way, r.round, known ? r.requests ?? '-' : '-', ...parts].join(' | ')} |`;
    }),
  ].join('\n');
}

const k = (n) => (n === undefined ? '-' : `${Math.round(n / 1000).toLocaleString('en')}k`);
const pct = (n) => `${Math.round(n * 100)}%`;
const dec = (n) => (n === undefined ? '-' : n.toFixed(2));

/** The whole report as Markdown. With `needed`, the later rule judges the large tasks one by one. */
export function table(results, tasks, ways, large, needed) {
  const rows = summarise(results, tasks, ways);
  const out = [
    '| Task | Way | Runs | Claude tokens, weighted: median (min to max) | Saving against alone (spread) | Reading | Score: mean (min to max) | Good results | Tokens per good result | Worker tokens | Minutes |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const alone = rows.find((x) => x.task === r.task && x.way === 'alone');
    const s = r.way === 'alone' ? undefined : saving(alone, r);
    out.push(`| ${[
      r.task, r.way, r.runs,
      r.median === undefined ? '-' : `${k(r.median)} (${k(r.min)} to ${k(r.max)})`,
      s ? `${pct(s.median)} (${pct(s.low)} to ${pct(s.high)})` : '-',
      r.way === 'alone' ? '-' : reading(alone, r),
      r.score === undefined ? '-' : `${dec(r.score)} (${dec(r.scoreMin)} to ${dec(r.scoreMax)})`,
      `${r.good} of ${r.runs}`, k(r.perGood), k(r.workers), r.minutes === undefined ? '-' : r.minutes.toFixed(1),
    ].join(' | ')} |`);
  }
  const notes = rows.flatMap((r) => [
    r.failed && `${r.task}, ${r.way}: ${r.failed} failed, counted above with score 0`,
    r.unknown && `${r.task}, ${r.way}: ${r.unknown} without readable token figures, left out of the token columns only`,
    r.notUsed && `${r.task}, ${r.way}: ${r.notUsed} in which Claude did not use this way, counted above all the same`,
    r.gap && `${r.task}, ${r.way}: ${r.gap} in which the session files show over 10% less than Claude Code's own total, so the token columns are too low`,
    r.failedJobs && `${r.task}, ${r.way}: ${r.failedJobs} omnitrix jobs failed, so Claude may have done that part itself`,
    r.unsure && `${r.task}, ${r.way}: ${r.unsure} omnitrix jobs from the same time that could not be matched to a run, missing from the worker tokens`,
    r.repeated && `${r.task}, ${r.way}: ${r.repeated} broken off by the usage limit, the sign-in, an interruption or a program that did not start, and run again`,
  ].filter(Boolean));
  out.push('', notes.length ? 'Runs to know about:' : 'No run failed, was broken off or lacks figures.', ...notes.map((n) => `- ${n}`));
  if (ways.includes('alone') && ways.includes('omnitrix')) {
    const d = needed ? decideEach(rows, large, needed) : decide(rows, large);
    const rule = needed ? `rule changed on 27 December 2026, after the first round and before the first run of ${needed}` : 'rule set before the first run';
    out.push('', `Main promise (${rule}): **${d.verdict}**. Reason: ${d.why}.${d.saving ? ` Saving on the large tasks: ${pct(d.saving.median)} (${pct(d.saving.low)} to ${pct(d.saving.high)}).` : ''}`);
  }
  return out.join('\n');
}
