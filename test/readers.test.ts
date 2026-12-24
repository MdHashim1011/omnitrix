import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { loadJob } from '../src/job-file.js';
import { makeModel } from '../src/models.js';
import { files } from '../src/store.js';
import type { TaskSpec } from '../src/types.js';
import { account, chatReply, mockProvider, tempHome, writeConfig } from './helpers.js';

// A record that lost its task's privacy or route looked like one that never had any, so a retry sent a prompt that was
// kept on this computer to a cloud account.

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  tempHome();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const skills = (n: number) => ({ coding: n, reasoning: n, writing: n, longContext: n, speed: 5, vision: 0 });
const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ title: 'draft', type: 'writing', prompt: 'MARKED', ...over });

/** Runs a task, then stores its record as another job whose server is gone, changed by `change`. */
async function stored(over: Partial<TaskSpec>, change: (record: any) => void) {
  const here = await mockProvider(() => ({ json: chatReply('from here') }));
  const cloud = await mockProvider(() => ({ json: chatReply('from the cloud') }));
  cleanups.push(here.close, cloud.close);
  writeConfig([
    account({ id: 'here', baseUrl: here.url, local: true, models: [makeModel('small', { skills: skills(6) })] }),
    account({ id: 'cloud', baseUrl: cloud.url, apiKey: 'env:OMNITRIX_TEST_KEY', models: [makeModel('big', { skills: skills(9) })] }),
  ]);
  process.env.OMNITRIX_TEST_KEY = 'sk-test-123456789012345';
  cleanups.push(() => delete process.env.OMNITRIX_TEST_KEY);
  const engine = new Engine();
  const [job] = engine.dispatch([task(over)]);
  await engine.wait([job!.id], 10);
  const record = JSON.parse(fs.readFileSync(path.join(files.jobs(), `${job!.id}.json`), 'utf8'));
  const id = 'jstored001';
  Object.assign(record, { id, owner: '999999.gone', pid: 999_999 });
  change(record);
  fs.writeFileSync(path.join(files.jobs(), `${id}.json`), JSON.stringify(record));
  const before = cloud.calls.length;
  return { engine, id, cloudCalls: () => cloud.calls.length - before };
}

const old = (r: any) => delete r.readers;

describe('a record that cannot say who may read its task', () => {
  it.each([
    ['privacy null', { privacy: 'secret' }, (r) => (r.task.privacy = null)],
    ['privacy misspelled', { privacy: 'secret' }, (r) => (r.task.privacy = 'secre')],
    ['privacy missing', { privacy: 'secret' }, (r) => delete r.task.privacy],
    ['privacy loosened', { privacy: 'secret' }, (r) => (r.task.privacy = 'public')],
    ['route null', { route: 'local' }, (r) => (r.task.route = null)],
    ['route missing', { route: 'local' }, (r) => delete r.task.route],
    ['the text beside it damaged', { privacy: 'secret' }, (r) => (r.readers = null)],
    ['privacy null, from an earlier version', { privacy: 'secret' }, (r) => { old(r); r.task.privacy = null; }],
    ['privacy misspelled, from an earlier version', { privacy: 'secret' }, (r) => { old(r); r.task.privacy = 'secre'; }],
    ['route null, from an earlier version', { route: 'local' }, (r) => { old(r); r.task.route = null; }],
  ] as [string, Partial<TaskSpec>, (r: any) => unknown][])('is damaged, and nothing of it is sent on: %s', async (_name, over, change) => {
    const { engine, id, cloudCalls } = await stored(over, change);
    expect(loadJob(id)).toMatchObject({ status: 'failed', damaged: ['task'], task: { prompt: '' } });
    expect(engine.retry(id, 'wrong')).toBeUndefined();
    expect(() => engine.dispatch([task({ prompt: 'more', followUpOf: id })])).toThrow(/follow_up_of/);
    expect(cloudCalls()).toBe(0);
  }, 30_000);

  it.each([
    ['of this version', () => {}],
    ['of an earlier version', old],
  ] as [string, (r: any) => unknown][])('is not a sound record %s, which goes on as before', async (_name, change) => {
    for (const over of [{ privacy: 'secret' }, { privacy: 'public' }, { route: 'local' }, {}] as Partial<TaskSpec>[]) {
      const { engine, id, cloudCalls } = await stored(over, change);
      expect(loadJob(id)!.damaged).toBeUndefined();
      expect(loadJob(id)!.task).toEqual(task(over));
      const again = engine.retry(id, 'wrong')!;
      await engine.wait([again.id], 10);
      if (over.privacy === 'secret' || over.route === 'local') expect(cloudCalls()).toBe(0);
      else expect(engine.getJob(again.id)!.status).toBe('done');
      expect(loadJob(id)!).toMatchObject({ retriedAs: again.id, verdict: 'rejected' });
      expect(loadJob(id)!.damaged).toBeUndefined();
    }
  }, 60_000);

  it('is never one without a privacy: that task is private, as when it was sent', async () => {
    const { engine, id } = await stored({}, old);
    writeConfig([account({ id: 'trains', trainsOnData: true, local: true, baseUrl: 'http://127.0.0.1:1/v1' })]);
    const again = engine.retry(id, 'wrong')!;
    const [done] = await engine.wait([again.id], 10);
    expect(done!.status).toBe('failed');
    expect(done!.error).toMatch(/train/);
  }, 30_000);
});
