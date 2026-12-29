import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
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
// Beside a path's saved versions the server keeps what it has seen at that path since they were saved.
// closed[L] = N: versions with a stamp up to N are closed to every clearance below L, because the path
// was seen at level L after they were saved. removed: an MCP removal took the note away, so its absence
// is accounted for. newest: the highest stamp given out, so stamps only go up whatever the clock does.
const SEAL_FILE = 'seal.json';
const MAX_SEAL_BYTES = 1024;
const LOCK_WAIT_MS = 15_000;
// A look at the vault waits only this long to write down what it saw; a read must not stall behind the write lock.
const RECORD_WAIT_MS = 250;
const sealStamp = z.number().int().nonnegative().refine(Number.isSafeInteger);
// `creating` marks a create under way at a path whose history it closes: versions up to that stamp are closed to
// every connection, like `closed.secret`, but kept apart from it so that a create that fails takes back only its own.
// `took` is the hash of the note that the removal on record takes away. It tells that note from anything found
// in its place. `removing` marks a removal that is under way: the record says `removed`, and the note is not
// deleted yet.
const sealSchema = z.object({ newest: sealStamp, removed: z.boolean(), removing: z.literal(true).optional(),
  took: z.string().regex(/^[a-f0-9]{64}$/).optional(), creating: sealStamp.optional(),
  closed: z.object({ internal: sealStamp.optional(), confidential: sealStamp.optional(), secret: sealStamp.optional() }).strict() }).strict();
type Seal = z.infer<typeof sealSchema>;
type Sealing = keyof Seal['closed'];
/** What a look without the write lock found at a path: the level at which its label closes saved versions, if
 *  it holds a note with a label that can be read, and the stamp of the removal that what it found has come back
 *  from (-1: none). */
type Look = { path: string; level: Sealing | undefined; back: number };
/** What such a look read: the note, or why there is none to read. */
type Found = { note?: Note; error?: unknown };
/** The removal a path's record holds: its stamp (-1: none), the hash of the note it takes away, and whether it
 *  is still under way. */
type Removal = { stamp: number; took?: string; under?: boolean };
const NO_REMOVAL: Removal = { stamp: -1 };
const NO_RECORD = 'none';
const UNKNOWN_RECORD = 'unknown';
const SIGHT_ATTEMPTS = 3;
const SEALINGS = ['internal', 'confidential', 'secret'] as const satisfies readonly Sealing[];
/** The level at which seeing this content closes saved versions: a label that can be read and is above `public`. */
function sealing(content: string): Sealing | undefined {
  const { level, readable } = classify(content);
  return readable && level !== 'public' ? level : undefined;
}
/** The look that what was read amounts to: none when the path was empty or could not be reached at all. */
function lookAt(path: string, { note, error }: Found, back: number): Look | undefined {
  if (note) return { path, level: sealing(note.content), back };
  return inPlace(error) ? { path, level: undefined, back } : undefined;
}
/** A removal that the record shows right after a read of the path may have come before that read or after it.
 *  A read that found the note the removal takes away came first, and the removal stands. Anything else it found
 *  may have taken that note's place, so its look counts as having come back from the removal. */
