// The faults planted in the two review tasks. Each `from` occurs once in the pinned file and is replaced by `to`.
// The places are at least twelve lines apart, so that one reported line can match only one fault.

export const SEATS = [
  { file: 'src/seats.ts', from: "if (fs.readFileSync(lock, 'utf8') === mark) remove(lock);", to: 'remove(lock);', why: 'removes a lock that now belongs to another process' },
  { file: 'src/seats.ts', from: 'if (Date.now() - fs.statSync(lock).mtimeMs > 2000) remove(lock);', to: 'remove(lock);', why: 'can remove a fresh lock that replaced the old one' },
  { file: 'src/seats.ts', from: 'if (taken >= limit) return undefined;', to: 'if (taken > limit) return undefined;', why: 'lets one job more than the limit run' },
  { file: 'src/agreement.ts', from: 'worst = Math.max(worst, d);', to: 'worst = d;', why: 'returns the last distance, not the largest' },
  { file: 'src/agreement.ts', from: 'pairs.sort((x, y) => x.d - y.d ||', to: 'pairs.sort((x, y) => y.d - x.d ||', why: 'matches the farthest pairs first' },
  { file: 'src/agreement.ts', from: "j.structured?.status !== 'valid' || j.verdict === 'rejected' || j.retriedAs", to: "j.structured?.status !== 'valid' || j.retriedAs", why: 'counts answers that were rejected' },
];

export const VERIFY = [
  { file: 'src/schema.ts', from: "const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));", to: "const end = Math.min(text.lastIndexOf('}'), text.lastIndexOf(']'));", why: 'cuts the JSON at the wrong bracket' },
  { file: 'src/schema.ts', from: "typeof e.v === 'number' && !Number.isFinite(e.v)", to: "typeof e.v === 'number' && Number.isNaN(e.v)", why: 'never finds an infinite number' },
  { file: 'src/verify.ts', from: 'c === n || c.startsWith(`${n}/`)', to: 'c === n || c.startsWith(n)', why: 'a folder also covers others that begin with its name' },
  { file: 'src/verify.ts', from: 'return found && path.isAbsolute(found.file) ? found : undefined;', to: 'return found;', why: "accepts a program from the worker's own folder" },
  { file: 'src/verify.ts', from: "let text = redact(stripTerminalCodes(r.output ?? ''));", to: "let text = stripTerminalCodes(r.output ?? '');", why: 'keys in the output are no longer hidden' },
  { file: 'src/verify.ts', from: "status: code === 0 ? 'passed' : 'failed'", to: "status: code ? 'failed' : 'passed'", why: 'a test ended by a signal counts as passed' },
];
