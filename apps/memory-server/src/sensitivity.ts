import { parse as parseYaml } from 'yaml';

export const LEVELS = ['public', 'internal', 'confidential', 'secret'] as const;
export type Level = (typeof LEVELS)[number];
export const CLEARANCES = ['public', 'internal', 'confidential'] as const;
export type Clearance = (typeof CLEARANCES)[number];

/** True when a note at `level` may be seen with `clearance`. `secret` is never cleared. */
export function allows(clearance: Clearance, level: Level): boolean {
  return LEVELS.indexOf(level) <= LEVELS.indexOf(clearance);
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

export function readFrontmatter(content: string): Frontmatter {
  // Ignore a BOM only while extracting metadata, never in returned/saved content.
  const markdown = content.startsWith('﻿') ? content.slice(1) : content;
  const lines = markdown.split('\n');
  const line = (index: number): string => lines[index]!.replace(/\r$/, '');
  // The opener must be a complete first line; a lone fence at end of input is not frontmatter.
  if (lines.length < 2 || !FENCE.test(line(0))) return { data: {}, body: markdown, readable: true };
  let close = 1;
  while (close < lines.length && !FENCE.test(line(close))) close += 1;
  if (close >= lines.length) return { data: {}, body: markdown, readable: false };
  const body = lines.slice(close + 1).join('\n');
  try {
    const parsed: unknown = parseYaml(lines.slice(1, close).map((_, i) => line(i + 1)).join('\n'), { maxAliasCount: 50 });
    if (parsed === null || parsed === undefined) return { data: {}, body, readable: true };
    if (typeof parsed === 'object' && !Array.isArray(parsed)) return { data: parsed as Record<string, unknown>, body, readable: true };
  } catch { /* Unreadable metadata is preserved on writes and classified as secret. */ }
  return { data: {}, body, readable: false };
}

export function levelOf(frontmatter: Frontmatter): { level: Level; readable: boolean } {
  const unreadable = { level: 'secret' as const, readable: false };
  if (!frontmatter.readable) return unreadable;
  const keys = Object.keys(frontmatter.data).filter(key => key.toLowerCase() === 'sensitivity');
  if (keys.length === 0) return { level: 'internal', readable: true };
  if (keys.length > 1) return unreadable;
  const value = frontmatter.data[keys[0]!];
  const level = typeof value === 'string' ? LEVELS.find(candidate => candidate === value.trim().toLowerCase()) : undefined;
  return level ? { level, readable: true } : unreadable;
}

export function classify(content: string): { level: Level; readable: boolean } {
  return levelOf(readFrontmatter(content));
}
