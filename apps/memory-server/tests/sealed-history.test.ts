import { createHash } from 'node:crypto';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES, type Clearance } from '../src/sensitivity.js';
import { levelsVault, text } from './levels-fixture.js';

let fx: Awaited<ReturnType<typeof levelsVault>>;
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { vi.restoreAllMocks(); await fx.remove(); });

const PATH = 'Plan.md';
const UNKNOWN = `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
const scope = (clearance: Clearance) => new VaultScope(fx.store, clearance);
/** The owner's change in Obsidian: straight to the file, where the server has not looked yet. */
const inObsidian = (content: string) => writeFile(join(fx.vault, PATH), content);
const sealFile = () => join(fx.state, 'history', createHash('sha256').update(PATH).digest('hex'), 'seal.json');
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

  it('has its history closed when it was removed through MCP, seen back in place and then deleted in Obsidian', async () => {
    await edited();
    const internal = scope('internal');
    await internal.remove(PATH, (await internal.read(PATH)).hash);
    await inObsidian(text('confidential', '# Plan\nput back and raised'));
    await internal.list();
    await unlink(join(fx.vault, PATH));
    await expectClosed(await fx.store.history(PATH));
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

  it.each(['{"newest":1,"removed":false,"closed":{},"extra":1}', '{"newest":-1,"removed":false,"closed":{}}',
    '{"newest":1,"removed":"no","closed":{}}', '{"newest":1,"removed":false,"closed":{"public":1}}', '[]', ''])(
    'reads %s as a record it cannot trust', async content => {
      const versions = await edited();
      await writeFile(sealFile(), content);
      await expectClosed(versions);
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
