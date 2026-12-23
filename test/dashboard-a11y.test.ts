import { describe, expect, it } from 'vitest';
import { PAGE } from '../src/dashboard.js';

// The page is one string of HTML, CSS and script; these check the parts a keyboard, a screen reader or a
// small screen depends on.
it('the empty dashboard does not send plugin users to setup-claude', () => {
  expect(PAGE).toContain('<code>omnitrix setup-claude</code> connects omnitrix to Claude Code; leave it out if you installed the omnitrix plugin there');
});

describe('the dashboard page for keyboard, screen reader and small-screen users', () => {
  it('finds an open details element again without building a selector from its key', () => {
    // an account id with a quote would make querySelector throw on every redraw while it had focus
    expect(PAGE).not.toContain(`'details[data-key="'+focusKey`);
    expect(PAGE).toContain("if(ds[q].getAttribute('data-key')===focusKey)");
  });

  it('lets a card be moved from its menu, where screen readers do not take the arrow keys', () => {
    expect(PAGE).toContain("{key:'earlier',label:'Move earlier'");
    expect(PAGE).toContain("{key:'later',label:'Move later'");
    // the keyboard and the menu move a card the same way
    expect(PAGE).toContain('shift(card,to,g)');
    expect(PAGE).toContain("run:function(id){var c=cardOf(id);if(c)shift(c,cardEls().indexOf(c)-1,c.querySelector('.more'))}");
    expect(PAGE).toContain("run:function(id){var c=cardOf(id);if(c)shift(c,cardEls().indexOf(c)+1,c.querySelector('.more'))}");
    expect(PAGE).toContain('title="Drag, or use the arrow keys"');
  });

  it('keeps the keyboard in the jobs section when a Remove button goes away', () => {
    expect(PAGE).toContain('<h2 id="job-h" tabindex="-1">');
    expect(PAGE).toContain("if(b){document.getElementById('job-h').focus();b.disabled=true;");
    expect(PAGE).toContain("addEventListener('click',function(){document.getElementById('job-h').focus();hide({failed:true})})");
    // an answer that removed nothing changes no job, so the button is given back whatever the answer was
    expect(PAGE).toContain("}finally{drawnJobs='';document.querySelectorAll('button[data-hide]').forEach(function(x){x.disabled=false})}");
  });

  it('rewrites the totals and the job list only when they changed, so a screen reader keeps its place', () => {
    expect(PAGE).toContain('if(kpisHtml!==drawnKpis)');
    expect(PAGE).toContain('if(jobsHtml!==drawnJobs)');
  });

  it('keeps the removal message rendered, so its live region is announced', () => {
    expect(PAGE).not.toContain('#hide-msg:empty{display:none}');
    expect(PAGE).toContain('#hide-msg:empty{padding:0;background:none}');
  });

  it('wraps job details on narrow screens and gives touch screens a full-size handle', () => {
    expect(PAGE).toMatch(/@media \(max-width:720px\)\{[^\n]*\.job \.r\{grid-column:2;text-align:left;white-space:normal\}/);
    expect(PAGE).toMatch(/@media \(pointer:coarse\)\{[^\n]*\.grip\{width:44px;height:44px\}/);
  });

  it('draws the rename box border with enough contrast', () => {
    expect(PAGE).toMatch(/\.name-in\{[^}]*border:1px solid var\(--ink-3\)/);
  });
});
