import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES, type Clearance } from '../src/sensitivity.js';
import { VaultStore } from '../src/vault.js';
import { levelsVault, text } from './levels-fixture.js';

let fx: Awaited<ReturnType<typeof levelsVault>>;
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { vi.restoreAllMocks(); await fx.remove(); });

const PATH = 'Plan.md';
const UNKNOWN = `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
const scope = (clearance: Clearance) => new VaultScope(fx.store, clearance);
/** The owner's change in Obsidian: straight to the file, where the server has not looked yet. */
const inObsidian = (content: string) => writeFile(join(fx.vault, PATH), content);
const historyDir = (path = PATH) => join(fx.state, 'history', createHash('sha256').update(path).digest('hex'));
const sealFile = (path = PATH) => join(historyDir(path), 'seal.json');
const lock = () => join(fx.state, 'write.lock');
const sha = (content: string) => createHash('sha256').update(content).digest('hex');
/** Three writes by a connection at `level`, leaving two saved versions; returns them newest first. */
async function edited(level: Clearance = 'internal') {
  const connection = scope(level);
  let note = await connection.write(PATH, text(level, '# Plan\nfirst'), '');
  for (const body of ['second', 'third']) note = await connection.write(PATH, text(level, `# Plan\n${body}`), note.hash);
  const versions = await fx.store.history(PATH);
  expect(versions).toHaveLength(2);
  return versions;
}
/** Each clearance is offered none of these versions, and a restore answers as for a version that never existed. */
async function expectClosed(versions: { version: string }[], clearances: readonly Clearance[] = CLEARANCES) {
  for (const clearance of clearances) {
    const connection = scope(clearance);
    const offered = (await connection.history(PATH)).map(entry => entry.version);
    expect({ clearance, offered: offered.filter(version => versions.some(closed => closed.version === version)) }).toEqual({ clearance, offered: [] });
    const unknown = await connection.restore('Never.md', UNKNOWN, '').catch(error => error);
    for (const { version } of versions) {
      const error = await connection.restore(PATH, version, '').catch(caught => caught);
      expect({ clearance, code: error.code, message: error.message }).toEqual({ clearance, code: unknown.code, message: unknown.message });
    }
  }
}

