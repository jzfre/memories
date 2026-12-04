import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { markdownLinks, markdownTitle } from './markdown.js';
import { allows, below, classify, levelOf, LEVELS, readFrontmatter, type Clearance, type Level } from './sensitivity.js';

export type Note = {
  path: string;
  title: string;
  content: string;
  hash: string;
  modifiedAt: number;
  tags: string[];
  aliases: string[];
  links: string[];
  sensitivity: Level;
};
export type SearchHit = Omit<Note, 'content'> & { snippet: string; score: number };
export type HistoryEntry = { version: string; hash: string; createdAt: number };
type SavedVersion = HistoryEntry & { path: string; content: string };

export class VaultError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY_BYTES = MAX_NOTE_BYTES * 6 + 1024;
const VERSION_PATTERN = /^\d+-[a-f0-9-]{36}$/;
// Beside a path's saved versions the server keeps what it has seen at that path since they were saved.
// closed[L] = N: versions with a stamp up to N are closed to every clearance below L, because the path
// was seen at level L after they were saved. removed: an MCP removal took the note away, so its absence
// is accounted for. newest: the highest stamp given out, so stamps only go up whatever the clock does.
const SEAL_FILE = 'seal.json';
const MAX_SEAL_BYTES = 1024;
const sealStamp = z.number().int().nonnegative().refine(Number.isSafeInteger);
const sealSchema = z.object({ newest: sealStamp, removed: z.boolean(),
  closed: z.object({ internal: sealStamp.optional(), confidential: sealStamp.optional(), secret: sealStamp.optional() }).strict() }).strict();
type Seal = z.infer<typeof sealSchema>;
type Sealing = keyof Seal['closed'];
/** The level at which seeing this content closes saved versions: a label that can be read and is above `public`. */
function sealing(content: string): Sealing | undefined {
  const { level, readable } = classify(content);
  return readable && level !== 'public' ? level : undefined;
}
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const hash = (content: string): string => createHash('sha256').update(content).digest('hex');
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const hasCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

function notePath(input: string): string {
  if (!input || isAbsolute(input) || /^[A-Za-z]:/.test(input) || input.includes('\\') || CONTROL.test(input)) {
    throw new VaultError('INVALID_PATH', 'Use a vault-relative Markdown path.');
  }
  const segments = input.split('/').filter(Boolean);
  if (segments.some(part => part.startsWith('.')) || !/\.md$/i.test(segments.at(-1) ?? '')) {
    throw new VaultError('INVALID_PATH', 'Only visible Markdown files inside the vault are accessible.');
  }
  return segments.join('/');
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

// Resolve existing parents before creating anything: a state-directory alias may point into the vault.
async function prospectiveRealPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return join(await prospectiveRealPath(dirname(path)), basename(path));
  }
}

export async function checkedPath(base: string, path: string, createParents = false, directory = false): Promise<string> {
  try {
    const baseInfo = await lstat(base);
    if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) {
      throw new VaultError('UNSAFE_PATH', 'The root path is not a regular directory.');
    }
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  const parts = path.split('/');
  let current = base;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    const needsDirectory = i < parts.length - 1 || directory;
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || (needsDirectory ? !info.isDirectory() : !info.isFile())) {
        throw new VaultError('UNSAFE_PATH', 'Symlinks and non-regular files are not accessible.');
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      if (createParents && needsDirectory) {
        try { await mkdir(current, { mode: 0o700 }); }
        catch (mkdirError) { if (!hasCode(mkdirError, 'EEXIST')) throw mkdirError; }
        const info = await lstat(current);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw new VaultError('UNSAFE_PATH', 'The parent path is not a regular directory.');
        }
      }
    }
  }
  return current;
}

const notFound = () => new VaultError('NOT_FOUND', 'The note or version does not exist.');
// Conditions of one file. Anything else (no file descriptors left, a failing disk) is a fault of the whole
// scan and must stay loud, or a broken host would look like an empty vault.
const unreadableFile = (error: unknown): boolean => error instanceof VaultError ||
  ['ERR_ENCODING_INVALID_ENCODED_DATA', 'EACCES', 'EPERM'].some(code => hasCode(error, code));

