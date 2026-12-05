import { isMap, isScalar, parseDocument } from 'yaml';

export const LEVELS = ['public', 'internal', 'confidential', 'secret'] as const;
export type Level = (typeof LEVELS)[number];
export const CLEARANCES = ['public', 'internal', 'confidential'] as const;
export type Clearance = (typeof CLEARANCES)[number];

/** True when a note at `level` may be seen with `clearance`. `secret` is never cleared. */
export function allows(clearance: Clearance, level: Level): boolean {
  return level !== 'secret' && LEVELS.indexOf(level) <= LEVELS.indexOf(clearance);
}

/** True when `a` is strictly less protected than `b`. */
export function below(a: Level, b: Level): boolean {
  return LEVELS.indexOf(a) < LEVELS.indexOf(b);
}

export function parseClearance(value: string | undefined): Clearance {
  if (value === undefined) return 'internal';
  const clearance = CLEARANCES.find(candidate => candidate === value);
  if (!clearance) throw new Error('Invalid clearance');
  return clearance;
}

export type Frontmatter = { data: Record<string, unknown>; body: string; readable: boolean };

const FENCE = /^---[ \t]*$/;
const BREAK = /\r\n|\r|\n/g;
// JavaScript whitespace (which covers U+FEFF and U+00A0) and the zero-width characters.
const INVISIBLE = /[\s\u200B\u200C\u200D\u2060]/;
/** Removes invisible characters from both ends; a loop, since an edge regex backtracks on long lines. */
function strip(text: string): string {
  let start = 0, end = text.length;
  while (start < end && INVISIBLE.test(text[start]!)) start += 1;
  while (end > start && INVISIBLE.test(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

export function readFrontmatter(content: string): Frontmatter {
  // Ignore a BOM only while extracting metadata, never in returned/saved content.
  const markdown = content.startsWith('\uFEFF') ? content.slice(1) : content;
  // A lone carriage return ends a line in Obsidian, so it ends one here: a label Obsidian shows is a label read.
  const lines = markdown.split(BREAK);
  if (!FENCE.test(lines[0]!)) {
    // A fence hidden behind blank lines or invisible characters may hide a label: fail closed.
    for (const line of lines) {
      const text = strip(line);
      if (text) return { data: {}, body: markdown, readable: text !== '---' };
    }
    return { data: {}, body: markdown, readable: true };
  }
  const close = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (close < 0) return { data: {}, body: markdown, readable: false };
  // The body starts after the closing fence's own line break and keeps its line endings as they are.
  let body = '';
  let line = 0;
  for (const found of markdown.matchAll(BREAK)) {
    if (line++ < close) continue;
    body = markdown.slice(found.index + found[0].length);
    break;
  }
  try {
    // logLevel 'error' keeps every error and warning on the document and prints nothing.
    const document = parseDocument(lines.slice(1, close).join('\n'), { logLevel: 'error' });
    if (document.errors.length || document.warnings.length) return { data: {}, body, readable: false };
    // A block with nothing in it but blank lines and comments is empty. An explicit null is a value, and not a mapping.
    const top = document.contents;
    if (top === null) return { data: {}, body, readable: true };
    // Only a plain mapping with plain keys is read. A tagged collection (`!!omap`, `!!set`), a merge key or a key
    // that is itself a collection may show another YAML reader a label that is not found here.
    if (!isMap(top) || !top.items.every(pair => isScalar(pair.key) && pair.key.value !== '<<')) return { data: {}, body, readable: false };
    const parsed: unknown = document.toJS({ maxAliasCount: 50 });
    if (parsed !== null && typeof parsed === 'object' && Object.getPrototypeOf(parsed) === Object.prototype) return { data: parsed as Record<string, unknown>, body, readable: true };
  } catch { /* Unreadable metadata is preserved on writes and classified as secret. */ }
  return { data: {}, body, readable: false };
}

export function levelOf(frontmatter: Frontmatter): { level: Level; readable: boolean } {
  const unreadable = { level: 'secret' as const, readable: false };
  if (!frontmatter.readable) return unreadable;
  const keys = Object.keys(frontmatter.data).filter(key => strip(key).toLowerCase() === 'sensitivity');
  if (keys.length === 0) return { level: 'internal', readable: true };
  if (keys.length > 1) return unreadable;
  const value = frontmatter.data[keys[0]!];
  const level = typeof value === 'string' ? LEVELS.find(candidate => candidate === value.trim().toLowerCase()) : undefined;
  return level ? { level, readable: true } : unreadable;
}

export function classify(content: string): { level: Level; readable: boolean } {
  return levelOf(readFrontmatter(content));
}