describe('a note that is gone without an MCP removal', () => {
  it.each(['deleted', 'renamed'])('has its history closed to every connection once it is %s in Obsidian', async how => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    if (how === 'deleted') await unlink(join(fx.vault, PATH));
    else await rename(join(fx.vault, PATH), join(fx.vault, 'Moved plan.md'));
    await expectClosed(versions);
    for (const clearance of CLEARANCES) expect(await scope(clearance).history(PATH)).toEqual([]);
    expect(await fx.store.history(PATH)).toEqual(versions);
  });

  it('stays closed when a connection creates a new note at the path', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await unlink(join(fx.vault, PATH));
    const fresh = await scope('internal').write(PATH, '# Plan\nfresh', '');
    await expectClosed(versions);
    const next = await scope('internal').write(PATH, '# Plan\nfresh, edited', fresh.hash);
    for (const clearance of ['internal', 'confidential'] as const)
      expect((await scope(clearance).history(PATH)).map(entry => entry.hash)).toEqual([fresh.hash]);
    expect((await scope('internal').restore(PATH, (await scope('internal').history(PATH))[0]!.version, next.hash)).hash).toBe(fresh.hash);
  });

  it('has its history back when it returns after an attempt to create a note at its path failed', async () => {
    const versions = await edited();
    const away = `${fx.vault}.away.md`;
    await rename(join(fx.vault, PATH), away);
    await chmod(fx.vault, 0o555);
    try { await expect(scope('internal').write(PATH, '# Plan\nfresh', '')).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { await chmod(fx.vault, 0o755); }
    await rename(away, join(fx.vault, PATH));
    expect(await scope('internal').history(PATH)).toEqual(versions);
  });

  it.each(['confidential', 'secret'] as const)(
    'keeps a raise to %s that a failed attempt to create a note at its path ran into', async level => {
      const versions = await edited();
      await unlink(join(fx.vault, PATH));
      const real = (fx.store as any).closeGone.bind(fx.store);
      // The note comes back, raised, while the create is under way.
      vi.spyOn(fx.store as any, 'closeGone').mockImplementationOnce(async (...args: unknown[]) => {
        const before = await real(...args);
        await inObsidian(text(level, '# Plan\nback, raised'));
        return before;
      });
      await expect(scope('internal').write(PATH, '# Plan\nfresh', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
      await inObsidian(text('internal', '# Plan\nlowered again'));
      await expectClosed(versions, level === 'secret' ? CLEARANCES : ['public', 'internal']);
      // Only what was seen stays closed: the closure made for the create itself is gone.
      if (level === 'confidential') expect(await scope('confidential').history(PATH)).toEqual(versions);
    });

  it('keeps its history closed after a failed create when another look saw the path at secret meanwhile', async () => {
    const versions = await edited();
    await unlink(join(fx.vault, PATH));
    const real = (fx.store as any).closeGone.bind(fx.store);
    vi.spyOn(fx.store as any, 'closeGone').mockImplementationOnce(async (...args: unknown[]) => {
      const before = await real(...args);
      // A listing that could not take the lock saw the note back at secret; by the create's own look it is internal.
      await (fx.store as any).hold(PATH, 'secret', -1);
      await inObsidian(text('internal', '# Plan\nback'));
      return before;
    });
    await expect(scope('internal').write(PATH, '# Plan\nfresh', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
    await expectClosed(versions);
  });

  it('keeps its history closed after a failed create when a fetch saw the note back at secret while the create was under way', async () => {
    const versions = await edited();
    await unlink(join(fx.vault, PATH));
    const real = (fx.store as any).closeGone.bind(fx.store);
    vi.spyOn(fx.store as any, 'closeGone').mockImplementationOnce(async (...args: unknown[]) => {
      const marked = await real(...args);
      // The note comes back at secret, a fetch sees it, and the owner lowers it before the create looks again.
      await inObsidian(text('secret', '# Plan\nback, secret'));
      await scope('internal').read(PATH).catch(() => undefined);
      await inObsidian(text('internal', '# Plan\nlowered again'));
      return marked;
    });
    await expect(scope('internal').write(PATH, '# Plan\nfresh', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
    await expectClosed(versions);
  });

  /** A note that left outside MCP and was created again, where the create's closure could not be made final. */
  async function createdWithItsMarkLeft() {
    const versions = await edited();
    await unlink(join(fx.vault, PATH));
    vi.spyOn(fx.store as any, 'endCreate').mockRejectedValueOnce(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
    await scope('internal').write(PATH, text('internal', '# Plan\nfresh'), '');
    return versions;
  }

  it('has its history closed by a create whose closure could not be made final', async () => {
    await expectClosed(await createdWithItsMarkLeft());
  });

  it('keeps the closure of a create that was cut short when a later create at its path fails', async () => {
    const versions = await createdWithItsMarkLeft();
    await unlink(join(fx.vault, PATH));
    const real = (fx.store as any).closeGone.bind(fx.store);
    vi.spyOn(fx.store as any, 'closeGone').mockImplementationOnce(async (...args: unknown[]) => {
      const marked = await real(...args);
      await inObsidian(text('internal', '# Plan\nback'));
      return marked;
    });
    await expect(scope('internal').write(PATH, '# Plan\nagain', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
    await expectClosed(versions);
  });

  it.each(['a raise that a listing sees', 'an edit through MCP'])(
    'keeps the closure of a create that was cut short after %s', async what => {
      const versions = await createdWithItsMarkLeft();
      if (what.startsWith('a raise')) {
        await inObsidian(text('confidential', '# Plan\nraised'));
        await scope('internal').list();
        await inObsidian(text('internal', '# Plan\nlowered again'));
      } else {
        const internal = scope('internal');
        await internal.write(PATH, text('internal', '# Plan\nedited'), (await internal.read(PATH)).hash);
      }
      await expectClosed(versions);
    });

  it('records the closure of a finished create as final', async () => {
    await edited();
    await unlink(join(fx.vault, PATH));
    await scope('internal').write(PATH, text('internal', '# Plan\nfresh'), '');
    const seal = JSON.parse(await readFile(sealFile(), 'utf8'));
    expect(seal).not.toHaveProperty('creating');
    expect(seal.closed.secret).toBe(seal.newest);
  });

  it.each(['with its record', 'without a record, as an earlier version left it'])(
    'has its history back, %s, when a look found the vault empty and the notes then return', async kind => {
      const versions = await edited();
      if (kind !== 'with its record') await unlink(sealFile());
      const record = () => readFile(sealFile(), 'utf8').catch(() => 'no record');
      const before = await record();
      const away = `${fx.vault}.away`;
      await rename(fx.vault, away);
      await mkdir(fx.vault);
      try {
        expect(await scope('confidential').list()).toEqual([]);
        for (const clearance of CLEARANCES) expect(await scope(clearance).history(PATH)).toEqual([]);
      } finally { await rmdir(fx.vault); await rename(away, fx.vault); }
      expect(await record()).toBe(before);
      expect(await scope('internal').history(PATH)).toEqual(versions);
      const note = await scope('internal').read(PATH);
      expect((await scope('internal').restore(PATH, versions[0]!.version, note.hash)).hash).toBe(versions[0]!.hash);
    });

  it('keeps its record untouched by a scan when the server cannot read what is at the path', async () => {
    const versions = await edited();
    await inObsidian('x'.repeat(2 * 1024 * 1024 + 1));
    await scope('internal').list();
    await inObsidian(text('internal', '# Plan\nreadable again'));
    expect(await scope('internal').history(PATH)).toEqual(versions);
  });

  it('is still restored after a removal through MCP, even when the vault was listed in between', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await internal.remove(PATH, note.hash);
    await internal.list();
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
    expect(await internal.history(PATH)).toHaveLength(3);
  });

  it('stays restorable after a removal through MCP when an attempt to recreate it fails', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await internal.remove(PATH, note.hash);
    await chmod(fx.vault, 0o555);
    try { await expect(internal.write(PATH, '# Plan\nagain', '')).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { await chmod(fx.vault, 0o755); }
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
  });

  it('is still in place when a removal through MCP cannot write its record, and is removed and restored at the next try', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    const real = (fx.store as any).saveSeal.bind(fx.store);
    const save = vi.spyOn(fx.store as any, 'saveSeal').mockImplementation(async (...args: unknown[]) => {
      if ((args[1] as { removed: boolean }).removed) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return real(...args);
    });
    await expect(internal.remove(PATH, note.hash)).rejects.toMatchObject({ code: 'ENOSPC' });
    save.mockRestore();
    expect((await internal.read(PATH)).hash).toBe(note.hash);
    await internal.remove(PATH, note.hash);
    const history = await internal.history(PATH);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
  });

  it('has its history closed when a failed removal could not take its record back and Obsidian deleted the note later', async () => {
    const versions = await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    const real = (fx.store as any).saveSeal.bind(fx.store);
    let removals = 0;
    const save = vi.spyOn(fx.store as any, 'saveSeal').mockImplementation(async (...args: unknown[]) => {
      // The record of the removal is written; taking it back is not.
      if ((args[1] as { removed: boolean }).removed) removals += 1;
      else if (removals) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return real(...args);
    });
    await chmod(fx.vault, 0o555);
    try { await expect(internal.remove(PATH, note.hash)).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { await chmod(fx.vault, 0o755); }
    save.mockRestore();
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it.each([['public', 'history'], ['internal', 'history'], ['internal', 'state']] as const)(
    'has its history closed when it was seen back in place, labelled %s, while the %s directory could not be read', async (label, which) => {
      await edited();
      const internal = scope('internal');
      await internal.remove(PATH, (await internal.read(PATH)).hash);
      const versions = await fx.store.history(PATH);
      await inObsidian(text(label, '# Plan\nput back'));
      const taken = which === 'history' ? join(fx.state, 'history') : fx.state;
      await chmod(taken, 0o000);
      try { await internal.list(); }
      finally { await chmod(taken, 0o755); }
      await unlink(join(fx.vault, PATH));
      await expectClosed(versions);
      // Once the record can be read again, the next scan writes down that the removal no longer accounts for it.
      await internal.list();
      expect(JSON.parse(await readFile(sealFile(), 'utf8')).removed).toBe(false);
    });

  it.each([
    ['a fetch', () => scope('internal').read(PATH)],
    ['a history call', () => scope('internal').history(PATH)],
  ] as const)('has its history closed when %s saw it back in place and Obsidian deleted it afterwards', async (_name, look) => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const versions = await fx.store.history(PATH);
    await inObsidian(text('internal', '# Plan\nput back'));
    await look();
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it('stays restorable when it is removed through MCP right after a listing has read it', async () => {
    await edited();
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let removed = '';
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      const note = await read(...args);
      if (args[0] === PATH && args[1] === undefined && !removed) {
        removed = note.hash;
        await other.remove(PATH, note.hash);
      }
      return note;
    });
    const internal = scope('internal');
    await internal.list();
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(removed);
  });

  it('has its history closed when it was first removed and put back while a scan was under way, and deleted later', async () => {
    const internal = scope('internal');
    const first = await internal.write(PATH, text('internal', '# Plan\nfirst'), '');
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      // The scan is under way and has not reached the plan yet.
      if (!done && args[0] !== PATH && args[1] === undefined) {
        done = true;
        await other.remove(PATH, first.hash);
        await inObsidian(text('internal', '# Plan\nput back'));
      }
      return read(...args);
    });
    await internal.list();
    expect(done).toBe(true);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(1);
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it.each([
    ['a listing', () => scope('internal').list()],
    ['a fetch', () => scope('internal').read(PATH).catch(() => undefined)],
    ['a history call', () => scope('internal').history(PATH)],
    ['a write attempt', () => scope('internal').write(PATH, '# Plan\nnew', '').catch(() => undefined)],
  ] as const)('has its history closed when %s found a file it cannot read in its place and Obsidian deleted that file afterwards', async (_name, look) => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const versions = await fx.store.history(PATH);
    await writeFile(join(fx.vault, PATH), Buffer.from([0xff, 0xfe, 0x00]));
    await look();
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it.each([
    ['this process', 'is finished'],
    ['another process', 'is finished'],
    ['this process', 'cannot be finished'],
    ['another process', 'cannot be finished'],
  ])('stays restorable when a fetch by %s reads it while its removal is under way, and the removal %s', async (who, how) => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    const reader = who === 'this process' ? fx.store : new VaultStore(fx.vault, fx.state);
    const save = (fx.store as any).saveSeal.bind(fx.store);
    let racing: Promise<unknown> | undefined;
    vi.spyOn(fx.store as any, 'saveSeal').mockImplementation(async (...args: unknown[]) => {
      const seal = args[1] as { removed: boolean; removing?: true };
      if (racing && seal.removed && !seal.removing && how === 'cannot be finished') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      await save(...args);
      if (!seal.removed || racing) return;
      // The removal is recorded and the note is still in place: a fetch reads both right now.
      let seen!: () => void;
      const read = new Promise<void>(resolve => { seen = resolve; });
      const witness = (reader as any).witnessNote.bind(reader);
      vi.spyOn(reader as any, 'witnessNote').mockImplementation(async (...look: unknown[]) => { seen(); return witness(...look); });
      racing = new VaultScope(reader, 'internal').read(PATH).catch(() => undefined);
      await read;
      // In this process the fetch cannot take the lock and gives up. Another process waits for the removal to end.
      if (who === 'this process') await racing;
    });
    await internal.remove(PATH, note.hash);
    await racing;
    vi.restoreAllMocks();
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
  });

  it('stays restorable when a look could not reach its path at all', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await internal.remove(PATH, note.hash);
    // A fault of the host says nothing about what is at the path.
    await chmod(fx.vault, 0o000);
    try {
      await expect(internal.read(PATH)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await internal.history(PATH)).toEqual([]);
    } finally { await chmod(fx.vault, 0o755); }
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
  });

  it('is recorded as removed, with the hash of what was removed and no longer as being removed, once it is deleted', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await internal.remove(PATH, note.hash);
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    expect(record).toMatchObject({ removed: true, took: note.hash });
    expect(record).not.toHaveProperty('removing');
  });

  it('is no longer recorded with the hash of what was removed once it is restored', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await internal.restore(PATH, (await internal.history(PATH))[0]!.version, '');
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    expect(record.removed).toBe(false);
    expect(record).not.toHaveProperty('took');
  });

  it('is seen as still in place after a removal that was cut short before the note was deleted', async () => {
    const versions = await edited();
    // The record of the removal was written, and the server stopped before it deleted the note.
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    await writeFile(sealFile(), JSON.stringify({ ...record, removed: true, removing: true, took: (await fx.store.read(PATH)).hash }));
    await scope('internal').list();
    expect(await scope('internal').history(PATH)).toEqual(versions);
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toEqual(record);
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it('takes a removal that was cut short as undone when a look saw the note and the path cannot be checked afterwards', async () => {
    const versions = await edited();
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    await writeFile(sealFile(), JSON.stringify({ ...record, removed: true, removing: true, took: (await fx.store.read(PATH)).hash }));
    const real = (fx.store as any).record.bind(fx.store);
    vi.spyOn(fx.store as any, 'record').mockImplementationOnce(async (...args: unknown[]) => {
      // The listing has read the note. A fault of the host then hides the vault while its record is written.
      await chmod(fx.vault, 0o000);
      try { return await real(...args); } finally { await chmod(fx.vault, 0o755); }
    });
    await scope('internal').list();
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it('stays restorable after a removal that was cut short right after the note was deleted', async () => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await internal.remove(PATH, note.hash);
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    await writeFile(sealFile(), JSON.stringify({ ...record, removing: true }));
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toMatchObject({ removed: false });
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).not.toHaveProperty('removing');
  });

  /** Makes the store's next removal succeed while its record cannot be finished: it stays marked as under way. */
  function failFinishing(store: VaultStore) {
    const save = (store as any).saveSeal.bind(store);
    return vi.spyOn(store as any, 'saveSeal').mockImplementation(async (...args: unknown[]) => {
      const seal = args[1] as { removed: boolean; removing?: true };
      if (seal.removed && !seal.removing) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return save(...args);
    });
  }

  it('has its history closed when it came back after a removal that could not be finished, was seen while the lock was taken, and was deleted in Obsidian', async () => {
    await edited();
    const internal = scope('internal');
    const failing = failFinishing(fx.store);
    const removed = await internal.read(PATH);
    await internal.remove(PATH, removed.hash);
    failing.mockRestore();
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toMatchObject({ removed: true, removing: true, took: removed.hash });
    const versions = await fx.store.history(PATH);
    expect(await internal.history(PATH)).toEqual(versions);
    await inObsidian(text('internal', '# Plan\nput back'));
    await mkdir(lock());
    await internal.list();
    await unlink(join(fx.vault, PATH));
    // What the listing saw counts as written, and is written once the lock is free.
    expect(await internal.history(PATH)).toEqual([]);
    await rmdir(lock());
    await internal.list();
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toMatchObject({ removed: false });
    expect(await new VaultScope(new VaultStore(fx.vault, fx.state), 'internal').history(PATH)).toEqual([]);
  });

  it('stays restorable when a listing read it before a removal that could not be finished, and writes its record afterwards', async () => {
    await edited();
    await fx.store.write('Zz.md', text('internal', '# Last'), '');
    const note = await fx.store.read(PATH);
    const read = fx.store.read.bind(fx.store);
    const other = new VaultStore(fx.vault, fx.state);
    failFinishing(other);
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      // The listing has read the plan and is further on when another process removes it.
      if (!done && args[0] === 'Zz.md' && args[1] === undefined) {
        done = true;
        await new VaultScope(other, 'internal').remove(PATH, note.hash);
      }
      return read(...args);
    });
    const internal = scope('internal');
    await internal.list();
    expect(done).toBe(true);
    const history = await internal.history(PATH);
    expect(history).toHaveLength(3);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
  });

  it.each([
    ['a folder', 'before the create settled on its file'],
    ['a symbolic link', 'before the create settled on its file'],
    ['a folder', 'while the create was saving its temporary file'],
    ['a symbolic link', 'while the create was saving its temporary file'],
  ])('has its history closed when %s took its place %s, and that was deleted afterwards', async (what, moment) => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const versions = await fx.store.history(PATH);
    const place = join(fx.vault, PATH);
    // The create has looked at the empty path, and something takes the path before the create gets on.
    const step = moment.startsWith('before') ? 'looked' : 'closeGone';
    const real = (fx.store as any)[step].bind(fx.store);
    vi.spyOn(fx.store as any, step).mockImplementationOnce(async (...args: unknown[]) => {
      const result = await real(...args);
      if (what === 'a folder') await mkdir(place);
      else await symlink(join(fx.vault, 'Elsewhere.md'), place);
      return result;
    });
    await expect(internal.write(PATH, text('internal', '# Plan\nnew'), '')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await (what === 'a folder' ? rmdir(place) : unlink(place));
    await expectClosed(versions);
  });

  it.each(['a folder', 'a symbolic link'])('has its history closed when a listing found %s in its place and that was deleted afterwards', async what => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const versions = await fx.store.history(PATH);
    const place = join(fx.vault, PATH);
    if (what === 'a folder') await mkdir(place);
    else await symlink(join(fx.vault, 'Elsewhere.md'), place);
    await internal.list();
    await (what === 'a folder' ? rmdir(place) : unlink(place));
    await expectClosed(versions);
  });

  it('has its history closed when it came back, was removed again by another process and put back again while a listing was reading it, and was deleted later', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const back = text('internal', '# Plan\nput back');
    await inObsidian(back);
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      // The listing has read the record of the first removal and is about to read the plan.
      if (!done && args[0] === PATH && args[1] === undefined) {
        done = true;
        await other.remove(PATH, sha(back));
        await inObsidian(text('internal', '# Plan\nput back again'));
      }
      return read(...args);
    });
    await internal.list();
    expect(done).toBe(true);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(4);
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it('keeps a raise that a listing read in a look it had to repeat', async () => {
    const versions = await edited();
    await inObsidian(text('secret', '# Plan\nraised'));
    const read = fx.store.read.bind(fx.store);
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (done || args[0] !== PATH || args[1] !== undefined) return read(...args);
      done = true;
      const note = await read(...args);
      // Before the look is over the record is saved again, and the owner lowers the label.
      await writeFile(sealFile(), await readFile(sealFile()));
      await inObsidian(text('internal', '# Plan\nlowered again'));
      return note;
    });
    await scope('internal').list();
    expect(done).toBe(true);
    await expectClosed(versions);
  });

  it.each(['after the listing', 'before the listing wrote down what it saw'])('has its history closed when another process removed it and Obsidian put it back while a listing was reading it, and it was deleted %s', async when => {
    await edited();
    const first = await fx.store.read(PATH);
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      // The listing has read the record of the plan and is about to read the plan itself.
      if (!done && args[0] === PATH && args[1] === undefined) {
        done = true;
        await other.remove(PATH, first.hash);
        await inObsidian(text('internal', '# Plan\nput back'));
      }
      return read(...args);
    });
    if (when !== 'after the listing') {
      const witness = (fx.store as any).witnessScan.bind(fx.store);
      vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
        await unlink(join(fx.vault, PATH));
        return witness(...looks);
      });
    }
    await scope('internal').list();
    expect(done).toBe(true);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    if (when === 'after the listing') await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it.each(['free', 'taken'])('has its history closed when another process removed it and Obsidian put it back during each of the three reads of a listing, the lock was %s afterwards, and it was deleted before the listing wrote down what it saw', async lockWas => {
    await edited();
    let current = (await fx.store.read(PATH)).hash;
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let rounds = 0;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      // The listing has read the record of the plan and is about to read the plan itself, each of the three times.
      if (args[0] === PATH && args[1] === undefined && rounds < 3) {
        rounds += 1;
        await other.remove(PATH, current);
        const back = text('internal', `# Plan\nput back ${rounds}`);
        await inObsidian(back);
        current = sha(back);
        if (rounds === 3 && lockWas === 'taken') await mkdir(lock());
      }
      return read(...args);
    });
    const witness = (fx.store as any).witnessScan.bind(fx.store);
    vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
      await unlink(join(fx.vault, PATH));
      return witness(...looks);
    });
    const internal = scope('internal');
    await internal.list();
    vi.restoreAllMocks();
    expect(rounds).toBe(3);
    // What the listing saw counts as written, also while it cannot be.
    expect(await internal.history(PATH)).toEqual([]);
    if (lockWas === 'taken') await rmdir(lock());
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(5);
    await expectClosed(versions);
    await internal.list();
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toMatchObject({ removed: false });
  });

  it('has its history closed when it was removed through MCP and replaced in Obsidian during a read of a listing, and what replaced it was deleted before the listing read it again', async () => {
    await edited();
    const first = await fx.store.read(PATH);
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let rounds = 0;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (args[0] !== PATH || args[1] !== undefined) return read(...args);
      rounds += 1;
      if (rounds > 1) return read(...args);
      // The listing has read the record of the plan and is about to read the plan itself.
      await other.remove(PATH, first.hash);
      await inObsidian(text('internal', '# Plan\nreplaced'));
      const seen = await read(...args);
      await unlink(join(fx.vault, PATH));
      return seen;
    });
    await scope('internal').list();
    vi.restoreAllMocks();
    expect(rounds).toBe(2);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    await expectClosed(versions);
  });

  it.each([
    'the third read found what replaced it, and that was deleted before the listing read it with the lock',
    'the read with the lock was the first to find what replaced it, and that was deleted before the listing wrote down what it saw',
  ])('has its history closed when two edits and then its removal through MCP saved its record during each of the three reads of a listing, %s', async how => {
    await edited();
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    const early = how.startsWith('the third read');
    let rounds = 0;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (args[0] !== PATH || args[1] !== undefined || rounds === 3) return read(...args);
      rounds += 1;
      const now = await read(...args);
      if (rounds < 3) {
        await other.write(PATH, text('internal', `# Plan\nedit ${rounds}`), now.hash);
        return now;
      }
      // The plan is removed and replaced right before the third read, or right after it.
      await other.remove(PATH, now.hash);
      await inObsidian(text('internal', '# Plan\nreplaced'));
      if (!early) return now;
      const seen = await read(...args);
      await unlink(join(fx.vault, PATH));
      return seen;
    });
    if (!early) {
      const witness = (fx.store as any).witnessScan.bind(fx.store);
      vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
        await unlink(join(fx.vault, PATH));
        return witness(...looks);
      });
    }
    await scope('internal').list();
    vi.restoreAllMocks();
    expect(rounds).toBe(3);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(5);
    await expectClosed(versions);
  });

  it('stays restorable when two edits and then its removal through MCP saved its record during each of the three reads of a listing', async () => {
    await edited();
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let rounds = 0;
    let removed = '';
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (args[0] !== PATH || args[1] !== undefined || rounds === 3) return read(...args);
      rounds += 1;
      const now = await read(...args);
      // The listing has read the plan, and another process saves the record again before the listing checks it.
      if (rounds < 3) await other.write(PATH, text('internal', `# Plan\nedit ${rounds}`), now.hash);
      else await other.remove(PATH, removed = now.hash);
      return now;
    });
    const internal = scope('internal');
    await internal.list();
    vi.restoreAllMocks();
    expect(rounds).toBe(3);
    const history = await internal.history(PATH);
    expect(history).toHaveLength(5);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(removed);
  });

  it('stays restorable when another process starts removing it again right after a listing has read the record of its earlier removal', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const back = text('internal', '# Plan\nput back');
    await inObsidian(back);
    const otherStore = new VaultStore(fx.vault, fx.state);
    const save = (otherStore as any).saveSeal.bind(otherStore);
    let underWay!: () => void;
    const marked = new Promise<void>(resolve => { underWay = resolve; });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(otherStore as any, 'saveSeal').mockImplementation(async (...args: unknown[]) => {
      await save(...args);
      // The second removal is on record as under way, and waits before it deletes the note.
      if ((args[1] as { removing?: true }).removing) { underWay(); await gate; }
    });
    const load = (fx.store as any).loadSeal.bind(fx.store);
    let removal: Promise<unknown> | undefined;
    vi.spyOn(fx.store as any, 'loadSeal').mockImplementation(async (...args: unknown[]) => {
      const seal = await load(...args);
      if (!removal) {
        // The listing has read the record of the first removal. The second removal begins before it reads on.
        removal = new VaultScope(otherStore, 'internal').remove(PATH, sha(back));
        await marked;
      }
      return seal;
    });
    const witness = (fx.store as any).witnessScan.bind(fx.store);
    vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
      finish();
      await removal;
      return witness(...looks);
    });
    await internal.list();
    vi.restoreAllMocks();
    const history = await internal.history(PATH);
    expect(history).toHaveLength(4);
    expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(sha(back));
  });

  it('has its history closed when a listing could not tell whether its record changed while it was removed through MCP and replaced in Obsidian, and what replaced it was deleted before the listing wrote down what it saw', async () => {
    await edited();
    const first = await fx.store.read(PATH);
    // A fault of the host that passes: the listing cannot find the saved versions when it starts.
    vi.spyOn(fx.store as any, 'historyRoot').mockRejectedValueOnce(Object.assign(new Error('input/output error'), { code: 'EIO' }));
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (!done && args[0] === PATH && args[1] === undefined) {
        done = true;
        await other.remove(PATH, first.hash);
        await inObsidian(text('internal', '# Plan\nreplaced'));
      }
      return read(...args);
    });
    const witness = (fx.store as any).witnessScan.bind(fx.store);
    vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
      await unlink(join(fx.vault, PATH));
      return witness(...looks);
    });
    await scope('internal').list();
    vi.restoreAllMocks();
    expect(done).toBe(true);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    await expectClosed(versions);
  });

  it('has its history closed when a listing could not tell whether its record changed while a removal that was cut short was on record, it was removed through MCP again and the same content was put back in Obsidian, and that was deleted before the listing wrote down what it saw', async () => {
    await edited();
    const first = await fx.store.read(PATH);
    expect(sha(first.content)).toBe(first.hash);
    // A removal that stopped before it deleted the note is still on record as under way.
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    await writeFile(sealFile(), JSON.stringify({ ...record, removed: true, removing: true, took: first.hash }));
    // A fault of the host that passes: the listing cannot find the saved versions when it starts.
    vi.spyOn(fx.store as any, 'historyRoot').mockRejectedValueOnce(Object.assign(new Error('input/output error'), { code: 'EIO' }));
    const read = fx.store.read.bind(fx.store);
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    let done = false;
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (!done && args[0] === PATH && args[1] === undefined) {
        done = true;
        await other.remove(PATH, first.hash);
        await inObsidian(first.content);
      }
      return read(...args);
    });
    const witness = (fx.store as any).witnessScan.bind(fx.store);
    vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
      await unlink(join(fx.vault, PATH));
      return witness(...looks);
    });
    await scope('internal').list();
    vi.restoreAllMocks();
    expect(done).toBe(true);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    await expectClosed(versions);
  });

  it('is read once by the look that finds it back in place', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await inObsidian(text('internal', '# Plan\nput back'));
    const read = vi.spyOn(fx.store, 'read');
    await internal.list();
    expect(read.mock.calls.filter(([path]) => path === PATH)).toHaveLength(1);
    expect(JSON.parse(await readFile(sealFile(), 'utf8')).removed).toBe(false);
  });

  it('has its history closed when a listing saw it back in place and Obsidian deleted it before the record was written', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const versions = await fx.store.history(PATH);
    await inObsidian(text('internal', '# Plan\nput back'));
    const real = (fx.store as any).record.bind(fx.store);
    vi.spyOn(fx.store as any, 'record').mockImplementationOnce(async (...args: unknown[]) => {
      await unlink(join(fx.vault, PATH));
      return real(...args);
    });
    await internal.list();
    await expectClosed(versions);
    expect(JSON.parse(await readFile(sealFile(), 'utf8')).removed).toBe(false);
  });

  it('stays restorable when it is removed through MCP while a listing that read it is still writing its record', async () => {
    await edited();
    const raised = text('confidential', '# Plan\nraised');
    await inObsidian(raised);
    const real = (fx.store as any).record.bind(fx.store);
    vi.spyOn(fx.store as any, 'record').mockImplementationOnce(async (...args: unknown[]) => {
      // Another process removes the note after the listing has read it.
      await new VaultScope(new VaultStore(fx.vault, fx.state), 'confidential').remove(PATH, sha(raised));
      return real(...args);
    });
    await scope('internal').list();
    const confidential = scope('confidential');
    const history = await confidential.history(PATH);
    expect(history).toHaveLength(3);
    expect((await confidential.restore(PATH, history[0]!.version, '')).hash).toBe(sha(raised));
  });

  it('has its history closed when it was removed through MCP, seen back in place and then deleted in Obsidian', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await inObsidian(text('internal', '# Plan\nput back at the same level'));
    await internal.list();
    await unlink(join(fx.vault, PATH));
    await expectClosed(await fx.store.history(PATH));
  });

  it('has its history closed when a removal through MCP failed before the note was gone and Obsidian deleted it later', async () => {
    const versions = await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    await chmod(fx.vault, 0o555);
    try { await expect(internal.remove(PATH, note.hash)).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { await chmod(fx.vault, 0o755); }
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
    for (const clearance of CLEARANCES) expect(await scope(clearance).history(PATH)).toEqual([]);
  });

  it('has its history closed when no record says how it went, as an earlier version left it', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await unlink(sealFile());
    await expectClosed(await fx.store.history(PATH));
    expect(await fx.store.history(PATH)).toHaveLength(3);
  });
});