export async function readBounded(path: string, limit: number): Promise<{ content: string; modifiedAt: number }> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (hasCode(error, 'ENOENT')) throw notFound();
    if (hasCode(error, 'ELOOP')) throw new VaultError('UNSAFE_PATH', 'Symlinks are not accessible.');
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new VaultError('UNSAFE_PATH', 'Only regular files are accessible.');
    if (info.size > limit) throw new VaultError('NOTE_TOO_LARGE', 'The note exceeds the size limit.');
    let buffer = Buffer.alloc(Math.min(limit + 1, Math.max(info.size + 1, 8192)));
    let length = 0;
    while (length <= limit) {
      if (length === buffer.length) {
        const expanded = Buffer.alloc(Math.min(limit + 1, buffer.length * 2));
        buffer.copy(expanded);
        buffer = expanded;
      }
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new VaultError('NOTE_TOO_LARGE', 'The note exceeds the size limit.');
    // A UTF-8 BOM is part of the file bytes: retain it for hashes and recovery.
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
    return { content, modifiedAt: info.mtimeMs };
  } finally { await handle.close(); }
}

function strings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return [...new Set(values.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean))];
}

function noteFrom(path: string, content: string, modifiedAt: number): Note {
  const frontmatter = readFrontmatter(content);
  const { data, body } = frontmatter;
  const title = typeof data.title === 'string' && data.title.trim()
    ? data.title.trim() : markdownTitle(body) ?? basename(path, '.md');
  const links = new Set<string>();
  const addLink = (raw: string): void => {
    let target = raw.split('|')[0]!.split('#')[0]!.trim();
    if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) return;
    try { target = decodeURIComponent(target); } catch { /* A literal percent is legal in a filename. */ }
    if (/\.[a-z0-9]+$/i.test(target) && !/\.md$/i.test(target)) return;
    links.add(target);
  };
  for (const target of markdownLinks(body)) addLink(target);
  return { path, title, content, hash: hash(content), modifiedAt,
    tags: strings(data.tags ?? data.tag), aliases: strings(data.aliases ?? data.alias), links: [...links],
    sensitivity: levelOf(frontmatter).level };
}

export class VaultStore {
  public readonly root: string;
  public readonly stateDir: string;
  private roots?: Promise<{ vault: string; state: string }>;
  private mutations: Promise<unknown> = Promise.resolve();

  constructor(root: string, stateDir: string) {
    this.root = resolve(root);
    this.stateDir = resolve(stateDir);
  }

