import { describe, expect, it } from 'vitest';
import { minuteLimit } from '../src/drivers/http.js';
import { dropTags } from '../src/handover.js';
import { redact } from '../src/store.js';

// Text of a worker, a provider or a session file can hold the same words many thousands of times. Each of these
// took many seconds when every place that looked like a beginning was read to the end of the text again.
const fill = (part: string) => part.repeat(Math.ceil(500_000 / part.length));
const quick = <T>(run: () => T): T => {
  const start = performance.now();
  const value = run();
  expect(performance.now() - start).toBeLessThan(5_000);
  return value;
};

describe('long repeated text', () => {
  it('does not hold up the search for signed web tokens', () => {
    const text = fill('eyJaaaaaaaa-');
    expect(quick(() => redact(text))).toBe(text);
    expect(redact('a eyJaaaaaaaa.bbbbbbbb.cccccccc b, eyJaaaaaaaa.short and x-eyJaaaaaaaa.eyJbbbbbbbb.cccccccc')).toBe('a jwt-*** b, eyJaaaaaaaa.short and x-jwt-***');
  });

  it('does not hold up the search for a limit per minute', () => {
    expect(quick(() => minuteLimit(fill('request too large on tokens per min ')))).toBeUndefined();
    expect(minuteLimit('Request too large for model `m` on tokens per minute (TPM): Limit 6000, Requested 16400')).toEqual({ tokens: 6000, outputOnly: false });
  });

  it('does not hold up the removal of the notes in a session', () => {
    const tag = /<(ide_[a-z_]+)>/g;
    const text = fill('<ide_a>');
    expect(quick(() => dropTags(text, tag))).toBe(text);
    expect(dropTags('1<ide_a>x</ide_a>2<ide_b>3<ide_a>y</ide_a>4</ide_a>', tag)).toBe('12<ide_b>34</ide_a>');
  });
});