function overtaken(look: Look | undefined, { note }: Found, { stamp, took }: Removal): void {
  if (look && !(note && note.hash === took)) look.back = Math.max(look.back, stamp);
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
      // Where the file system takes two spellings for one file (letter case, Unicode form), only the stored
      // spelling is the note, so one file has one history. Under any other spelling nothing can be read, yet the
      // path is not empty: a connection is answered as for a note it may not see, and a removal on record for
      // that spelling stops accounting for an absence, as it does for anything else found in place.
      if (parts[i] && basename(await realpath(current)) !== parts[i]) {
        throw new VaultError('OTHER_SPELLING', 'The path is spelled differently from the stored file or folder.');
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
// Conditions of one file: too large, not a regular file, a name the server does not accept, or not UTF-8.
// Anything else (a permission fault, no file descriptors left, a failing disk) is a fault of the whole scan
// and must stay loud, or a broken host would be served as a smaller or an empty vault.
const unreadableFile = (error: unknown): boolean => error instanceof VaultError || hasCode(error, 'ERR_ENCODING_INVALID_ENCODED_DATA');
// Such a condition where something is at the path. Whatever it holds, the path is not empty.
const inPlace = (error: unknown): boolean => unreadableFile(error) && !hasCode(error, 'NOT_FOUND');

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
    // Inside a table the alias pipe is written `\|`; that backslash is not part of the target.
    let target = raw.split(/\\?\|/)[0]!.split('#')[0]!.trim();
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
  // What a look saw at a path and could not write down, by history directory, held in this process only:
  // for each level the note was seen at, the newest stamp the path had then, and the stamp of a removal after
  // which the note was seen back in place. Until the record is saved these count as written, and whoever next
  // holds the write lock for the path saves them first.
  private readonly owed = new Map<string, { path: string; closed: Seal['closed']; back: number }>();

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
      const release = await this.acquireWriteLock(LOCK_WAIT_MS);
      try { return await action(); }
      finally { await release(); }
    });
    this.mutations = next.catch(() => undefined);
    return next;
  }

  // All MCP processes must share stateDir. A PID-owned directory lock serializes their
  // read/check/backup/rename transaction; an instance-local queue alone cannot do that.
  private async acquireWriteLock(wait: number): Promise<() => Promise<void>> {
    const { state } = await this.ready();
    await checkedPath(state, '', false, true);
    const dir = join(state, 'write.lock');
    const owner = `${process.pid}-${randomUUID()}.owner`;
    const marker = join(dir, owner);
    const deadline = Date.now() + wait;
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

  /** Every note that can be read, and the paths of the Markdown files that cannot (too large, not UTF-8, a name the server does not accept). */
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
    const looks: Look[] = [];
    const failed: { path: string; error: unknown }[] = [];
    const kept = await this.historyRoot().catch(() => undefined);
    const visit = async (prefix: string): Promise<void> => {
      const folder = await checkedPath(vault, prefix, false, true);
      const entries = await readdir(folder, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || CONTROL.test(entry.name)) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (/\.md$/i.test(entry.name)) {
          // A folder or a link with a note's name is no note, and still shows that the path is in use.
          const seen = await this.sight(path, kept, () => this.read(path));
          looks.push(...seen.looks);
          if (!entry.isFile() || hasCode(seen.error, 'NOT_FOUND')) { /* no note to list: not a file, or gone since the folder was read */ }
          else if (seen.note) notes.push(seen.note);
          else if (!unreadableFile(seen.error)) throw seen.error;
          else failed.push({ path, error: seen.error });
        }
        if (entry.isDirectory()) await visit(path);
      }
    };
    // What a scan saw before a fault of the host stopped it is recorded all the same.
    try { await visit(''); }
    finally { await this.witnessScan(looks); }
    return { notes, failed };
  }

  async read(input: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    const { vault } = await this.ready();
    if (clearance === undefined) return this.readNote(vault, path);
    // A scoped read answers one way for everything that is missing, unreadable or above the clearance.
    const seen = await this.sight(path, await this.historyRoot().catch(() => undefined), () => this.readNote(vault, path));
    await this.witnessNote(seen.looks);
    if (!seen.note || !allows(clearance, seen.note.sensitivity)) throw notFound();
    return seen.note;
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
    // Whatever becomes of this write, it has looked at the note in place, and that is recorded first.
    try { old = await this.looked(path); }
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
    let file: string;
    try { file = await checkedPath(vault, path, true); }
    catch (error) {
      // What stands in the way of the file shows the path in use, like anything a look finds there.
      if (inPlace(error)) await this.recordSeen(path, undefined).catch(() => undefined);
      throw error;
    }
    const put = async () => {
      const temp = join(dirname(file), `.memories-${randomUUID()}.tmp`);
      const handle = await open(temp, 'wx', 0o600);
      let renamed = false;
      try {
        try {
          await handle.writeFile(content, 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
        // Also catch external writes while the backup and temporary file were being saved. The look checks the
        // path again, and records what it finds in the way.
        this.checkExpected(await this.looked(path), old?.hash ?? '');
        await rename(temp, file);
        renamed = true;
      } finally {
        // Once the note is in place the write is done and there is no temporary file left: nothing that fails
        // from here on may make it look as if no note was written.
        if (!renamed) await unlink(temp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; });
      }
    };
    if (old) {
      await this.backup(old);
      await put();
    } else {
      // Marked before the note is created, so that a crash in between leaves the history closed, never open.
      const key = hash(path);
      const marked = await this.closeGone(key);
      try { await put(); }
      catch (error) {
        // No note was created by this write, so its mark is taken back. What looks recorded meanwhile stays.
        if (marked) await this.endCreate(key, false).catch(() => undefined);
        throw error;
      }
      // A mark that cannot be made final stays, and closes the history just the same.
      if (marked) await this.endCreate(key, true).catch(() => undefined);
    }
    // The note is in place: a label raised by this write closes the saved versions exactly as seeing it in a scan
    // would, and a removal no longer accounts for an absence. The write is done, so a failure is left to the next scan.
    await this.recordSeen(path, sealing(content)).catch(() => undefined);
    const now = await this.current(path).catch(() => undefined);
    if (now?.hash === hash(content)) return now;
    // Something else replaced or removed the note since. The caller gets what it wrote, never the newcomer,
    // which may be above its clearance; its next write with this hash is refused as stale.
    if (now) await this.recordSeen(path, sealing(now.content)).catch(() => undefined);
    return noteFrom(path, content, Date.now());
  }

  async remove(input: string, expectedHash?: string, clearance?: Clearance): Promise<void> {
    const path = notePath(input);
    return this.serialized(async () => {
      // The store's own scoped read would wait for this lock, so the look is recorded here.
      const old = clearance === undefined ? await this.looked(path) : await this.seen(path);
      if (!old || (clearance !== undefined && !allows(clearance, old.sensitivity))) throw notFound();
      this.checkExpected(old, expectedHash);
      await this.backup(old);
      const { vault } = await this.ready();
      const file = await checkedPath(vault, path);
      this.checkExpected(await this.looked(path), old.hash);
      // Recorded before the note goes: a removal that cannot be recorded removes nothing, and one that is done
      // never reports a failure. After a crash in between, the next look sees the note in place and sets it right.
      // Until the note is deleted the record says that the removal is under way: a look that reads the note in
      // that time has not seen it come back.
      const key = hash(path);
      const { seal } = (await this.sealOf(key))!; // the backup has just saved a record
      await this.saveSeal(key, { ...seal, removed: true, removing: true, took: old.hash });
      try { await unlink(file); }
      catch (error) {
        // The note is still in place, so this removal accounts for no absence.
        await this.saveSeal(key, seal).catch(() => this.hold(path, undefined));
        throw error;
      }
      // The note is gone. A record that cannot be finished accounts for the absence all the same.
      await this.saveSeal(key, { ...seal, removed: true, took: old.hash }).catch(() => undefined);
    });
  }

  private async historyDir(key: string, create = false): Promise<string> {
    const { state } = await this.ready();
    return checkedPath(state, `history/${key}`, create, true);
  }

  private historyDirectory(path: string, create = false): Promise<string> {
    return this.historyDir(hash(path), create);
  }

  private async saveJson(dir: string, name: string, value: unknown): Promise<void> {
    const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    let renamed = false;
    try {
      try { await handle.writeFile(JSON.stringify(value), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp, join(dir, name));
      renamed = true;
    }
    // A file that is in place is saved, and has no temporary file left to remove.
    finally { if (!renamed) await unlink(temp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; }); }
  }

  private async backup(note: Note): Promise<void> {
    const key = hash(note.path);
    const dir = await this.historyDir(key, true);
    const { seal } = (await this.sealOf(key))!;
    const createdAt = Math.max(Date.now(), seal.newest + 1);
    const level = sealing(note.content);
    // The record is saved before the version: after a crash it may run ahead of the versions, never behind them.
    await this.saveSeal(key, { ...seal, newest: createdAt, removed: false, closed: level ? { ...seal.closed, [level]: createdAt } : seal.closed });
    const version = `${createdAt}-${randomUUID()}`;
    const saved: SavedVersion = { path: note.path, content: note.content, hash: note.hash, version, createdAt };
    await this.saveJson(dir, `${version}.json`, saved);
  }

  // `key` is the name of a path's history directory, the hash of the path.
  private async loadSeal(key: string): Promise<Seal | undefined> {
    const dir = await this.historyDir(key);
    const invalid = () => new VaultError('INVALID_SEAL', 'The history record cannot be read.');
    let content: string;
    try { content = (await readBounded(await checkedPath(dir, SEAL_FILE), MAX_SEAL_BYTES)).content; }
    catch (error) {
      if (hasCode(error, 'NOT_FOUND')) return undefined;
      // Too large, not UTF-8 or not a regular file: not a record this server wrote.
      if (error instanceof VaultError || hasCode(error, 'ERR_ENCODING_INVALID_ENCODED_DATA')) throw invalid();
      throw error;
    }
    try { return sealSchema.parse(JSON.parse(content)); }
    catch { throw invalid(); }
  }

  private async saveSeal(key: string, seal: Seal): Promise<void> {
    // `removing` and `took` are part of a removal, and go when the removal no longer stands.
    const { removing, took, ...rest } = seal;
    await this.saveJson(await this.historyDir(key, true), SEAL_FILE, seal.removed ? seal : rest);
  }

  /** Names of the saved versions, newest first, or undefined when there is no history directory. */
  private async versionNames(key: string): Promise<string[] | undefined> {
    let files: string[];
    try { files = await readdir(await this.historyDir(key)); }
    catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
    const stamp = (name: string) => Number(name.slice(0, name.indexOf('-')));
    return files.filter(file => file.endsWith('.json') && VERSION_PATTERN.test(file.slice(0, -5))).map(file => file.slice(0, -5))
      .filter(name => Number.isSafeInteger(stamp(name))).sort((a, b) => stamp(b) - stamp(a) || b.localeCompare(a));
  }

  /** The stamp of the newest saved version, 0 when there is none, undefined without a history directory. */
  private async newestSaved(key: string): Promise<number | undefined> {
    const names = await this.versionNames(key);
    if (!names) return undefined;
    return names.length ? Number(names[0]!.slice(0, names[0]!.indexOf('-'))) : 0;
  }

  // Without the lock: the record as it stands. An earlier build saves versions and keeps no record, so the
  // newest stamp is taken from the saved versions when they are ahead of the record.
  private async standing(key: string): Promise<Seal | undefined> {
    const seal = await this.loadSeal(key);
    const saved = seal && await this.newestSaved(key);
    return seal && saved !== undefined && saved > seal.newest ? { ...seal, newest: saved } : seal;
  }

  // The removal a path's record holds now. Without the lock it is read before the path is. All of it comes
  // from one read of the record, so that the stamp, the hash and the state belong to the same removal.
  private async removalBefore(key: string): Promise<Removal> {
    try {
      const seal = await this.loadSeal(key);
      return seal?.removed ? { stamp: seal.newest, took: seal.took, under: seal.removing } : NO_REMOVAL;
    } catch { return { stamp: Number.MAX_SAFE_INTEGER }; } // a record that cannot be read may hold any removal
  }

  // Without the lock: reads what is at a path, and gives the looks to record for it.
  // What is found in place has come back from a removal that was done before the read. A removal under way has
  // not deleted its note yet: that note, known by its hash, has not come back from anything, and whatever else
  // is found there has taken its place.
  // A record that changed while the path was being read may hold a removal that came before the read, so the
  // path is read again. What the earlier read saw stays seen: it is set against the removal the record holds
  // by then (see `overtaken`) and recorded with the rest.
  // `kept` is the directory of all saved versions, undefined when it cannot be used.
  private async sight(path: string, kept: string | undefined, read: () => Promise<Note>): Promise<Found & { looks: Look[] }> {
    const key = hash(path);
    const looks: Look[] = [];
    let found: Found = {};
    let look: Look | undefined;
    for (let attempt = 1; attempt <= SIGHT_ATTEMPTS; attempt += 1) {
      const before = await this.recordStamp(kept, key);
      // Most notes have no saved versions, and so no record and no removal.
      const removal = before === NO_RECORD ? NO_REMOVAL : await this.removalBefore(key);
      overtaken(look, found, removal);
      found = await read().then(note => ({ note }), (error: unknown) => ({ error }));
      // A record whose stamp cannot be read may have changed unseen during the read: whatever was found, also
      // a note with the hash of the one being removed, counts as back from any removal.
      const from = before === UNKNOWN_RECORD ? Number.MAX_SAFE_INTEGER
        : removal.under && found.note?.hash === removal.took ? -1 : removal.stamp;
      look = lookAt(path, found, from);
      if (look) looks.push(look);
      if (await this.recordStamp(kept, key) === before) return { ...found, looks };
    }
    // The record changed during every read. With the write lock held no removal is under way and none follows
    // unseen, so the path is read once more there: what it then holds has come back from any removal on record.
    const release = await this.acquireWriteLock(RECORD_WAIT_MS).catch(() => undefined);
    if (!release) {
      // Without the lock nothing tells which removal the last read came after: it counts as any.
      const any = lookAt(path, found, Number.MAX_SAFE_INTEGER);
      if (any) looks.push(any);
      return { ...found, looks };
    }
    try {
      const removal = await this.removalBefore(key);
      overtaken(look, found, removal);
      found = await read().then(note => ({ note }), (error: unknown) => ({ error }));
      look = lookAt(path, found, removal.stamp);
      if (look) looks.push(look);
      return { ...found, looks };
    } finally { await release(); }
  }

  // What tells one saved record from the next without reading it: every save puts a new file in place.
  // A scan asks twice for every note, so this is one synchronous metadata call: sending it through the thread
  // pool costs several times the call itself, and made a listing of 2000 notes about a fifth slower.
  private async recordStamp(kept: string | undefined, key: string): Promise<string> {
    if (kept === undefined) return UNKNOWN_RECORD;
    try {
      const info = lstatSync(join(kept, key, SEAL_FILE), { bigint: true, throwIfNoEntry: false });
      return info ? `${info.ino}:${info.mtimeNs}:${info.size}` : NO_RECORD;
    } catch { return UNKNOWN_RECORD; }
  }

  private async historyRoot(): Promise<string> {
    const { state } = await this.ready();
    return checkedPath(state, 'history', false, true);
  }

  /** The names of the history directories, one per path with saved versions. */
  private async keptKeys(): Promise<Set<string>> {
    try { return new Set(await readdir(await this.historyRoot())); }
    catch (error) { if (hasCode(error, 'ENOENT')) return new Set(); throw error; }
  }

  // The path was seen in use, with a label that closes at `level` (if any), and the record could not be
  // written. The record is read as it stands, without the lock: what it holds now was saved before this look.
  // `back` is as for `recordSeen`.
  private async hold(path: string, level: Sealing | undefined, back?: number): Promise<void> {
    const key = hash(path);
    let seal: Seal | undefined;
    let unread = false;
    try { seal = await this.standing(key); }
    catch { unread = true; }
    // Without a record that can be read, everything saved so far counts as saved before the look, and any
    // removal it may hold as one the note has come back from.
    const from = back ?? (unread ? Number.MAX_SAFE_INTEGER : seal?.removed ? seal.newest : -1);
    if (level === undefined && from < 0) return;
    const upTo = seal?.newest ?? Number.MAX_SAFE_INTEGER;
    const held = this.owed.get(key) ?? { closed: {} as Seal['closed'], back: -1 };
    this.owed.set(key, { path, back: Math.max(held.back, from),
      closed: level === undefined ? held.closed : { ...held.closed, [level]: Math.max(held.closed[level] ?? -1, upTo) } });
  }

  // With the write lock held. Undefined when the path has no saved versions and so nothing to record.
  // What a look still owes the record is saved first, so every caller starts from a record that is complete.
  private async sealOf(key: string): Promise<{ seal: Seal; unsaved: boolean } | undefined> {
    const found = await this.storedSeal(key);
    const held = this.owed.get(key);
    if (!found) this.owed.delete(key);
    if (!found || !held) return found;
    let { seal } = found;
    for (const level of SEALINGS) {
      const upTo = Math.min(held.closed[level] ?? -1, seal.newest);
      if (upTo > (seal.closed[level] ?? -1)) seal = { ...seal, closed: { ...seal.closed, [level]: upTo } };
    }
    if (await this.cameBack(seal, held.back, held.path)) seal = { ...seal, removed: false };
    if (seal !== found.seal) await this.saveSeal(key, seal);
    // What another look came to hold meanwhile is kept for the next time.
    if (this.owed.get(key) === held) this.owed.delete(key);
    return seal === found.seal ? found : { seal, unsaved: false };
  }

  private async storedSeal(key: string): Promise<{ seal: Seal; unsaved: boolean } | undefined> {
    let seal: Seal | undefined;
    let damaged = false;
    try { seal = await this.loadSeal(key); }
    catch (error) {
      if (!hasCode(error, 'INVALID_SEAL')) throw error;
      damaged = true;
    }
    const saved = await this.newestSaved(key);
    if (saved === undefined) return undefined;
    // A version newer than its record was saved by an earlier build, which keeps no record: the record catches up,
    // so that what is closed from here on includes that version. A version is saved of a note in place, so the
    // path was in use after the record was written, and a removal on it no longer accounts for an absence.
    if (seal) return saved > seal.newest ? { seal: { ...seal, newest: saved, removed: false }, unsaved: true } : { seal, unsaved: false };
    // Versions without a record were saved by an earlier build and stay as open as their labels allow.
    // A record that cannot be read closes them all: nothing else is safe to assume.
    return { seal: { newest: saved, removed: false, closed: damaged ? { secret: saved } : {} }, unsaved: true };
  }

  // With the write lock held: the path was seen in use, with a label that closes at `level` (if any).
  // `back` is the stamp of the removal that what was seen has come back from. It is left out by a look that
  // read the path with the lock held: no removal can be under way or follow such a look, so whatever removal
  // the record holds is one that no longer accounts for an absence.
  // What cannot be saved is owed: see `owed`.
  private async recordSeen(path: string, level: Sealing | undefined, back?: number): Promise<void> {
    const key = hash(path);
    try {
      const found = await this.sealOf(key);
      if (!found) return;
      const { seal, unsaved } = found;
      const close = level !== undefined && (seal.closed[level] ?? -1) < seal.newest;
      // A removal accounts for an absence only until the path is seen in use again.
      const returned = seal.removed && (back === undefined || await this.cameBack(seal, back, path));
      if (!unsaved && !close && !returned) return;
      await this.saveSeal(key, { ...seal, removed: seal.removed && !returned,
        closed: close ? { ...seal.closed, [level]: seal.newest } : seal.closed });
    } catch (error) {
      await this.hold(path, level, back);
      throw error;
    }
  }

  // With the write lock held, for a look that found the path in use: whether the removal on record has stopped
  // accounting for an absence. It has when the look came after it; a removal with a newer stamp than `back` came
  // after the look. It also has when the path is in use now: no removal is under way while the lock is held, so
  // one that left the path in use was cut short or has been followed by something new.
  private async cameBack(seal: Seal, back: number, path: string): Promise<boolean> {
    return seal.removed && (seal.newest <= back || await this.inUse(path));
  }

  // With the write lock held: whether anything is at the path now. What cannot be told counts as in use.
  private async inUse(path: string): Promise<boolean> {
    const { vault } = await this.ready();
    try { await lstat(join(vault, path)); return true; }
    catch (error) { return !hasCode(error, 'ENOENT'); }
  }

  // With the write lock held: the note at the path as it is now, after recording that it was seen.
  private async looked(path: string): Promise<Note | undefined> {
    let note: Note | undefined;
    try { note = await this.current(path); }
    catch (error) {
      // The path is in use, whatever it holds: a removal no longer accounts for an absence there.
      if (inPlace(error)) await this.recordSeen(path, undefined).catch(() => undefined);
      throw error;
    }
    if (note) await this.recordSeen(path, sealing(note.content)).catch(() => undefined);
    return note;
  }

  // The same, where a note that cannot be read counts as none.
  private seen(path: string): Promise<Note | undefined> {
    return this.looked(path).catch(() => undefined);
  }

  // With the write lock held, before a note is created at a path that has saved versions and no note. An MCP
  // removal accounts for that. Otherwise the note left outside MCP, nothing shows what it last held, and every
  // saved version is closed for good, so that the new note cannot make them look ordinary again.
  // Only this create closes them. A look that finds the path empty writes nothing down: a vault that is not
  // mounted yet, a sync in progress or a folder renamed and renamed back look exactly the same, and the
  // history of a missing note is closed anyway for as long as it is missing.
  // The closure is written as a mark of its own, and `endCreate` makes it final or takes it back. True when marked.
  private async closeGone(key: string): Promise<boolean> {
    const found = await this.sealOf(key);
    if (!found) return false;
    let { seal } = found;
    // A mark already there is what a create that was cut short left behind: it stands for good.
    if (seal.creating !== undefined) {
      const { creating, ...rest } = seal;
      seal = { ...rest, closed: { ...rest.closed, secret: Math.max(rest.closed.secret ?? -1, creating) } };
      await this.saveSeal(key, seal);
    }
    if (seal.removed || (!found.unsaved && (seal.closed.secret ?? -1) >= seal.newest)) return false;
    await this.saveSeal(key, { ...seal, creating: seal.newest });
    return true;
  }

  // With the write lock held: the create that marked this path has ended. Its closure becomes final when the
  // note was created and is dropped when it was not. Nothing else in the record changes.
  private async endCreate(key: string, created: boolean): Promise<void> {
    const found = await this.sealOf(key);
    if (found?.seal.creating === undefined) return;
    const { creating, ...seal } = found.seal;
    await this.saveSeal(key, created ? { ...seal, closed: { ...seal.closed, secret: Math.max(seal.closed.secret ?? -1, creating) } } : seal);
  }

  // Without the lock: whether seeing this note adds anything to the record kept with its saved versions.
  private async seenDue({ path, level }: Look): Promise<boolean> {
    const key = hash(path);
    if (this.owed.has(key)) return true;
    let seal: Seal | undefined;
    try {
      seal = await this.standing(key);
      if (!seal) return (await this.versionNames(key)) !== undefined;
    } catch { return true; } // settled under the lock, where a damaged record is rebuilt closed; a fault is held there
    return seal.removed || (level !== undefined && (seal.closed[level] ?? -1) < seal.newest);
  }

  // Every look at a note is evidence about its saved versions. Most looks add nothing, so the write lock is
  // taken only when a record is due, and only briefly and past the queue of this process's own writes: a look
  // never fails or stalls on its record. What it could not write down it owes (see `owed`), and the next look
  // or write settles it. While a path's record cannot be read, that path's history is closed anyway.
  // `settle` are history directories whose note is not there to be seen, but for which something is still owed.
  private async record(looks: Look[], settle: string[] = []): Promise<void> {
    if (!looks.length && !settle.length) return;
    let release: () => Promise<void>;
    try { release = await this.acquireWriteLock(RECORD_WAIT_MS); }
    catch (error) {
      for (const { path, level, back } of looks) await this.hold(path, level, back);
      throw error;
    }
    try {
      for (const { path, level, back } of looks) await this.recordSeen(path, level, back).catch(() => undefined);
      for (const key of settle) await this.sealOf(key).catch(() => undefined);
    } finally { await release(); }
  }

  // The looks of one call for one path, written down in one go.
  private async witnessNote(looks: Look[]): Promise<void> {
    try {
      const due: Look[] = [];
      for (const look of looks) if (await this.seenDue(look)) due.push(look);
      await this.record(due);
    } catch { /* owed, or left to the next look */ }
  }

  private async witnessScan(looks: Look[]): Promise<void> {
    try {
      let kept: Set<string>;
      try { kept = await this.keptKeys(); }
      catch {
        // Nothing shows which notes have saved versions, so everything this scan saw is held.
        for (const { path, level, back } of looks) await this.hold(path, level, back);
        return;
      }
      const present = new Set<string>();
      const due: Look[] = [];
      for (const look of looks) {
        const key = hash(look.path);
        present.add(key);
        if ((kept.has(key) || this.owed.has(key)) && await this.seenDue(look)) due.push(look);
      }
      await this.record(due, [...this.owed.keys()].filter(key => !present.has(key)));
    } catch { /* owed, or left to the next look */ }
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

  // Saved versions hold full content and there may be many, so the walks keep only what a listing shows.
  private async versions(path: string): Promise<HistoryEntry[]> {
    const dir = await this.historyDirectory(path);
    let files: string[];
    try { files = await readdir(dir); }
    catch (error) { if (hasCode(error, 'ENOENT')) return []; throw error; }
    const versions: HistoryEntry[] = [];
    for (const file of files) {
      if (!file.endsWith('.json') || !VERSION_PATTERN.test(file.slice(0, -5))) continue;
      const { version, hash: contentHash, createdAt } = await this.loadVersion(path, file.slice(0, -5));
      versions.push({ version, hash: contentHash, createdAt });
    }
    return versions.sort((a, b) => b.createdAt - a.createdAt || b.version.localeCompare(a.version));
  }

  // Saved versions hold full content, so a connection sees them only back to the newest one above its clearance,
  // and never one saved before the path was seen above its clearance.
  // Nothing that depends on what is stored may make this fail: any problem closes the walk like a hidden version.
  // `current` is the note its caller found at the path, in the one look that the caller has recorded.
  private async visibleVersions(path: string, clearance: Clearance, current: Note | undefined, until?: string): Promise<HistoryEntry[]> {
    const visible: HistoryEntry[] = [];
    try {
      if (current && !allows(clearance, current.sensitivity)) return [];
      const key = hash(path);
      // What a look saw and could not write down counts as written. It is read before the record: a call that
      // saves it meanwhile forgets it only after the record holds it.
      const held = this.owed.get(key);
      const seal = await this.loadSeal(key);
      // Gone, and not through an MCP removal: the label may have been raised first, and nothing shows what the note last held.
      if (!current && (!seal?.removed || seal.newest <= (held?.back ?? -1))) return [];
      const cutoff = Math.max(seal?.creating ?? -1, ...SEALINGS.filter(level => !allows(clearance, level))
        .flatMap(level => [seal?.closed[level] ?? -1, held?.closed[level] ?? -1]));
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
      // A version is saved of a note in place. One that is newer than the record shows the path in use after
      // the removal on that record, which then accounts for no absence (see `storedSeal`).
      if (!current && seal && names.length > 0 && stamp(names[0]!) > seal.newest) return [];
      for (const name of names) {
        if (stamp(name) <= cutoff) break;
        const saved = await this.loadVersion(path, name);
        if (saved.createdAt !== stamp(name) || !allows(clearance, classify(saved.content).level)) break;
        visible.push({ version: saved.version, hash: saved.hash, createdAt: saved.createdAt });
        if (name === until) break;
      }
    } catch { /* A record or saved version that cannot be read closes the walk. */ }
    return visible;
  }

  async history(input: string, clearance?: Clearance): Promise<HistoryEntry[]> {
    const path = notePath(input);
    if (clearance === undefined) return this.versions(path);
    // Asking about a path is also a look at its note. Anything there that cannot be read counts as hidden.
    const seen = await this.sight(path, await this.historyRoot().catch(() => undefined), () => this.read(path));
    await this.witnessNote(seen.looks);
    if (!seen.note && !hasCode(seen.error, 'NOT_FOUND')) return [];
    return this.visibleVersions(path, clearance, seen.note);
  }

  async restore(input: string, version: string, expectedHash?: string, clearance?: Clearance): Promise<Note> {
    const path = notePath(input);
    return this.serialized(async () => {
      if (clearance === undefined) return this.writeUnlocked(path, (await this.loadVersion(path, version)).content, expectedHash);
      if (!VERSION_PATTERN.test(version)) throw new VaultError('INVALID_VERSION', 'Invalid history version.');
      let current: Note | undefined;
      try { current = await this.looked(path); }
      catch { throw notFound(); } // there, and it cannot be read: hidden
      if (!(await this.visibleVersions(path, clearance, current, version)).some(offered => offered.version === version)) throw notFound();
      return this.writeUnlocked(path, (await this.loadVersion(path, version)).content, expectedHash, clearance);
    });
  }
}
