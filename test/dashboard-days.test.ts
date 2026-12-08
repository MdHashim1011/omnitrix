import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PAGE, startDashboard } from '../src/dashboard.js';
import { recordUsage } from '../src/usage.js';
import { account, tempHome, writeConfig } from './helpers.js';

// The page's own function, cut out of the page the dashboard serves, so the test checks the code a browser runs.
function cut(name: string): string {
  const start = PAGE.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`no function ${name} in the page`);
  let depth = 0;
  for (let i = PAGE.indexOf('{', start); i < PAGE.length; i++) {
    if (PAGE[i] === '{') depth++;
    else if (PAGE[i] === '}' && --depth === 0) return PAGE.slice(start, i + 1);
  }
  throw new Error(`function ${name} does not end`);
}
const line = (re: RegExp) => PAGE.match(re)![0];
const vars = ['esc', 'fmt', 'money', 'about'].map((n) => line(new RegExp(`var ${n}=function[^\\n]*`)));
const page = new Function(`${vars.join('\n')}\n${cut('dayChart')}\nreturn { dayChart };`)() as { dayChart: (days: unknown) => string };

const day = (n: number, jobs: number, tokens: number) => ({ start: new Date(2026, 11, 2 + n).getTime(), jobs, tokens });
const week: Record<string, unknown>[] = [day(0, 0, 0), day(1, 2, 1500), day(2, 0, 0), day(3, 4, 120_000), day(4, 1, 900), day(5, 0, 0), day(6, 3, 2_500_000)];
// known cost: estimated on Tuesday, reported and tiny on Saturday, none on the other days
Object.assign(week[6]!, { cost: 0.5, costEstimated: true });
Object.assign(week[3]!, { cost: 0.004 });

describe('the last seven days on the dashboard', () => {
  it('draws one bar per day, the busiest full height, with the weekday under it', () => {
    const html = page.dayChart(week);
    expect(html.match(/<span class="day/g)).toHaveLength(7);
    expect(html).toContain('<span class="day" title="Saturday, Dec 5: 4 jobs, under $0.01"><span class="bar"><i style="height:100%"></i></span><small>Sat</small>');
    expect(html).toContain('<span class="day" title="Thursday, Dec 3: 2 jobs"><span class="bar"><i style="height:50%"></i></span><small>Thu</small>');
    // a day without jobs has no bar, and today is marked
    expect(html).toContain('<span class="day" title="Wednesday, Dec 2: 0 jobs"><span class="bar"><i style="height:0%"></i></span><small>Wed</small>');
    expect(html).toContain('<span class="day today" title="Tuesday, Dec 8: 3 jobs, about $0.50"');
  });

  it('gives screen readers the same figures as a table, and hides the bars from them', () => {
    const html = page.dayChart(week);
    expect(html).toContain('<div class="days" aria-hidden="true">');
    expect(html).toContain('<th scope="col">Day</th><th scope="col">Jobs</th><th scope="col">Tokens</th><th scope="col">Known cost</th>');
    expect(html).toContain('<tr><th scope="row">Thursday, Dec 3</th><td>2</td><td>1.5k</td><td>$0.00</td></tr>');
    expect(html).toContain('<table class="sr"><caption>Jobs done by other accounts, by day</caption>');
    expect(html).toContain('<tr><th scope="row">Tuesday, Dec 8</th><td>3</td><td>2.5M</td><td>about $0.50</td></tr>');
  });

  it('draws nothing for a week without jobs or without figures', () => {
    expect(page.dayChart(week.map((d) => ({ ...d, jobs: 0 })))).toBe('');
    expect(page.dayChart(undefined)).toBe('');
  });

  it('gives the card the whole row on a narrow screen, so the day names do not run together', () => {
    expect(PAGE).toMatch(/@media \(max-width:720px\)\{[^\n]*\.kpi:has\(\.days\)\{grid-column:1\/-1\}\}/);
  });

  it('is fed by the live state the server sends', async () => {
    tempHome();
    writeConfig([account({ id: 'a' })]);
    recordUsage({ ts: Date.now() - 60_000, accountId: 'a', model: 'm', jobId: 'jdays1', inputTokens: 700, outputTokens: 300, ok: true, latencyMs: 10 });
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    const d = startDashboard(port);
    cleanups.push(() => d.close());
    const status = await new Promise<any>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });
    expect(status.daily).toHaveLength(7);
    expect(status.daily.at(-1)).toMatchObject({ jobs: 1, tokens: 1000 });
    expect(PAGE).toContain('})(d.delegated,d.overhead,d.daily)');
    expect(PAGE).toContain("' accepted':'')+'</small>'+dayChart(w)");
  });
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
