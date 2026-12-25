// The rules of hooks/subagents.ts that need nothing from Claude Code: which subagents a worker can stand in for,
// what is never sent, and the words of the question. When in doubt the answer is no: a Claude subagent does the work.

export type Call = { prompt: string; description: string; subagent_type?: string; isolation?: string; agentId?: string; name?: string };

/** Agents without instructions of their own. A worker gets those of a reading agent, see readerInstructions. */
const PLAIN_KINDS = ['general-purpose', 'claude', 'Explore'];
const READS = /\b(review|audit|read|summar|find|explain|check|compare|analy[sz]e|trace|critique)/i;
/** Asked for a change, a file or a command. */
const ACTS = /\b(implement|fix|edit|modify|change|update|refactor|rewrite|commit|push|merge|create|install|delete|remove|rename|worktree|run|execute|build|git|npm|save)\b|\bwrite\b[^.\n;]{0,40}\b(code|file|tests?|patch|to)\b/i;
const WEB = /https?:|\b(browser|web|internet|online|url)\b/i;
/** A subagent does not see the conversation either, so a prompt seldom points at it. */
const CONVERSATION = /\b(as|we|i|you) (discussed|agreed|decided|talked)\b|\b(this|our) conversation\b/i;
/** Work that has to look for its files. A worker gets the named ones only. */
const EVERYWHERE = /\b(codebase|(whole|entire) (project|repo(sitory)?|code|app|source|folder)|everywhere|callers|usages of|all (the )?(files|places)|search (for|the|in|through|all))\b/i;
/** "Suggest a fix" and "how to fix it" ask for words, not for a change. */
const NAMED_CHANGE = /\b(a|an|any|each|the|suggest(ed)?|proposed?|recommend(ed)?|possible|concrete|how to|what to|would) (fix|change|edit|update|refactor|build|commit|merge|run)\b/gi;

const LOOKS = ['Read', 'Grep', 'Glob', 'LS'];

