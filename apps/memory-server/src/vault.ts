import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { markdownLinks, markdownTitle } from './markdown.js';
import { allows, below, classify, levelOf, readFrontmatter, type Clearance, type Level } from './sensitivity.js';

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

  async list(clearance?: Clearance): Promise<Note[]> {
    const { vault } = await this.ready();
    const notes: Note[] = [];
    const walk = async (prefix: string): Promise<void> => {
      const folder = await checkedPath(vault, prefix, false, true);
      const entries = await readdir(folder, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || CONTROL.test(entry.name) || entry.isSymbolicLink()) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          try {
            const note = await this.read(path);
            if (clearance === undefined || allows(clearance, note.sensitivity)) notes.push(note);
          }
          catch (error) { if (!hasCode(error, 'NOT_FOUND')) throw error; }
        }
      }
    };
    await walk('');
    return notes;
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
    let next: Level | undefined;
    if (clearance !== undefined) {
      next = classify(content).level;
      if (!allows(clearance, next)) throw refused();
    }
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
    if (next !== undefined && old && below(next, old.sensitivity)) throw refused();
    const { vault } = await this.ready();
    const file = await checkedPath(vault, path, true);
    if (old) await this.backup(old);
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
    return this.read(path);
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
    });
  }

  private async historyDirectory(path: string, create = false): Promise<string> {
    const { state } = await this.ready();
    return checkedPath(state, `history/${hash(path)}`, create, true);
  }

  private async backup(note: Note): Promise<void> {
    const dir = await this.historyDirectory(note.path, true);
    const createdAt = Date.now();
    const version = `${createdAt}-${randomUUID()}`;
    const saved: SavedVersion = { path: note.path, content: note.content, hash: note.hash, version, createdAt };
    const temp = join(dir, `.${version}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      try { await handle.writeFile(JSON.stringify(saved), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp, join(dir, `${version}.json`));
    }
    finally { await unlink(temp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; }); }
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

  // Saved versions hold full content, so a connection sees them only back to the newest one above its clearance.
  // Nothing that depends on what is stored may make this fail: any problem closes the walk like a hidden version.
  private async visibleVersions(path: string, clearance: Clearance, until?: string): Promise<SavedVersion[]> {
    const visible: SavedVersion[] = [];
    try {
      // Anything at the path that exists but cannot be read counts as a hidden current note.
      const current = await this.current(path);
      if (current && !allows(clearance, current.sensitivity)) return [];
      let files: string[];
      try { files = await readdir(await this.historyDirectory(path)); }
      catch (error) { if (hasCode(error, 'ENOENT')) return []; throw error; }
      const names: string[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const name = file.slice(0, -5);
        if (!VERSION_PATTERN.test(name)) return [];
        names.push(name);
      }
      const stamp = (name: string) => Number(name.slice(0, name.indexOf('-')));
      names.sort((a, b) => stamp(b) - stamp(a) || b.localeCompare(a));
      for (const name of names) {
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
    const versions = clearance === undefined ? await this.versions(path) : await this.visibleVersions(path, clearance);
    return versions.map(({ version, hash: contentHash, createdAt }) => ({ version, hash: contentHash, createdAt }));
  }

  async restore(input: string, version: string, expectedHash?: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    return this.serialized(async () => {
      if (clearance === undefined) return this.writeUnlocked(path, (await this.loadVersion(path, version)).content, expectedHash);
      if (!VERSION_PATTERN.test(version)) throw new VaultError('INVALID_VERSION', 'Invalid history version.');
      const saved = (await this.visibleVersions(path, clearance, version)).find(candidate => candidate.version === version);
      if (!saved) throw notFound();
      return this.writeUnlocked(path, saved.content, expectedHash, clearance);
    });
  }
}
