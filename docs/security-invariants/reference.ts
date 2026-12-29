// A deliberately small model of the authorization rules: in memory, no I/O, synthetic documents only.
// It exists so that each invariant has a test that fits on a screen. It is not the server.
import { createHash, timingSafeEqual } from 'node:crypto';

export const LEVELS = ['public', 'internal', 'confidential', 'secret'] as const;
export type Level = (typeof LEVELS)[number];
export const CLEARANCES = ['public', 'internal', 'confidential'] as const;
export type Clearance = (typeof CLEARANCES)[number];

const rank = (level: Level) => LEVELS.indexOf(level);
/** True when a note at `level` may be shown to `clearance`. No clearance reaches `secret`. */
export const allows = (clearance: Clearance, level: Level) => level !== 'secret' && rank(level) <= rank(clearance);
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/** Whether two tokens are the same, in a time that does not depend on where they first differ. */
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
/** At least 32 printable ASCII characters, none of which a URL or a header would change. */
const usable = (token: string) => /^[\x21-\x7e]{32,}$/.test(token) && !/[/?#%\\]/.test(token);

// Zero-width characters and the byte order mark, by code point: a fence hidden behind one may hide a label.
const INVISIBLE = new Set([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);
function firstVisible(content: string): string {
  let start = 0;
  while (start < content.length && (/\s/.test(content[start]!) || INVISIBLE.has(content.charCodeAt(start)))) start += 1;
  return content.slice(start);
}

// The one kind of metadata this model reads: lines of `word: plain text`, each key once. A quoted or escaped
// key, a nested value, a tag or an anchor may show another reader a label that is not found here, and a YAML
// reader rejects a repeated key, so such a block is not read.
const PLAIN = /^[A-Za-z][\w-]*:(?: +(?:[A-Za-z0-9][\w .,-]*)?)?$/;
const UNREADABLE = { level: 'secret', readable: false } as const;

/** The level of a content, and whether its label could be read. No label means internal. A label that cannot
 *  be read with certainty means secret. */
export function inspect(content: string): { level: Level; readable: boolean } {
  if (!content.startsWith('---\n')) return firstVisible(content).startsWith('---') ? UNREADABLE : { level: 'internal', readable: true };
  const end = content.indexOf('\n---\n', 3);
  if (end < 0) return UNREADABLE;
  const lines = content.slice(4, end).split('\n').filter(Boolean);
  if (!lines.every(line => PLAIN.test(line))) return UNREADABLE;
  if (new Set(lines.map(line => line.slice(0, line.indexOf(':')))).size !== lines.length) return UNREADABLE;
  const labels = lines.filter(line => /^sensitivity:/i.test(line));
  if (labels.length === 0) return { level: 'internal', readable: true };
  if (labels.length > 1) return UNREADABLE;
  const value = labels[0]!.slice(labels[0]!.indexOf(':') + 1).trim().toLowerCase();
  const level = LEVELS.find(candidate => candidate === value);
  return level ? { level, readable: true } : UNREADABLE;
}
export const classify = (content: string): Level => inspect(content).level;

type Version = { id: number; content: string };
/** What the server keeps beside a path: saved versions, and what it has seen there since they were saved. */
export type History = { versions: Version[]; next: number; removed: boolean; closed: Partial<Record<Level, number>> };

export class Vault {
  /** The files, as the owner's editor and the server both find them. */
  readonly files = new Map<string, string>();
  /** Server-side state. The owner's editor never touches it. */
  readonly history = new Map<string, History>();
  constructor(documents: Record<string, string> = {}) { for (const [path, content] of Object.entries(documents)) this.files.set(path, content); }
  /** The owner's own edit, outside the server: no history, no checks. */
  put(path: string, content: string) { this.files.set(path, content); }
  delete(path: string) { this.files.delete(path); }
}

export type Credential = { id: string; token: string; vault: string; clearance: Clearance };
export type Failure = 'unauthorized' | 'not_found' | 'conflict' | 'sensitivity_refused' | 'unavailable' | 'invalid';
export type Reply = { ok: true; value: any } | { ok: false; error: Failure };
export type Tool = 'peek' | 'search' | 'fetch' | 'history' | 'write' | 'remove' | 'restore';
export const TOOLS: readonly Tool[] = ['peek', 'search', 'fetch', 'history', 'write', 'remove', 'restore'];
export type AuditRecord = {
  seq: number; credential: string | null; vault: string | null; clearance: Clearance | null;
  tool: string; target: string | null; outcome: 'ok' | Failure; hidden?: true;
};
type Args = { path?: string; content?: string; expected_hash?: string; version?: number; query?: string; limit?: number; [extra: string]: unknown };
type Seen = { content: string; level: Level };
type Decision = { reply: Reply; hidden?: boolean; apply?: () => void };

const ok = (value: unknown): Reply => ({ ok: true, value });
const fail = (error: Failure): Reply => ({ ok: false, error });
/** Stands for any wait on the disk: other calls and the owner's editor run meanwhile. */
const io = () => new Promise<void>(resolve => setImmediate(resolve));
const validPath = (path: unknown): path is string =>
  typeof path === 'string' && /\.md$/.test(path) && !path.startsWith('/') && !path.split('/').some(part => part === '' || part.startsWith('.'));

export class Server {
  readonly audit: AuditRecord[] = [];
  /** Reads and refusals that could not be logged. Shown to the operator, never to a connection. */
  auditDropped = 0;
  /** Tests replace this to make the log fail. */
  appendAudit = (record: AuditRecord): void => { this.audit.push(record); };
  private seq = 0;
  private lock: Promise<unknown> = Promise.resolve();

  /** An invalid registry never yields a server. */
  constructor(private readonly registry: readonly Credential[], private readonly vaults: Readonly<Record<string, Vault>>) {
    const tokens = registry.map(credential => credential.token);
    const invalid = registry.some(credential => !usable(credential.token) || !CLEARANCES.includes(credential.clearance) || !Object.hasOwn(vaults, credential.vault));
    if (!registry.length || invalid || new Set(tokens).size !== tokens.length) throw new Error('Invalid registry');
  }

  /** Every call is authenticated by itself; the credential alone selects the vault and the clearance. */
  async call(token: string, tool: Tool, args: Args = {}): Promise<Reply> {
    const credential = this.registry.find(candidate => same(candidate.token, token));
    const target = typeof args.path === 'string' ? sha(args.path) : null;
    if (!credential) {
      this.record({ credential: null, vault: null, clearance: null, tool, target, outcome: 'unauthorized' }, false);
      return fail('unauthorized');
    }
    const vault = this.vaults[credential.vault]!;
    const entry = (decision: Decision) => ({ credential: credential.id, vault: credential.vault, clearance: credential.clearance, tool, target,
      outcome: decision.reply.ok ? 'ok' as const : decision.reply.error, ...(decision.hidden ? { hidden: true as const } : {}) });
    if (tool === 'write' || tool === 'remove' || tool === 'restore') {
      return this.serialized(async () => {
        await io();
        // From here to `apply` nothing waits, so the note that was checked is the note that is replaced.
        const decision = this.change(vault, credential.clearance, tool, args);
        // Decide, record, apply: a change that cannot be recorded does not happen. A refusal changes nothing, so
        // it keeps its reply and the missed record is counted, as for a read.
        const changes = Boolean(decision.apply);
        if (!this.record(entry(decision), changes) && changes) return fail('unavailable');
        decision.apply?.();
        return decision.reply;
      });
    }
    const decision = await this.read(vault, credential, tool, args);
    this.record(entry(decision), false);
    return decision.reply;
  }

  private record(entry: Omit<AuditRecord, 'seq'>, required: boolean): boolean {
    try { this.appendAudit({ seq: this.seq + 1, ...entry }); this.seq += 1; return true; }
    catch { if (!required) this.auditDropped += 1; return false; }
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work, work);
    this.lock = run.catch(() => undefined);
    return run;
  }

  /** One look at a path. The bytes classified are the bytes returned, and what was seen is written down. */
  private see(vault: Vault, path: string): Seen | undefined {
    const content = vault.files.get(path);
    if (content === undefined) return undefined;
    const { level, readable } = inspect(content);
    const kept = vault.history.get(path);
    if (kept) {
      kept.removed = false;
      // Only a label that can be read closes saved versions. A half-typed one hides the note while it lasts and
      // says nothing about what the note holds, so the versions are open again once the owner has repaired it.
      if (readable && level !== 'public') kept.closed[level] = Math.max(kept.closed[level] ?? 0, kept.next - 1);
    }
    return { content, level };
  }

  private async visible(vault: Vault, clearance: Clearance) {
    const notes: (Seen & { path: string })[] = [];
    for (const path of [...vault.files.keys()].sort()) {
      await io();
      const seen = this.see(vault, path);
      if (seen && allows(clearance, seen.level)) notes.push({ path, ...seen });
    }
    return notes;
  }

  /** Saved versions hold full content: newest first, stopping at the first one this clearance may not have. */
  private versions(vault: Vault, path: string, clearance: Clearance, current: Seen | undefined): Version[] {
    const kept = vault.history.get(path);
    if (!kept) return [];
    if (current ? !allows(clearance, current.level) : !kept.removed) return [];
    const cutoff = Math.max(0, ...LEVELS.filter(level => !allows(clearance, level)).map(level => kept.closed[level] ?? 0));
    const open: Version[] = [];
    for (const version of [...kept.versions].reverse()) {
      if (version.id <= cutoff || !allows(clearance, classify(version.content))) break;
      open.push(version);
    }
    return open;
  }

  private async read(vault: Vault, credential: Credential, tool: Tool, args: Args): Promise<Decision> {
    const { clearance } = credential;
    if (tool === 'peek') {
      const notes = await this.visible(vault, clearance);
      // A map, so that a folder named like a built-in property (`constructor`, `__proto__`) is counted like any other.
      const folders = new Map<string, number>();
      for (const note of notes) { const folder = note.path.includes('/') ? note.path.split('/')[0]! : '(root)'; folders.set(folder, (folders.get(folder) ?? 0) + 1); }
      return { reply: ok({ vault: credential.vault, clearance, noteCount: notes.length, folders: Object.fromEntries(folders) }) };
    }
    if (tool === 'search') {
      const terms = String(args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const limit = Number.isInteger(args.limit) && args.limit! > 0 ? args.limit! : 10;
      // Only visible notes are candidates, so ranking and the limit never depend on a hidden one.
      const hits = (await this.visible(vault, clearance))
        .filter(note => terms.length > 0 && terms.every(term => `${note.path}\n${note.content}`.toLowerCase().includes(term)))
        .map(note => ({ path: note.path, sensitivity: note.level, hash: sha(note.content), snippet: note.content.slice(0, 120),
          score: terms.filter(term => note.path.toLowerCase().includes(term)).length * 5 + terms.length }))
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      return { reply: ok({ results: hits.slice(0, limit) }) };
    }
    if (!validPath(args.path)) return { reply: fail('invalid') };
    await io();
    const seen = this.see(vault, args.path);
    const shown = seen && allows(clearance, seen.level) ? seen : undefined;
    if (tool === 'history') {
      return { reply: ok(this.versions(vault, args.path, clearance, seen).map(version => ({ version: version.id, hash: sha(version.content) }))), hidden: Boolean(seen && !shown) };
    }
    // A hidden note and a missing path get one and the same answer.
    if (!shown) return { reply: fail('not_found'), hidden: Boolean(seen) };
    return { reply: ok({ path: args.path, hash: sha(shown.content), sensitivity: shown.level, text: shown.content }) };
  }

  private change(vault: Vault, clearance: Clearance, tool: Tool, args: Args): Decision {
    const path = args.path;
    if (!validPath(path)) return { reply: fail('invalid') };
    const expected = args.expected_hash;
    if (tool === 'remove') {
      const old = this.see(vault, path);
      if (!old || !allows(clearance, old.level)) return { reply: fail('not_found'), hidden: Boolean(old) };
      if (sha(old.content) !== expected) return { reply: fail('conflict') };
      return { reply: ok({ path, removed: true }), apply: () => {
        const kept = this.kept(vault, path);
        kept.versions.push({ id: kept.next++, content: old.content });
        kept.removed = true;
        vault.files.delete(path);
      } };
    }
    let content = args.content;
    if (tool === 'restore') {
      const current = this.see(vault, path);
      // Only a version that `history` would list can be restored.
      const offered = this.versions(vault, path, clearance, current).find(version => version.id === args.version);
      if (!offered) return { reply: fail('not_found'), hidden: Boolean(current && !allows(clearance, current.level)) };
      content = offered.content;
    }
    if (typeof content !== 'string') return { reply: fail('invalid') };
    // Decided by the content and the clearance alone, before the path is looked at, so it says nothing about the path.
    const next = classify(content);
    if (!allows(clearance, next)) return { reply: fail('sensitivity_refused') };
    const old = this.see(vault, path);
    // With a hash this answers like a stale hash on a missing path. Without one it cannot look like a missing
    // path, which would create the note: the one accepted way to learn that a hidden path is taken.
    if (old && !allows(clearance, old.level)) return { reply: fail(expected !== undefined ? 'conflict' : 'unavailable'), hidden: true };
    if (expected !== undefined && (old ? sha(old.content) : '') !== expected) return { reply: fail('conflict') };
    // A label never goes down through the server.
    if (old && rank(next) < rank(old.level)) return { reply: fail('sensitivity_refused') };
    const written = content;
    return { reply: ok({ path, hash: sha(written), sensitivity: next }), apply: () => {
      const kept = this.kept(vault, path);
      if (old) kept.versions.push({ id: kept.next++, content: old.content });
      // Gone without a removal on record: nothing shows what the note last held, so what was saved stays closed.
      else if (!kept.removed) kept.closed.secret = kept.next - 1;
      kept.removed = false;
      vault.files.set(path, written);
      if (next !== 'public') kept.closed[next] = Math.max(kept.closed[next] ?? 0, kept.next - 1);
    } };
  }

  private kept(vault: Vault, path: string): History {
    let kept = vault.history.get(path);
    if (!kept) vault.history.set(path, kept = { versions: [], next: 1, removed: false, closed: {} });
    return kept;
  }
}
