import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { readsOnly } from '../hooks/nudge.mjs';

describe('commands that only look like reading', () => {
  it.each(['sed -Ei s/a/b/ f.txt', "sed -nEi 's/a/b/p' f.txt", 'sed -I .bak s/a/b/ f.txt', 'sort -Ro out.txt in.txt', 'sort -uRo out.txt in.txt', 'tree -o list.txt', 'tree -ao list.txt'])('counts %s as work', (command) => {
    expect(readsOnly(command)).toBe(false);
  });

  it.each(["sed -nE '1,5p' f.txt", 'sort -R in.txt', 'sort -k2 -rn in.txt', 'Get-ChildItem | Sort -Property Length', 'tree -L 2 src', 'tree --noreport -I node_modules'])('counts %s as reading', (command) => {
    expect(readsOnly(command)).toBe(true);
  });
});