  private ready(): Promise<{ vault: string; state: string }> {
    return this.roots ??= (async () => {
      const rootInfo = await lstat(this.root);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
        throw new VaultError('UNSAFE_PATH', 'The vault root must be a regular directory.');
      }
      const vault = await realpath(this.root);
      const state = await prospectiveRealPath(this.stateDir);
      if (inside(this.root, this.stateDir) || inside(this.stateDir, this.root) || inside(vault, state) || inside(state, vault)) {
        throw new VaultError('INVALID_STATE_DIR', 'History and runtime state must not overlap the synced vault.');
      }
      await mkdir(state, { recursive: true, mode: 0o700 });
      return { vault, state };
    })();
  }

  // Maintenance uses the same validated private directory as history.
  async runtimeDirectory(): Promise<string> {
    const { state } = await this.ready();
    return checkedPath(state, '', false, true);
  }

  private serialized<T>(action: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(async () => {
      const release = await this.acquireWriteLock();
      try { return await action(); }
      finally { await release(); }
    });
    this.mutations = next.catch(() => undefined);
    return next;
  }

  // All MCP processes must share stateDir. A PID-owned directory lock serializes their
  // read/check/backup/rename transaction; an instance-local queue alone cannot do that.
  private async acquireWriteLock(): Promise<() => Promise<void>> {
    const { state } = await this.ready();
    await checkedPath(state, '', false, true);
    const dir = join(state, 'write.lock');
    const owner = `${process.pid}-${randomUUID()}.owner`;
    const marker = join(dir, owner);
    const deadline = Date.now() + 15_000;
    const clear = async (): Promise<void> => {
      await unlink(marker).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; });
      await rmdir(dir).catch(error => {
        if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error;
      });
    };
    while (Date.now() < deadline) {
      let acquired = false;
      try { await mkdir(dir, { mode: 0o700 }); acquired = true; }
      catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
      if (acquired) {
        try {
          const before = await lstat(dir);
          if (!before.isDirectory() || before.isSymbolicLink()) throw new VaultError('UNSAFE_PATH', 'Unsafe write lock.');
          const handle = await open(marker, 'wx', 0o600);
          await handle.close();
          const after = await lstat(dir);
          const owners = await readdir(dir);
          // A dead-owner cleanup may remove an empty lock during the claim window.
          // Never enter if our directory was replaced or another claimant is present.
          if (before.dev === after.dev && before.ino === after.ino && owners.length === 1 && owners[0] === owner) return clear;
          await clear();
        } catch (error) {
          await clear();
          if (!hasCode(error, 'ENOENT') && !hasCode(error, 'EEXIST')) throw error;
        }
      } else {
        try {
          await checkedPath(state, 'write.lock', false, true);
          const owners = await readdir(dir);
          const match = owners.length === 1 ? /^([1-9]\d*)-[a-f0-9-]{36}\.owner$/.exec(owners[0]!) : null;
          if (match) {
            let dead = false;
            try { process.kill(Number(match[1]), 0); }
            catch (error) { dead = hasCode(error, 'ESRCH'); }
            if (dead) {
              // The unique filename prevents one reaper from deleting a new owner's
              // marker. Non-recursive rmdir cannot remove an already-owned new lock.
              await unlink(join(dir, owners[0]!)).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; });
              await rmdir(dir).catch(error => {
                if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error;
              });
            }
          }
          // Ownerless or unrecognizable locks fail closed after the bounded wait:
          // they may belong to a live process paused before writing its marker.
        } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
      }
      await delay(25);
    }
    throw new VaultError('VAULT_BUSY', 'Another process owns the vault write lock. Retry after it finishes; an ownerless lock requires operator inspection.');
  }

  /** Every note that can be read, and the paths of the files that cannot (too large, not UTF-8, not a regular file, an unusable name). */
  async scan(): Promise<{ notes: Note[]; unreadable: string[] }> {
    const { notes, failed } = await this.walk();
    return { notes, unreadable: failed.map(failure => failure.path) };
  }

  /** For a connection, a file that cannot be read is left out. Without a clearance this is the strict operator listing, which fails on one. */
  async list(clearance?: Clearance): Promise<Note[]> {
    const { notes, failed } = await this.walk();
    if (clearance !== undefined) return notes.filter(note => allows(clearance, note.sensitivity));
    if (failed.length) throw failed[0]!.error;
    return notes;
  }

  private async walk(): Promise<{ notes: Note[]; failed: { path: string; error: unknown }[] }> {
    const { vault } = await this.ready();
    const notes: Note[] = [];
    const failed: { path: string; error: unknown }[] = [];
    const visit = async (prefix: string): Promise<void> => {
      const folder = await checkedPath(vault, prefix, false, true);
      const entries = await readdir(folder, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || CONTROL.test(entry.name) || entry.isSymbolicLink()) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          try { notes.push(await this.read(path)); }
          catch (error) {
            if (hasCode(error, 'NOT_FOUND')) continue; // gone since the folder was read
            if (!unreadableFile(error)) throw error;
            failed.push({ path, error });
          }
        }
      }
    };
    await visit('');
    await this.witness(notes);
    return { notes, failed };
  }

  async read(input: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    const { vault } = await this.ready();
    if (clearance === undefined) return this.readNote(vault, path);
    // A scoped read answers one way for everything that is missing, unreadable or above the clearance.
    const note = await this.readNote(vault, path).catch(() => undefined);
    if (!note || !allows(clearance, note.sensitivity)) throw notFound();
    return note;
  }

  private async readNote(vault: string, path: string): Promise<Note> {
    const file = await checkedPath(vault, path);
    const { content, modifiedAt } = await readBounded(file, MAX_NOTE_BYTES);
    return noteFrom(path, content, modifiedAt);
  }

  async search(query: string, limit = 20, clearance?: Clearance): Promise<SearchHit[]> {
    const terms = [...new Set(fold(query).match(/[\p{L}\p{N}]+/gu) ?? [])];
    if (!terms.length || !Number.isFinite(limit) || limit < 1) return [];
    const hits: SearchHit[] = [];
    for (const note of await this.list(clearance)) {
      const fields: [string, number][] = [[fold(note.title), 10], [fold(note.aliases.join(' ')), 8],
        [fold(note.path), 6], [fold(note.tags.join(' ')), 4], [fold(note.content), 1]];
      if (!terms.every(term => fields.some(([text]) => text.includes(term)))) continue;
      const score = terms.reduce((sum, term) => sum + fields.reduce((n, [text, weight]) => n + (text.includes(term) ? weight : 0), 0), 0);
      const first = Math.min(...terms.map(term => fold(note.content).indexOf(term)).filter(n => n >= 0));
      const start = Number.isFinite(first) ? Math.max(0, first - 80) : 0;
      const snippet = `${start ? '…' : ''}${note.content.slice(start, start + 340)}${note.content.length > start + 340 ? '…' : ''}`;
      const { content: _content, ...metadata } = note;
      hits.push({ ...metadata, snippet, score });
    }
    return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, Math.min(100, Math.floor(limit)));
  }

  async write(input: string, content: string, expectedHash?: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) throw new VaultError('NOTE_TOO_LARGE', 'The note exceeds 2 MiB.');
    return this.serialized(() => this.writeUnlocked(path, content, expectedHash, clearance));
  }

  private async current(path: string): Promise<Note | undefined> {
    try { return await this.read(path); }
    catch (error) { if (hasCode(error, 'NOT_FOUND')) return undefined; throw error; }
  }

  private staleWrite(): VaultError {
    return new VaultError('STALE_WRITE', 'The note changed since it was read. Read it again before writing.');
  }

  private checkExpected(current: Note | undefined, expectedHash?: string): void {
    if (expectedHash !== undefined && (current?.hash ?? '') !== expectedHash) throw this.staleWrite();
  }

  private async writeUnlocked(path: string, content: string, expectedHash?: string, clearance?: Clearance): Promise<Note> {
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) throw new VaultError('NOTE_TOO_LARGE', 'The note exceeds 2 MiB.');
    const refused = () => new VaultError('SENSITIVITY_REFUSED', 'The sensitivity label cannot be lowered, set above this connection’s clearance, or left unreadable.');
    // Decided by the content and the clearance alone, before the path is looked at, so it reveals nothing about the path.
    const next = classify(content).level;
    if (clearance !== undefined && !allows(clearance, next)) throw refused();
    let old: Note | undefined;
    let hidden = false;
    try { old = await this.current(path); }
    catch (error) {
      if (clearance === undefined) throw error;
      hidden = true; // exists but cannot be read and classified
    }
    if (clearance !== undefined && old && !allows(clearance, old.sensitivity)) hidden = true;
    if (hidden) {
      // A hash-carrying write answers like a hash mismatch on a missing path, so it reveals nothing.
      // A blind overwrite cannot look like a missing path (that would create the note), so it is refused.
      if (expectedHash !== undefined) throw this.staleWrite();
      throw new VaultError('UNAVAILABLE_PATH', 'The operation could not be completed.');
    }
    this.checkExpected(old, expectedHash);
    if (clearance !== undefined && old && below(next, old.sensitivity)) throw refused();
    const { vault } = await this.ready();
    const file = await checkedPath(vault, path, true);
    if (old) await this.backup(old);
    else await this.closeUnaccounted(path);
    const temp = join(dirname(file), `.memories-${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      await checkedPath(vault, path);
      // Also catch external writes while the backup and temporary file were being saved.
      this.checkExpected(await this.current(path), old?.hash ?? '');
      await rename(temp, file);
    } finally { await unlink(temp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; }); }
    const written = await this.read(path);
    // The note is in place: a label raised by this write closes the saved versions exactly as seeing it in a scan
    // would, and a removal no longer accounts for an absence. The write is done, so a failure is left to the next scan.
    await this.recordSeen(path, sealing(content)).catch(() => undefined);
    return written;
  }

  async remove(input: string, expectedHash?: string, clearance?: Clearance): Promise<void> {
    const path = notePath(input);
    return this.serialized(async () => {
      const old = await this.read(path, clearance);
      this.checkExpected(old, expectedHash);
      await this.backup(old);
      const { vault } = await this.ready();
      const file = await checkedPath(vault, path);
      this.checkExpected(await this.current(path), old.hash);
      await unlink(file);
      // Recorded only after the note is gone: a crash in between leaves the absence unaccounted for, which closes the history.
      const found = await this.sealOf(path);
      if (found) await this.saveSeal(path, { ...found.seal, removed: true });
    });
  }

  private async historyDirectory(path: string, create = false): Promise<string> {
    const { state } = await this.ready();
    return checkedPath(state, `history/${hash(path)}`, create, true);
  }

  private async saveJson(dir: string, name: string, value: unknown): Promise<void> {
    const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      try { await handle.writeFile(JSON.stringify(value), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp, join(dir, name));
    }
    finally { await unlink(temp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; }); }
  }

  private async backup(note: Note): Promise<void> {
    const dir = await this.historyDirectory(note.path, true);
    const { seal } = (await this.sealOf(note.path))!;
    const createdAt = Math.max(Date.now(), seal.newest + 1);
    const level = sealing(note.content);
    // The record is saved before the version: after a crash it may run ahead of the versions, never behind them.
    await this.saveSeal(note.path, { newest: createdAt, removed: false, closed: level ? { ...seal.closed, [level]: createdAt } : seal.closed });
    const version = `${createdAt}-${randomUUID()}`;
    const saved: SavedVersion = { path: note.path, content: note.content, hash: note.hash, version, createdAt };
    await this.saveJson(dir, `${version}.json`, saved);
  }

  private async loadSeal(path: string): Promise<Seal | undefined> {
    const dir = await this.historyDirectory(path);
    let content: string;
    try { content = (await readBounded(await checkedPath(dir, SEAL_FILE), MAX_SEAL_BYTES)).content; }
    catch (error) { if (hasCode(error, 'NOT_FOUND')) return undefined; throw error; }
    try { return sealSchema.parse(JSON.parse(content)); }
    catch { throw new VaultError('INVALID_SEAL', 'The history record cannot be read.'); }
  }

  private async saveSeal(path: string, seal: Seal): Promise<void> {
    await this.saveJson(await this.historyDirectory(path, true), SEAL_FILE, seal);
  }

  /** Stamps of the saved versions, or undefined when the path has no history directory. */
  private async stamps(path: string): Promise<number[] | undefined> {
    let files: string[];
    try { files = await readdir(await this.historyDirectory(path)); }
    catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
    return files.filter(file => file.endsWith('.json') && VERSION_PATTERN.test(file.slice(0, -5)))
      .map(file => Number(file.slice(0, file.indexOf('-')))).filter(Number.isSafeInteger);
  }

  // With the write lock held. Undefined when the path has no saved versions and so nothing to record.
  private async sealOf(path: string): Promise<{ seal: Seal; unsaved: boolean } | undefined> {
    let damaged = false;
    try {
      const seal = await this.loadSeal(path);
      if (seal) return { seal, unsaved: false };
    } catch (error) {
      if (!hasCode(error, 'INVALID_SEAL')) throw error;
      damaged = true;
    }
    const stamps = await this.stamps(path);
    if (!stamps) return undefined;
    const newest = stamps.reduce((highest, stamp) => Math.max(highest, stamp), 0);
    // Versions without a record were saved by an earlier build and stay as open as their labels allow.
    // A record that cannot be read closes them all: nothing else is safe to assume.
    return { seal: { newest, removed: false, closed: damaged ? { secret: newest } : {} }, unsaved: true };
  }

  // With the write lock held: the note at this path was seen, with a label that closes at `level` (if any).
  private async recordSeen(path: string, level: Sealing | undefined): Promise<void> {
    const found = await this.sealOf(path);
    if (!found) return;
    const { seal, unsaved } = found;
    const close = level !== undefined && (seal.closed[level] ?? -1) < seal.newest;
    // A removal accounts for an absence only until the note is seen in place again.
    const back = seal.removed && await this.current(path).then(note => note !== undefined, () => true);
    if (!unsaved && !close && !back) return;
    await this.saveSeal(path, { newest: seal.newest, removed: seal.removed && !back,
      closed: close ? { ...seal.closed, [level]: seal.newest } : seal.closed });
  }

  // With the write lock held: a note is about to be created where saved versions exist. An MCP removal
  // accounts for the gap. Otherwise the note left outside MCP, nothing shows what it last held, and every
  // saved version is closed for good, before the new note can make the path look ordinary again.
  private async closeUnaccounted(path: string): Promise<void> {
    const found = await this.sealOf(path);
    if (!found || found.seal.removed) return;
    const { seal } = found;
    await this.saveSeal(path, { ...seal, closed: { ...seal.closed, secret: seal.newest } });
  }

  // Without the lock: whether seeing this note adds anything to the record of a path that has saved versions.
  private async sealDue(note: Note): Promise<boolean> {
    let seal: Seal | undefined;
    try { seal = await this.loadSeal(note.path); }
    catch { return true; } // settled under the lock, where a damaged record is rebuilt closed
    if (!seal) return true;
    const level = sealing(note.content);
    return seal.removed || (level !== undefined && (seal.closed[level] ?? -1) < seal.newest);
  }

  // Every look at a note is evidence about its saved versions. Most looks add nothing, so the write lock is
  // taken only when a record is due. A record that cannot be saved now is left to the next look and must not
  // fail this one: while a path's record cannot be read, that path's history is closed anyway.
  private async witness(notes: Note[]): Promise<void> {
    const { state } = await this.ready();
    let saved: Set<string>;
    try { saved = new Set(await readdir(await checkedPath(state, 'history', false, true))); }
    catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
    const due: Note[] = [];
    for (const note of notes) if (saved.has(hash(note.path)) && await this.sealDue(note)) due.push(note);
    if (!due.length) return;
    try {
      await this.serialized(async () => {
        for (const note of due) await this.recordSeen(note.path, sealing(note.content)).catch(() => undefined);
      });
    } catch (error) { if (!hasCode(error, 'VAULT_BUSY')) throw error; }
  }

  private async loadVersion(path: string, version: string): Promise<SavedVersion> {
    if (!VERSION_PATTERN.test(version)) throw new VaultError('INVALID_VERSION', 'Invalid history version.');
    const dir = await this.historyDirectory(path);
    const file = await checkedPath(dir, `${version}.json`);
    const content = (await readBounded(file, MAX_HISTORY_BYTES)).content;
    let saved: unknown;
    try { saved = JSON.parse(content.replace(/^\uFEFF/, '')); }
    catch { throw new VaultError('INVALID_VERSION', 'The saved version is not valid JSON.'); }
    if (!saved || typeof saved !== 'object' || !('path' in saved) || saved.path !== path ||
      !('version' in saved) || saved.version !== version || !('content' in saved) || typeof saved.content !== 'string' ||
      !('hash' in saved) || saved.hash !== hash(saved.content) || !('createdAt' in saved) || typeof saved.createdAt !== 'number' || !Number.isSafeInteger(saved.createdAt) || saved.createdAt < 0) {
      throw new VaultError('INVALID_VERSION', 'The saved version is invalid or its content hash differs.');
    }
    return saved as SavedVersion;
  }

  private async versions(path: string): Promise<SavedVersion[]> {
    const dir = await this.historyDirectory(path);
    let files: string[];
    try { files = await readdir(dir); }
    catch (error) { if (hasCode(error, 'ENOENT')) return []; throw error; }
    const versions: SavedVersion[] = [];
    for (const file of files) {
      if (!file.endsWith('.json') || !VERSION_PATTERN.test(file.slice(0, -5))) continue;
      versions.push(await this.loadVersion(path, file.slice(0, -5)));
    }
    return versions.sort((a, b) => b.createdAt - a.createdAt || b.version.localeCompare(a.version));
  }

  // Saved versions hold full content, so a connection sees them only back to the newest one above its clearance,
  // and never one saved before the path was seen above its clearance.
  // Nothing that depends on what is stored may make this fail: any problem closes the walk like a hidden version.
  private async visibleVersions(path: string, clearance: Clearance, until?: string): Promise<SavedVersion[]> {
    const visible: SavedVersion[] = [];
    try {
      // Anything at the path that exists but cannot be read counts as a hidden current note.
      const current = await this.current(path);
      if (current && !allows(clearance, current.sensitivity)) return [];
      const seal = await this.loadSeal(path);
      // Gone, and not through an MCP removal: the label may have been raised first, and nothing shows what the note last held.
      if (!current && !seal?.removed) return [];
      const cutoff = Math.max(-1, ...LEVELS.filter(level => level !== 'public' && !allows(clearance, level))
        .map(level => seal?.closed[level as Sealing] ?? -1));
      let files: string[];
      try { files = await readdir(await this.historyDirectory(path)); }
      catch (error) { if (hasCode(error, 'ENOENT')) return []; throw error; }
      const names: string[] = [];
      for (const file of files) {
        if (!file.endsWith('.json') || file === SEAL_FILE) continue;
        const name = file.slice(0, -5);
        if (!VERSION_PATTERN.test(name)) return [];
        names.push(name);
      }
      const stamp = (name: string) => Number(name.slice(0, name.indexOf('-')));
      names.sort((a, b) => stamp(b) - stamp(a) || b.localeCompare(a));
      for (const name of names) {
        if (stamp(name) <= cutoff) break;
        const saved = await this.loadVersion(path, name);
        if (saved.createdAt !== stamp(name) || !allows(clearance, classify(saved.content).level)) break;
        visible.push(saved);
        if (name === until) break;
      }
    } catch { /* An unreadable current note or saved version closes the walk. */ }
    return visible;
  }

  async history(input: string, clearance?: Clearance): Promise<HistoryEntry[]> {
    const path = notePath(input);
    if (clearance !== undefined) {
      // Asking about a path is also a look at its note. It must never change the answer, so a failure is left to the next scan.
      const current = await this.current(path).catch(() => undefined);
      if (current) await this.witness([current]).catch(() => undefined);
    }
    const versions = clearance === undefined ? await this.versions(path) : await this.visibleVersions(path, clearance);
    return versions.map(({ version, hash: contentHash, createdAt }) => ({ version, hash: contentHash, createdAt }));
  }

  async restore(input: string, version: string, expectedHash?: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    return this.serialized(async () => {
      if (clearance === undefined) return this.writeUnlocked(path, (await this.loadVersion(path, version)).content, expectedHash);
      if (!VERSION_PATTERN.test(version)) throw new VaultError('INVALID_VERSION', 'Invalid history version.');
      const current = await this.current(path).catch(() => undefined);
      if (current) await this.recordSeen(path, sealing(current.content)).catch(() => undefined);
      const saved = (await this.visibleVersions(path, clearance, version)).find(candidate => candidate.version === version);
      if (!saved) throw notFound();
      return this.writeUnlocked(path, saved.content, expectedHash, clearance);
    });
  }
}
