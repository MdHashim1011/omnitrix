import { describe, expect, it } from 'vitest';
import { PAGE } from '../src/dashboard.js';

// The page's own functions, cut out of the page the dashboard serves, so the test checks the code a browser runs.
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
const vars = ['esc', 'fmt', 'money', 'clock', 'span', 'ago'].map((n) => line(new RegExp(`var ${n}=function[^\\n]*`)));
const consts = ['STATES', 'SOURCES', 'GRIP', 'DOTS'].map((n) => line(new RegExp(`var ${n}=[^\\n]*`)));
const page = new Function(`${vars.join('\n')}\n${consts.join('\n')}\n${['icon', 'leftOf', 'windowHtml', 'cardHtml'].map(cut).join('\n')}\nreturn { cardHtml };`)() as {
  cardHtml: (a: Record<string, unknown>, open: Record<string, boolean>, movable: boolean) => string;
};

const usage = { windows: [], source: 'untracked', requestsToday: 0, failedToday: 0, tokensToday: 0, costToday: 0 };
const acc = (extra: Record<string, unknown> = {}) => ({ id: 'my-gemini', label: 'My <Gemini>', state: 'ready', driver: 'openai', models: ['m'], usage, ...extra });

describe('an account that nothing has shown to work', () => {
  it('is not called ready, and the card says how to check it', () => {
    const card = page.cardHtml(acc({ unchecked: true }), {}, true);
    expect(card).toContain('Not checked yet');
    expect(card).toContain('<code>omnitrix test my-gemini</code> sends one small request');
    expect(card).not.toContain('Ready');
    expect(page.cardHtml(acc(), {}, true)).toContain('Ready');
  });

  it('is named by what is missing: its program or its key', () => {
    expect(page.cardHtml(acc({ driver: 'cli', state: 'offline', reason: '"codex" is not installed or not on PATH; to install it, run "npm install -g @openai/codex"' }), {}, true)).toContain('Not installed');
    expect(page.cardHtml(acc({ state: 'offline', reason: 'cannot reach the provider' }), {}, true)).toContain('Offline');
    const keyless = page.cardHtml(acc({ keyed: true, state: 'auth_error', reason: 'no API key for my-gemini: K is not set' }), {}, true);
    expect(keyless).toContain('No API key');
    expect(keyless).not.toContain('Access refused');
  });
});

describe('an account that the provider refuses', () => {
  it('is told to sign in again when it signs in, and to check its key when it has one', () => {
    const cli = page.cardHtml(acc({ driver: 'cli', state: 'auth_error' }), {}, true);
    expect(cli).toContain('Needs sign-in');
    expect(cli).toContain('Not signed in. Run <code>omnitrix login my-gemini</code> to sign in again.');
    // the stored reason starts with the same command, which the card must not show twice
    const told = page.cardHtml(acc({ driver: 'cli', state: 'auth_error', reason: 'run "omnitrix login my-gemini" in a terminal to sign in: not logged in' }), {}, true);
    expect(told).toContain('not logged in. Run <code>omnitrix login my-gemini</code> to sign in again.');
    expect(told.match(/omnitrix login/g)).toHaveLength(1);
    // the sign-in that the user's own Codex has: "omnitrix login" would give it up
    const theirs = acc({ driver: 'cli', state: 'auth_error', existingSignIn: true, reason: 'run "codex login" in a terminal to sign your own Codex in again, then "omnitrix test my-gemini": 401' });
    expect(page.cardHtml(theirs, {}, true)).toContain('401. Run <code>codex login</code>, then <code>omnitrix test my-gemini</code>.');
    expect(page.cardHtml(theirs, {}, true)).not.toContain('your own Codex');
    expect(page.cardHtml({ ...theirs, reason: 'not signed in yet: run' }, {}, true)).toContain('Not signed in yet. Run <code>codex login</code>, then <code>omnitrix test my-gemini</code>.');
    const refused = page.cardHtml(acc({ state: 'auth_error', keyed: true, reason: 'check its API key, then run "omnitrix test my-gemini": HTTP 401' }), {}, true);
    expect(refused).toContain('HTTP 401. Check its API key, then run <code>omnitrix test my-gemini</code> to use it again.');
    expect(refused.match(/omnitrix test/g)).toHaveLength(1);
    // a local server that asks for a key where none was set
    const none = page.cardHtml(acc({ state: 'auth_error', keyed: true, reason: 'set its API key with "omnitrix set my-gemini --key-env NAME": HTTP 401' }), {}, true);
    expect(none).toContain('Set its API key with');
    expect(none).not.toContain('Check its API key');
    const unset = page.cardHtml(acc({ state: 'auth_error', keyed: true, reason: 'no API key for my-gemini: K is not set where omnitrix runs. If it is set in your terminal, restart Claude Code' }), {}, true);
    // it takes tasks again by itself once the key is there
    expect(unset).toContain('restart Claude Code.</div>');
    expect(unset).not.toMatch(/omnitrix test|Check its API key/);
    const api = page.cardHtml(acc({ state: 'auth_error', keyed: true }), {}, true);
    expect(api).toContain('Access refused');
    expect(api).toContain('The provider refused access. Check its API key, then run <code>omnitrix test my-gemini</code> to use it again.');
    expect(api).not.toMatch(/omnitrix login|sign-in|signed in/);
  });
});

describe('the menu on an account card', () => {
  it('has a menu button in the card head, named for the account, closed until opened', () => {
    const html = page.cardHtml(acc(), {}, true);
    expect(html).toContain('<button type="button" class="more" data-menu="my-gemini" aria-haspopup="menu" aria-expanded="false" aria-label="Actions for My &lt;Gemini&gt;"');
    // the button sits beside the state, at the top right of the card
    expect(html).toMatch(/<div class="side"><span class="state s-ok">.*?<\/span><button type="button" class="more"/);
  });

  it('no longer has the pencil beside the name', () => {
    expect(PAGE).not.toContain('data-rename');
    expect(PAGE).not.toContain('&#9998;');
    expect(page.cardHtml(acc(), {}, false)).toContain('<div class="name"><h3>My &lt;Gemini&gt;</h3></div>');
  });

  it('marks a team account, whose name the team file sets', () => {
    expect(page.cardHtml(acc({ team: true }), {}, false)).toContain('<article class="card" data-id="my-gemini" data-team=""');
    expect(page.cardHtml(acc(), {}, false)).not.toContain('data-team');
    expect(PAGE).toContain("off:function(card){return card.hasAttribute('data-team')?'Its name is set in the team file.':''}");
  });

  it('holds live updates while the menu is open and draws the newest one after', () => {
    expect(PAGE).toContain('if(sorting||renaming||menu||Date.now()<settleUntil){held=raw;');
    expect(PAGE).toContain('if(sorting||renaming||menu)return;');
    // the stream's sign of life must not put the older state on screen over a newer one that waits
    expect(PAGE).toContain('if(lastRaw&&!held)show(lastRaw,false)');
  });
});