describe('a label raised outside MCP', () => {
  it.each([
    { from: 'public', raised: 'internal', loses: ['public'], keeps: ['internal', 'confidential'] },
    { from: 'internal', raised: 'confidential', loses: ['public', 'internal'], keeps: ['confidential'] },
    { from: 'internal', raised: 'secret', loses: ['public', 'internal', 'confidential'], keeps: [] },
  ] as const)('closes earlier versions below $raised for good once any connection has listed the vault', async ({ from, raised, loses, keeps }) => {
    const versions = await edited(from);
    await inObsidian(text(raised, '# Plan\nraised'));
    await scope('public').list();
    await inObsidian(text(from, '# Plan\nlowered again'));
    await expectClosed(versions, loses);
    for (const clearance of keeps) expect(await scope(clearance).history(PATH)).toEqual(versions);
    const lowered = await scope(from).read(PATH);
    await scope(from).write(PATH, text(from, '# Plan\nedited after'), lowered.hash);
    expect((await scope(from).history(PATH)).map(entry => entry.hash)).toEqual([lowered.hash]);
  });

  it('is recorded when a connection asks for the history of the note while it is hidden', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    expect(await scope('internal').history(PATH)).toEqual([]);
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it('is recorded when a connection tries to restore a version while the note is hidden', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await expect(scope('internal').restore(PATH, versions[0]!.version)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
  });

  it.each([
    ['fetches the note', (hash: string) => scope('internal').read(PATH)],
    ['tries to remove the note', (hash: string) => scope('internal').remove(PATH, hash)],
    ['tries to overwrite the note with its old hash', (hash: string) => scope('internal').write(PATH, '# Plan\nmine', hash)],
    ['tries to overwrite the note without a hash', (hash: string) => scope('internal').write(PATH, '# Plan\nmine')],
  ] as const)('is recorded when a connection %s while it is hidden', async (_name, attempt) => {
    const versions = await edited();
    const before = (await scope('internal').read(PATH)).hash;
    await inObsidian(text('confidential', '# Plan\nraised'));
    await expect(attempt(before)).rejects.toBeDefined();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it.each([
    ['a stale hash', 'STALE_WRITE', (raised: string) => scope('confidential').write(PATH, text('confidential', '# Plan\nmine'), 'f'.repeat(64))],
    ['a lower label', 'SENSITIVITY_REFUSED', (raised: string) => scope('confidential').write(PATH, text('internal', '# Plan\nmine'), sha(raised))],
    ['a stale hash on removal', 'STALE_WRITE', (raised: string) => scope('confidential').remove(PATH, 'f'.repeat(64))],
  ] as const)('is recorded when a connection that may read the note is refused for %s', async (_name, code, attempt) => {
    const versions = await edited();
    const raised = text('confidential', '# Plan\nraised');
    await inObsidian(raised);
    await expect(attempt(raised)).rejects.toMatchObject({ code });
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it.each(['write', 'removal'])('is recorded when it happens while a %s is saving the previous version', async how => {
    await edited();
    const internal = scope('internal');
    const note = await internal.read(PATH);
    const real = (fx.store as any).backup.bind(fx.store);
    vi.spyOn(fx.store as any, 'backup').mockImplementationOnce(async (...args: unknown[]) => {
      await real(...args);
      await inObsidian(text('confidential', '# Plan\nraised'));
    });
    const attempt = how === 'write' ? internal.write(PATH, text('internal', '# Plan\nfourth'), note.hash) : internal.remove(PATH, note.hash);
    await expect(attempt).rejects.toMatchObject({ code: 'STALE_WRITE' });
    await inObsidian(text('internal', '# Plan\nlowered again'));
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    await expectClosed(versions, ['public', 'internal']);
  });

  it('is recorded when the scan that saw it then fails on a fault of the host', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await writeFile(join(fx.vault, 'Zz.md'), '# Read after the plan');
    await chmod(join(fx.vault, 'Zz.md'), 0o000);
    try { await expect(scope('internal').list()).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { await chmod(join(fx.vault, 'Zz.md'), 0o644); }
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it('answers a history call from the one look it takes at the note', async () => {
    const versions = await edited();
    const real = (fx.store as any).witnessNote.bind(fx.store);
    // The owner raises the label right after the call has looked at the note.
    vi.spyOn(fx.store as any, 'witnessNote').mockImplementationOnce(async (...args: unknown[]) => {
      await real(...args);
      await inObsidian(text('confidential', '# Plan\nraised'));
    });
    expect(await scope('internal').history(PATH)).toEqual(versions);
    // The next call looks again, sees the raise and records it.
    expect(await scope('internal').history(PATH)).toEqual([]);
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
  });

  it('holds a raise that a listing saw while the saved versions could not be listed', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await chmod(join(fx.state, 'history'), 0o000);
    try { await scope('internal').list(); }
    finally { await chmod(join(fx.state, 'history'), 0o755); }
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it('answers a write with what it wrote when the note is replaced right after by one above the clearance', async () => {
    const mine = text('internal', '# New\nmine');
    const read = fx.store.read.bind(fx.store);
    let reads = 0;
    // The store reads the path before the write, before the rename and after it: the third read is the last one.
    vi.spyOn(fx.store, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
      if (args[1] === undefined && ++reads === 3) await writeFile(join(fx.vault, 'New.md'), text('confidential', '# Hidden title\nHIDDEN_BODY'));
      return read(...args);
    });
    const written = await scope('internal').write('New.md', mine, '');
    expect(reads).toBe(3);
    expect(JSON.stringify(written)).not.toMatch(/Hidden title|HIDDEN_BODY/);
    expect(written).toMatchObject({ path: 'New.md', title: 'New', sensitivity: 'internal', hash: sha(mine), content: mine });
  });

  it('is recorded when a connection raises the label through MCP', async () => {
    await edited();
    const note = await scope('confidential').read(PATH);
    await scope('confidential').write(PATH, text('confidential', '# Plan\nraised'), note.hash);
    await inObsidian(text('internal', '# Plan\nlowered again'));
    const all = await fx.store.history(PATH);
    expect(all).toHaveLength(3);
    await expectClosed(all, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(all);
  });

  it('does not fail a completed write when the record cannot be saved, and records the raise at the next listing', async () => {
    const versions = await edited();
    const note = await scope('confidential').read(PATH);
    const record = vi.spyOn(fx.store as any, 'recordSeen').mockRejectedValueOnce(new Error('disk fault'));
    expect((await scope('confidential').write(PATH, text('confidential', '# Plan\nraised'), note.hash)).sensitivity).toBe('confidential');
    record.mockRestore();
    await scope('public').list();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
  });

  it('closes nothing when the label seen cannot be read', async () => {
    const versions = await edited();
    await inObsidian('---\nsensitivity: conf\n# Plan\nhalf typed');
    expect(await scope('internal').list()).not.toContainEqual(expect.objectContaining({ path: PATH }));
    expect(await scope('internal').history(PATH)).toEqual([]);
    await inObsidian(text('internal', '# Plan\nfinished typing'));
    expect(await scope('internal').history(PATH)).toEqual(versions);
  });
});

describe('the record kept beside the saved versions', () => {
  it('closes everything when it cannot be read, and the next write keeps it closed', async () => {
    const versions = await edited();
    await writeFile(sealFile(), '{ not json');
    await expectClosed(versions);
    const note = await scope('internal').read(PATH);
    await scope('internal').write(PATH, text('internal', '# Plan\nfourth'), note.hash);
    await expectClosed(versions);
    expect((await scope('internal').history(PATH)).map(entry => entry.hash)).toEqual([note.hash]);
    expect(await fx.store.history(PATH)).toHaveLength(3);
  });

  it.each([['an extra field', '{"newest":1,"removed":false,"closed":{},"extra":1}'], ['a negative stamp', '{"newest":-1,"removed":false,"closed":{}}'],
    ['a flag that is not a boolean', '{"newest":1,"removed":"no","closed":{}}'], ['a level that closes nothing', '{"newest":1,"removed":false,"closed":{"public":1}}'],
    ['a list', '[]'], ['nothing', ''], ['bytes that are not UTF-8', Buffer.from([0xff, 0xfe, 0xfd])], ['more than a record holds', ' '.repeat(4096)]] as const)(
    'reads a record with %s as one it cannot trust, and still accepts the next write', async (_name, content) => {
      const versions = await edited();
      await writeFile(sealFile(), content);
      await expectClosed(versions);
      const note = await scope('internal').read(PATH);
      await scope('internal').write(PATH, text('internal', '# Plan\nfourth'), note.hash);
      await expectClosed(versions);
      expect((await scope('internal').history(PATH)).map(entry => entry.hash)).toEqual([note.hash]);
    });

  it('leaves versions saved before records existed as open as their labels allow while the note is in place', async () => {
    const versions = await edited();
    await unlink(sealFile());
    expect(await scope('internal').history(PATH)).toEqual(versions);
    await scope('internal').list();
    expect(JSON.parse(await readFile(sealFile(), 'utf8'))).toMatchObject({ removed: false, closed: { internal: versions[0]!.createdAt } });
    expect(await scope('internal').history(PATH)).toEqual(versions);
    expect(await scope('public').history(PATH)).toEqual([]);
  });

  it('never leaves a saved version ahead of the record when saving stops halfway', async () => {
    await edited();
    const note = await scope('internal').read(PATH);
    const real = (fx.store as any).saveJson.bind(fx.store);
    let calls = 0;
    vi.spyOn(fx.store as any, 'saveJson').mockImplementation(async (...args: unknown[]) => {
      if (++calls === 2) throw new Error('stopped halfway');
      return real(...args);
    });
    await expect(scope('internal').write(PATH, text('internal', '# Plan\nfourth'), note.hash)).rejects.toThrow('stopped halfway');
    vi.restoreAllMocks();
    const record = JSON.parse(await readFile(sealFile(), 'utf8'));
    const stamps = (await readdir(historyDir())).filter(file => /^\d+-/.test(file)).map(file => Number(file.split('-')[0]));
    expect(Math.max(...stamps)).toBeLessThanOrEqual(record.newest);
    expect((await scope('internal').read(PATH)).hash).toBe(note.hash);
  });

  it('closes one note\'s history when its record cannot be used, and keeps every other call answering', async () => {
    const versions = await edited();
    await unlink(sealFile());
    await mkdir(sealFile());
    expect((await scope('internal').list()).map(note => note.path)).toContain(PATH);
    expect(await scope('internal').search('Plan')).toHaveLength(1);
    await expectClosed(versions);
    await inObsidian(text('confidential', '# Plan\nraised'));
    const missing = await scope('internal').restore('Never.md', UNKNOWN).catch(error => error);
    const hidden = await scope('internal').restore(PATH, versions[0]!.version).catch(error => error);
    expect({ code: hidden.code, message: hidden.message }).toEqual({ code: missing.code, message: missing.message });
    expect(await scope('internal').history(PATH)).toEqual([]);
    expect(await scope('internal').list()).not.toContainEqual(expect.objectContaining({ path: PATH }));
  });

  it('answers listing, search and history when the state directory cannot be written', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await chmod(fx.state, 0o555);
    try {
      expect((await scope('confidential').list()).map(note => note.path)).toContain(PATH);
      expect(await scope('confidential').search('Plan')).toHaveLength(1);
      expect(await scope('internal').history(PATH)).toEqual([]);
      await expect(scope('internal').read(PATH)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await scope('confidential').history(PATH)).toEqual(versions);
    } finally { await chmod(fx.state, 0o755); }
  });

  it('does not make a listing wait long for a write lock nobody owns', async () => {
    await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await mkdir(lock());
    const started = performance.now();
    expect((await scope('confidential').list()).map(note => note.path)).toContain(PATH);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('does not make a listing wait behind a write that is itself waiting for the lock', async () => {
    await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await mkdir(lock());
    const write = scope('internal').write('Waiting.md', '# Waiting', '');
    const started = performance.now();
    expect((await scope('confidential').list()).map(note => note.path)).toContain(PATH);
    expect(performance.now() - started).toBeLessThan(3_000);
    await rmdir(lock());
    expect((await write).path).toBe('Waiting.md');
  });

  it.each([
    ['a listing', () => scope('confidential').list()],
    ['a fetch', () => scope('internal').read(PATH).catch(() => undefined)],
    ['a history call', () => scope('confidential').history(PATH)],
  ] as const)('holds a raise that %s saw while nobody released the write lock, and writes it down once it can', async (_name, look) => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await mkdir(lock());
    await look();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    expect(await scope('internal').history(PATH)).toEqual([]);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
    await rmdir(lock());
    await scope('public').list();
    expect(JSON.parse(await readFile(sealFile(), 'utf8')).closed).toMatchObject({ confidential: versions[0]!.createdAt });
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it.each(['confidential', 'internal', 'public'] as const)(
    'holds that a removed note was seen back in place, labelled %s, while nobody released the write lock', async label => {
      await edited();
      const internal = scope('internal');
      await internal.remove(PATH, (await internal.read(PATH)).hash);
      const versions = await fx.store.history(PATH);
      await inObsidian(text(label, '# Plan\nput back'));
      await mkdir(lock());
      await scope('confidential').list();
      await scope('confidential').history(PATH);
      await unlink(join(fx.vault, PATH));
      for (const clearance of CLEARANCES) expect(await scope(clearance).history(PATH)).toEqual([]);
      await rmdir(lock());
      await scope('public').list();
      expect(JSON.parse(await readFile(sealFile(), 'utf8')).removed).toBe(false);
      await expectClosed(versions);
      await scope('internal').write(PATH, '# Plan\nfresh', '');
      await expectClosed(versions);
    });

  it('still restores a note that was removed through MCP after a look that could not write its record', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await inObsidian(text('internal', '# Plan\nput back'));
    await mkdir(lock());
    await internal.list();
    await rmdir(lock());
    // Another process removes the note again before this one has written down that it was back.
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    const back = await other.read(PATH);
    await other.remove(PATH, back.hash);
    expect((await internal.history(PATH))[0]!.hash).toBe(back.hash);
    await internal.list();
    const newest = (await internal.history(PATH))[0]!;
    expect(newest.hash).toBe(back.hash);
    expect((await internal.restore(PATH, newest.version, '')).hash).toBe(back.hash);
  });

  it('closes only what was saved before the raise when another process saves a version before the record catches up', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await mkdir(lock());
    await scope('confidential').list();
    await rmdir(lock());
    await inObsidian(text('internal', '# Plan\nlowered again'));
    const other = new VaultScope(new VaultStore(fx.vault, fx.state), 'internal');
    const lowered = await other.read(PATH);
    await other.write(PATH, text('internal', '# Plan\nedited after'), lowered.hash);
    await scope('public').list();
    expect((await scope('internal').history(PATH)).map(entry => entry.hash)).toEqual([lowered.hash]);
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toHaveLength(3);
  });

  it('holds a raise that a refused write saw while the record could not be saved', async () => {
    const versions = await edited();
    const before = (await scope('internal').read(PATH)).hash;
    await inObsidian(text('confidential', '# Plan\nraised'));
    await chmod(historyDir(), 0o555);
    try {
      await expect(scope('internal').write(PATH, text('internal', '# Plan\nmine'), before)).rejects.toBeDefined();
      await inObsidian(text('internal', '# Plan\nlowered again'));
      expect(await scope('internal').history(PATH)).toEqual([]);
    } finally { await chmod(historyDir(), 0o755); }
    await expectClosed(versions, ['public', 'internal']);
    expect(await scope('confidential').history(PATH)).toEqual(versions);
  });

  it('applies what a look still owes when another call writes it down while the history is being read', async () => {
    const versions = await edited();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await mkdir(lock());
    await scope('internal').list();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    let walking = false;
    const walk = (fx.store as any).visibleVersions.bind(fx.store);
    vi.spyOn(fx.store as any, 'visibleVersions').mockImplementation(async (...args: unknown[]) => {
      walking = true;
      try { return await walk(...args); } finally { walking = false; }
    });
    const load = (fx.store as any).loadSeal.bind(fx.store);
    vi.spyOn(fx.store as any, 'loadSeal').mockImplementation(async (...args: unknown[]) => {
      const seal = await load(...args);
      // The record was read as it stood; before the walk goes on, another call saves what was owed and forgets it.
      if (walking) { walking = false; await (fx.store as any).sealOf(args[0]); }
      return seal;
    });
    expect(await scope('internal').history(PATH)).toEqual([]);
    vi.restoreAllMocks();
    await rmdir(lock());
    await expectClosed(versions, ['public', 'internal']);
  });

  it.each([0, 1])('still writes the other records of a scan when one of them cannot be saved (case %s)', async failing => {
    const paths = ['First.md', 'Second.md'];
    for (const path of paths) {
      let note = await scope('internal').write(path, text('internal', '# Note\nfirst'), '');
      note = await scope('internal').write(path, text('internal', '# Note\nsecond'), note.hash);
      await writeFile(join(fx.vault, path), text('confidential', '# Note\nraised'));
    }
    await chmod(historyDir(paths[failing]), 0o555);
    try { await scope('public').list(); }
    finally { await chmod(historyDir(paths[failing]), 0o755); }
    const saved = JSON.parse(await readFile(sealFile(paths[1 - failing]), 'utf8'));
    expect(saved.closed.confidential).toBe(saved.newest);
  });

  it('walks the saved versions without keeping their content', async () => {
    await edited();
    const current = await fx.store.read(PATH);
    for (const walked of [await (fx.store as any).visibleVersions(PATH, 'internal', current), await (fx.store as any).versions(PATH)]) {
      expect(walked).toHaveLength(2);
      for (const entry of walked) expect(Object.keys(entry).sort()).toEqual(['createdAt', 'hash', 'version']);
    }
  });

  it('keeps saved versions in order when the clock stands still and then runs backwards', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    const internal = scope('internal');
    const first = await internal.write(PATH, '# Plan\nfirst', '');
    const second = await internal.write(PATH, '# Plan\nsecond', first.hash);
    const third = await internal.write(PATH, '# Plan\nthird', second.hash);
    now.mockReturnValue(1_000);
    await internal.write(PATH, '# Plan\nfourth', third.hash);
    const history = await internal.history(PATH);
    expect(history.map(entry => entry.hash)).toEqual([third.hash, second.hash, first.hash]);
    expect(history.map(entry => entry.createdAt)).toEqual([5_002, 5_001, 5_000]);
  });
});

describe('a version that an earlier build saved after the record was written', () => {
  /** An earlier build saves a version and leaves the record as it was. */
  async function editedByEarlierBuild() {
    await edited();
    const record = await readFile(sealFile(), 'utf8');
    await scope('internal').write(PATH, text('internal', '# Plan\nfourth'), (await fx.store.read(PATH)).hash);
    await writeFile(sealFile(), record);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    expect(JSON.parse(record).newest).toBeLessThan(versions[0]!.createdAt);
    return versions;
  }

  it('is closed with the others once the label is raised, also after it is lowered again', async () => {
    const versions = await editedByEarlierBuild();
    await inObsidian(text('confidential', '# Plan\nraised'));
    await scope('internal').list();
    await inObsidian(text('internal', '# Plan\nlowered'));
    await expectClosed(versions, ['public', 'internal']);
  });

  it('is closed with the others when the note is deleted in Obsidian and created again through MCP', async () => {
    const versions = await editedByEarlierBuild();
    await unlink(join(fx.vault, PATH));
    await scope('internal').write(PATH, '# Plan\nfresh', '');
    await expectClosed(versions);
  });

  /** The path was seen confidential when the record was written; the owner lowered it and an earlier build saved a version. */
  async function loweredAndEditedByEarlierBuild() {
    await edited('confidential');
    const record = await readFile(sealFile(), 'utf8');
    expect(JSON.parse(record).closed.confidential).toBe(JSON.parse(record).newest);
    const lowered = text('internal', '# Plan\nlowered');
    await inObsidian(lowered);
    await scope('internal').write(PATH, text('internal', '# Plan\nfourth'), sha(lowered));
    await writeFile(sealFile(), record);
    const versions = await fx.store.history(PATH);
    expect(versions).toHaveLength(3);
    return versions;
  }

  it('is closed when the label is raised again to a level the record already holds', async () => {
    const versions = await loweredAndEditedByEarlierBuild();
    await inObsidian(text('confidential', '# Plan\nraised again'));
    await scope('internal').list();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    await expectClosed(versions, ['public', 'internal']);
  });

  it('is closed when the label is raised again and the look cannot write its record', async () => {
    const versions = await loweredAndEditedByEarlierBuild();
    await inObsidian(text('confidential', '# Plan\nraised again'));
    await mkdir(lock());
    await scope('internal').list();
    await inObsidian(text('internal', '# Plan\nlowered again'));
    expect(await scope('internal').history(PATH)).toEqual([]);
    await rmdir(lock());
    await expectClosed(versions, ['public', 'internal']);
  });

  it('closes the history of a note that was removed, put back and deleted in Obsidian before the server looked at it again', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const record = await readFile(sealFile(), 'utf8');
    expect(JSON.parse(record).removed).toBe(true);
    // The note is put back, and an earlier build saves a version of it and leaves the record as it was.
    const back = text('internal', '# Plan\nput back');
    await inObsidian(back);
    await internal.write(PATH, text('internal', '# Plan\nedited'), sha(back));
    await writeFile(sealFile(), record);
    const versions = await fx.store.history(PATH);
    expect(JSON.parse(record).newest).toBeLessThan(versions[0]!.createdAt);
    await unlink(join(fx.vault, PATH));
    await expectClosed(versions);
  });

  it('is counted when a look reads which removal the note has come back from', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    const record = await readFile(sealFile(), 'utf8');
    expect(JSON.parse(record).removed).toBe(true);
    // The note is put back, and an earlier build saves a version of it and leaves the record as it was.
    const back = text('internal', '# Plan\nput back');
    await inObsidian(back);
    await internal.write(PATH, text('internal', '# Plan\nedited'), sha(back));
    await writeFile(sealFile(), record);
    const versions = await fx.store.history(PATH);
    expect(JSON.parse(record).newest).toBeLessThan(versions[0]!.createdAt);
    // The listing reads the note, and the note is deleted before the listing writes down what it saw.
    const witness = (fx.store as any).witnessScan.bind(fx.store);
    vi.spyOn(fx.store as any, 'witnessScan').mockImplementationOnce(async (...looks: unknown[]) => {
      await unlink(join(fx.vault, PATH));
      return witness(...looks);
    });
    await internal.list();
    await expectClosed(versions);
  });

  it('is followed by a newer stamp when this build saves the next version', async () => {
    const versions = await editedByEarlierBuild();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await scope('internal').write(PATH, text('internal', '# Plan\nfifth'), (await fx.store.read(PATH)).hash);
    now.mockRestore();
    expect((await fx.store.history(PATH))[0]!.createdAt).toBe(versions[0]!.createdAt + 1);
  });
});
