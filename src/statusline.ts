import { missingProgram, neverSignedIn } from './drivers/cli.js';
import { lacksKey, refusalIsOver } from './drivers/http.js';
import { existingSignInBlocked } from './existing-signin.js';
import { readLeadInput, saveLeadQuota } from './lead.js';
import { loadQuotas } from './quota.js';
import { loadConfig, loadHealth } from './store.js';
import { accountHold, headroom, readLedger, summarize, wasChecked } from './usage.js';
import type { UsageRecord } from './types.js';

/**
 * Claude Code runs this often, so it must be fast and must never throw.
 * It reads files only; it never calls a provider.
 */
export function renderStatusLine(stdinJson: string, now = Date.now()): string {
  const parts: string[] = [];
  try {
    const cfg = loadConfig();
    const health = loadHealth();
    const records = readLedger(now - 32 * 24 * 3600_000);
    const quotas = loadQuotas();
    const accounts = cfg.accounts.filter((a) => a.enabled);
    // grouped once, so each account reads only its own records
    const byAccount = new Map<string, UsageRecord[]>();
    for (const r of records) {
      const list = byAccount.get(r.accountId);
      if (list) list.push(r);
      else byAccount.set(r.accountId, [r]);
    }
    if (accounts.length) {
      let ready = 0;
      const shown: string[] = [];
      for (const a of accounts) {
        const h = refusalIsOver(a, health[a.id]) ? undefined : health[a.id];
        const unsigned = h?.state === 'auth_error' || neverSignedIn(a, h);
        const absent = !!missingProgram(a);
        const keyless = lacksKey(a);
        const blocked = absent || keyless || unsigned || (h && ((h.state === 'cooling' || h.state === 'exhausted' || h.state === 'offline') && (h.until ?? 0) > now));
        const s = summarize(a, byAccount.get(a.id) ?? [], h, now, quotas[a.id]);
        // the router's own test, so the line never calls ready an account the router skips
        const full = headroom(s) <= 0;
        const held = !full && accountHold(a, s, now);
        const checked = wasChecked(h, byAccount.get(a.id) ?? []);
        if (!blocked && !full && !held && checked) ready++;
        let tag: string;
        if (blocked) tag = absent ? (existingSignInBlocked(a) ? 'login?' : 'not installed') : keyless ? 'no key' : unsigned ? 'login?' : h!.state === 'offline' ? 'off' : 'wait';
        else if (held) tag = `held, ${Math.floor((held.remaining / held.limit) * 100)}% left`;
        else if (!checked && !full) tag = 'not checked';
        else if (s.measured?.remainingRequests !== undefined) tag = `${s.measured.remainingRequests} left`;
        else if (s.percentUsed !== undefined) tag = `${100 - s.percentUsed}%`;
        else tag = `${s.requestsToday}req`;
        shown.push(`${a.id} ${tag}${!blocked && s.reserve ? ` (${s.reserve}% reserved)` : ''}${!blocked && a.trainsOnData && cfg.settings.protectPrivate ? ' (public tasks only)' : ''}`);
      }
      const max = 4;
      parts.push(`omnitrix ${ready}/${accounts.length} ready · ${shown.slice(0, max).join(' · ')}${shown.length > max ? ` +${shown.length - max}` : ''}`);
    } else {
      parts.push('omnitrix: no accounts (omnitrix init --apply)');
    }
  } catch {
    parts.push('omnitrix: ?');
  }

  // Claude's own plan usage, which Claude Code passes on stdin (Pro/Max/Ultra only).
  try {
    if (stdinJson.trim()) {
      const j = JSON.parse(stdinJson);
      try {
        saveLeadQuota(readLeadInput(j), now);
      } catch {
        /* the line matters more than the saved copy */
      }
      const five = j?.rate_limits?.five_hour?.used_percentage;
      const week = j?.rate_limits?.seven_day?.used_percentage;
      const bits: string[] = [];
      if (typeof five === 'number') bits.push(`5h ${Math.round(five)}%`);
      if (typeof week === 'number') bits.push(`7d ${Math.round(week)}%`);
      if (bits.length) parts.push(`Claude ${bits.join(' ')}`);
    }
  } catch {
    /* not JSON; ignore */
  }
  return parts.join(' │ ');
}