/** The instructions of an agent of the project, from its file, when its tools only let it look at files. */
export function readerInstructions(kind: string, file: string): string | undefined {
  const [, head, body] = /^---\r?\n([^]*?)\r?\n---\r?\n([^]*)$/.exec(file) ?? [];
  const field = (name: string) => new RegExp(`^${name}:[ \\t]*(.+?)[ \\t]*\\r?$`, 'm').exec(head ?? '')?.[1];
  const tools = field('tools')?.replace(/[[\]"']/g, '').split(',').map((t) => t.trim());
  return field('name') === kind && tools?.every((t) => LOOKS.includes(t)) ? body!.trim() : undefined;
}

/**
 * Whether a worker that sees only the prompt and the files it names could do this. An agent that can only look at
 * files (`isReader`) may speak of edits and commands, since it cannot do them.
 */
export function suits(e: Call, isReader = false): boolean {
  if (e.agentId || e.isolation || e.name) return false;
  if (!isReader && !PLAIN_KINDS.includes(e.subagent_type ?? 'general-purpose')) return false;
  // "do not edit anything" is no request to edit
  const asked = e.prompt.replace(/\b(do not|don't|never|no|without|not)\b[^.\n;]{0,120}/gi, ' ').replace(NAMED_CHANGE, ' ');
  if (EVERYWHERE.test(asked) || CONVERSATION.test(e.prompt)) return false;
  if (isReader) return true;
  return !ACTS.test(asked) && !WEB.test(asked) && READS.test(`${e.description} ${asked}`);
}

/**
 * What can lead out of the project, wherever it stands in the text: a home folder, a drive, a path from the root or of
 * another computer, an address, a variable and a step up. It is looked for before the names are, so that a space, a
 * quote or a name without an ending cannot hide it.
 */
const OUTSIDE = [
  /~([\w.-]*\/|[A-Za-z]|(?!\w))/,
  /(?<![A-Za-z])[A-Za-z]:\/|(?<![\w./-])[A-Za-z]:[\w.]/,
  /(?<![\w.*@\])])\/(?=\S)/,
  /\bfile:(?=\S)/i,
  /\$[A-Za-z_{(]|%\w/,
  /(?<![\w.])\.\.(?![\w.])/,
];
/** Files that have no ending. A name with a slash or an ending is recognised without this list. */
const NO_ENDING = /^((docker|container|make|gem|rake|proc|jenkins|vagrant|just|brew|pod|fast|pip|caddy|guard|cmake)file|gradlew|mvnw|README|LICEN[SC]E|CHANGELOG|CONTRIBUTING|CODEOWNERS|COPYING|NOTICE|AUTHORS|VERSION|BUILD|WORKSPACE)$/;
/** Words that look like names of files, and versions. */
const WORDS = /^(and\/or|either\/or|read\/write|yes\/no|true\/false|pass\/fail|on\/off|n\/a|w\/o|i\/o|tcp\/ip|ci\/cd|e\.g|i\.e|(node|next|nuxt|vue|express)\.js|v?\d+(\.(\d+|x))*[\w-]*)$/i;

const isName = (word: string) => !WORDS.test(word) && (/[^/]\/|\.\w+$/.test(word) || NO_ENDING.test(word) || NO_ENDING.test(word.toLowerCase()));
/** A word without the marks around it: an @ before a name, a full stop, stars, and the line it speaks of. */
const bare = (word: string) => word.replace(/^[*:]+/, '').replace(/^@(?=\w)/, '').replace(/[*.:!?]+$/, '').replace(/(:\d+(-\d+)?)+$|#L?\d+(-L?\d+)?$/, '').replace(/^(\.\/)+/, '');

/**
 * The files a prompt names, relative to the project, and whether anything in it leads outside. What only may be the
 * name of a file is in the list as well: it is not found then, and the work stays with Claude.
 */
export function namedFiles(prompt: string, project: string): { inside: string[]; outside: boolean } {
  const slashes = (s: string) => s.replace(/\\/g, '/');
  const root = `${slashes(project).replace(/\/$/, '')}/`;
  // names of files under the project become relative, also when a folder on the way has a space in its name
  const text = slashes(prompt).split(root).reduce((before, after) => `${before}${/[\w./~:$%@-]$/.test(before) ? root : './'}${after}`);
  const words = (s: string) => s.split(/[\s,;()[\]{}<>|="'`“”‘’«»…–—]+/);
  const names = [...text.matchAll(/(?<!\w)["'`“‘«]([^"'`“”‘’«»\n]{1,300})["'`”’»]|[^"'`“”‘’«»]+|["'`“”‘’«»]/g)]
    // a name in quotes can have a space or a bracket in it
    .flatMap(([all, quoted]) => (quoted && /\.\w+$/.test(quoted) ? [quoted] : words(quoted ?? all)));
  return { inside: [...new Set(names.map(bare).filter(isName))], outside: OUTSIDE.some((r) => r.test(text)) };
}

const KEY = /-----BEGIN [A-Z ]*PRIVATE KEY|\bsk-[\w-]{16,}|\bAKIA[A-Z0-9]{16}\b|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{30,}/;
const MARKED = /\bconfidential\b|\bunder nda\b|\binternal use only\b|\bdo not (share|distribute)\b/i;
const SECRET = /(?<![a-z])(secrets?|credentials?|passwords?|passwd|passphrase|nda|(api|private|access|auth)[ _-]?(keys?|tokens?))(?![a-z])|\.env\b|\.(pem|key|pfx|p12|kdbx)\b|\.(npmrc|yarnrc|netrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg)\b|\.(ssh|aws|gnupg|kube|docker)[\\/]|\bid_(rsa|dsa|ecdsa|ed25519)\b/i;

/** Whether a request speaks of secrets or confidential work, so that it stays with Claude. */
export const isConfidential = (request: string): boolean => KEY.test(request) || MARKED.test(request) || SECRET.test(request);

/** Whether a file holds a key or is marked confidential. Code that only handles passwords is no secret. */
export const hasSecret = (content: string): boolean => KEY.test(content) || MARKED.test(content);

/** Everyone the task could go to, from the answer of route_preview; empty when no account is ready. */
export const readyLine = (preview: string): string[] => /^ {2}may go to: (.+)$/m.exec(preview)?.[1]?.split('; ') ?? [];

const LOCAL = 'a model on this computer';
const listed = (words: string[], last: string) => (words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} ${last} ${words.at(-1)}`);

export function question(a: { title: string; files: string[]; names: string[]; used?: number }): string {
  const plain = a.title.replace(/\s+/g, ' ').replace(/"/g, "'");
  const title = plain.length > 80 ? `${plain.slice(0, 80)}…` : plain;
  const more = a.files.length - 3;
  const files = a.files.length === 1 ? `the file ${a.files[0]}` : `${a.files.length} files (${more > 0 ? `${a.files.slice(0, 3).join(', ')} and ${more} more` : a.files.join(', ')})`;
  const where = a.names.every((n) => n === LOCAL)
    ? 'Nothing leaves this computer: a local model does it.'
    : `The request and ${files} then leave this computer and go to ${listed(a.names, 'or')}.${a.names.some((n) => /\bCLI\b/.test(n)) ? ' A CLI program can also open other files on this computer.' : ''}`;
  const left = a.used === undefined ? '' : ` ${Math.round(100 - a.used)}% of your Claude limit is left.`;
  return `Let your other AI accounts do "${title}" instead of a Claude subagent? ${where}${left} Send it?`;
}
