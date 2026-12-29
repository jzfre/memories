import { createHash } from 'node:crypto';
import { chmod, readdir, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES } from '../src/sensitivity.js';
import { NOTES, VISIBLE, hiddenStrings, levelsVault, text } from './levels-fixture.js';

let fx: Awaited<ReturnType<typeof levelsVault>>;
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { await fx.remove(); });

describe('reading by clearance', () => {
  it.each(CLEARANCES)('lists and searches only what %s may read', async clearance => {
    const scope = new VaultScope(fx.store, clearance);
    expect((await scope.list()).map(note => note.path)).toEqual(VISIBLE[clearance]);
    expect((await scope.search('title', 50)).map(hit => hit.path)).toEqual(VISIBLE[clearance]);
    const raw = JSON.stringify([await scope.list(), await scope.search('title', 50), await scope.search('mark', 50), await scope.search('ALIAS_CONFIDENTIAL')]);
    for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
  });

  it('reads a hidden note exactly like a missing one', async () => {
    const scope = new VaultScope(fx.store, 'internal');
    const missing = await scope.read('Missing.md').catch(error => error);
    for (const path of ['Area/Confidential.md', 'Area/Secret.md', 'Typo.md', 'Broken.md']) {
      const hidden = await scope.read(path).catch(error => error);
      expect({ code: hidden.code, message: hidden.message }).toEqual({ code: missing.code, message: missing.message });
    }
    expect(await scope.read('Internal.md')).toMatchObject({ path: 'Internal.md', sensitivity: 'internal' });
    expect(scope.clearance).toBe('internal');
  });

  it('answers like a missing path when what is at the path cannot be read or classified', async () => {
    const scope = new VaultScope(fx.store, 'confidential');
    const missing = await scope.read('Missing.md').catch(error => error);
    await writeFile(join(fx.vault, 'Large.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await writeFile(join(fx.vault, 'Binary.md'), Buffer.from([0xff, 0xfe, 0xfd]));
    await symlink(join(fx.vault, 'Public.md'), join(fx.vault, 'Link.md'));
    // The last three are other spellings of a note, a folder and an extension: one file on some disks, none on others.
    for (const path of ['Large.md', 'Binary.md', 'Link.md', 'Area/Secret.md/x.md', 'Public.md/x.md', 'Area/Missing.md/x.md', 'public.md', 'area/Confidential.md', 'Internal.MD']) {
      const error = await scope.read(path).catch(caught => caught);
      expect({ path, code: error.code, message: error.message }).toEqual({ path, code: missing.code, message: missing.message });
    }
    await expect(scope.read('../outside.md')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(fx.store.read('Large.md')).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
    await expect(fx.store.read('Link.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(fx.store.read('Area/Secret.md/x.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  });

  it.each(CLEARANCES)('lists and searches for %s past files the server cannot read', async clearance => {
    await writeFile(join(fx.vault, 'Large.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await writeFile(join(fx.vault, 'Binary.md'), Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(join(fx.vault, 'Back\\slash.md'), '# Odd name');
    const scope = new VaultScope(fx.store, clearance);
    expect((await scope.list()).map(note => note.path)).toEqual(VISIBLE[clearance]);
    expect((await scope.search('title', 50)).map(hit => hit.path)).toEqual(VISIBLE[clearance]);
    const raw = JSON.stringify([await scope.list(), await scope.search('name', 50), await scope.search('Large', 50)]);
    for (const hidden of ['Large', 'Binary', 'slash', 'Odd name']) expect(raw).not.toContain(hidden);
  });

  it.each(CLEARANCES)('fails listing and search for %s on a fault that is not one file\'s, instead of serving a smaller vault', async clearance => {
    await chmod(join(fx.vault, 'Internal.md'), 0o000);
    const scope = new VaultScope(fx.store, clearance);
    await expect(scope.list()).rejects.toMatchObject({ code: 'EACCES' });
    await expect(scope.search('title')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(fx.store.scan()).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('names the files it cannot read in the operator scan and still fails the strict operator listing', async () => {
    await writeFile(join(fx.vault, 'Large.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await writeFile(join(fx.vault, 'Area', 'Binary.md'), Buffer.from([0xff, 0xfe, 0xfd]));
    const scan = await fx.store.scan();
    expect(scan.unreadable).toEqual(['Area/Binary.md', 'Large.md']);
    expect(scan.notes.map(note => note.path)).toEqual(Object.keys(NOTES));
    await expect(fx.store.list()).rejects.toMatchObject({ code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
    await unlink(join(fx.vault, 'Area', 'Binary.md'));
    await expect(fx.store.list()).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
  });

  it('keeps unscoped store access complete for maintenance and the operator', async () => {
    expect((await fx.store.list()).map(note => [note.path, note.sensitivity])).toEqual([
      ['Area/Confidential.md', 'confidential'], ['Area/Secret.md', 'secret'], ['Broken.md', 'secret'],
      ['Internal.md', 'internal'], ['Public.md', 'public'], ['Typo.md', 'secret'], ['Unlabeled.md', 'internal']]);
  });
});

describe('writing by clearance', () => {
  const refused = { code: 'SENSITIVITY_REFUSED' };

  it('creates at or below clearance and refuses anything above it', async () => {
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    expect((await internal.write('New public.md', text('public', '# P'), '')).sensitivity).toBe('public');
    expect((await internal.write('New plain.md', '# No label', '')).sensitivity).toBe('internal');
    expect((await confidential.write('New conf.md', text('confidential', '# C'), '')).sensitivity).toBe('confidential');
    await expect(internal.write('Up.md', text('confidential', '# C'), '')).rejects.toMatchObject(refused);
    for (const content of [text('secret', '# S'), text('confidental', '# Typo'), '---\nsensitivity: internal\n# unclosed'])
      await expect(confidential.write('Top.md', content, '')).rejects.toMatchObject(refused);
    for (const path of ['Up.md', 'Top.md']) await expect(fx.store.read(path)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('raises a label up to clearance and never lowers one', async () => {
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    const pub = await internal.read('Public.md');
    expect((await internal.write('Public.md', text('internal', '# Raised'), pub.hash)).sensitivity).toBe('internal');
    const conf = await confidential.read('Area/Confidential.md');
    for (const lower of [text('internal', '# Lowered'), '# Label removed', text('public', '# Lowered')])
      await expect(confidential.write('Area/Confidential.md', lower, conf.hash)).rejects.toMatchObject(refused);
    expect((await fx.store.read('Area/Confidential.md')).hash).toBe(conf.hash);
    expect(await fx.store.history('Area/Confidential.md')).toEqual([]);
    const note = await confidential.read('Internal.md');
    await confidential.write('Internal.md', text('confidential', '# Raised'), note.hash);
    await expect(internal.read('Internal.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses every write and removal on a hidden path without touching it', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const secret = await fx.store.read('Area/Secret.md');
    await expect(internal.write('Area/Secret.md', '# Overwrite')).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
    const stale = await internal.write('Missing.md', '# New', 'f'.repeat(64)).catch(error => error);
    expect(stale.code).toBe('STALE_WRITE');
    for (const hash of ['', secret.hash, 'f'.repeat(64)]) {
      const error = await internal.write('Area/Secret.md', '# Overwrite', hash).catch(caught => caught);
      expect({ hash, code: error.code, message: error.message }).toEqual({ hash, code: stale.code, message: stale.message });
    }
    const missing = await internal.remove('Missing.md', 'f'.repeat(64)).catch(error => error);
    const hidden = await internal.remove('Area/Secret.md', secret.hash).catch(error => error);
    expect({ code: hidden.code, message: hidden.message }).toEqual({ code: missing.code, message: missing.message });
    expect((await fx.store.read('Area/Secret.md')).hash).toBe(secret.hash);
    expect(await fx.store.history('Area/Secret.md')).toEqual([]);
  });

  it('refuses a client holding an old hash after the owner raises the label', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const before = await internal.read('Internal.md');
    const raised = text('confidential', '# Internal title\nRaised in Obsidian');
    await writeFile(join(fx.vault, 'Internal.md'), raised);
    const gone = await internal.write('Missing.md', text('internal', '# Stale'), before.hash).catch(error => error);
    const stale = await internal.write('Internal.md', text('internal', '# Stale'), before.hash).catch(error => error);
    expect({ code: stale.code, message: stale.message }).toEqual({ code: gone.code, message: gone.message });
    expect(stale.code).toBe('STALE_WRITE');
    await expect(internal.remove('Internal.md', before.hash)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await readFile(join(fx.vault, 'Internal.md'), 'utf8')).toBe(raised);
    expect(await fx.store.history('Internal.md')).toEqual([]);
  });

  it('answers a write onto something unclassifiable like a write onto a hidden note', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    await symlink(join(fx.vault, 'Public.md'), join(fx.vault, 'Link.md'));
    const stale = await internal.write('Missing.md', '# New', 'f'.repeat(64)).catch(error => error);
    for (const path of ['Link.md', 'Area/Secret.md/x.md', 'Public.md/x.md']) {
      const error = await internal.write(path, '# New', 'f'.repeat(64)).catch(caught => caught);
      expect({ path, code: error.code, message: error.message }).toEqual({ path, code: stale.code, message: stale.message });
      await expect(internal.write(path, '# New')).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
    }
    await expect(fx.store.write('Link.md', '# New')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await readFile(join(fx.vault, 'Public.md'), 'utf8')).toBe(NOTES['Public.md']);
  });

  it('refuses content above clearance the same way on a hidden, an unclassifiable and a free path', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    await symlink(join(fx.vault, 'Public.md'), join(fx.vault, 'Link.md'));
    for (const content of [text('secret', '# S'), text('confidential', '# C'), text('confidental', '# T')]) {
      for (const hash of [undefined, '', 'f'.repeat(64)]) {
        const free = await internal.write('Free.md', content, hash).catch(error => error);
        expect(free.code).toBe('SENSITIVITY_REFUSED');
        for (const path of ['Area/Secret.md', 'Link.md']) {
          const error = await internal.write(path, content, hash).catch(caught => caught);
          expect({ path, hash, code: error.code, message: error.message }).toEqual({ path, hash, code: free.code, message: free.message });
        }
      }
    }
    await expect(fx.store.read('Free.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await readFile(join(fx.vault, 'Area/Secret.md'), 'utf8')).toBe(NOTES['Area/Secret.md']);
  });

  it('refuses a displaced frontmatter block and creates nothing', async () => {
    const confidential = new VaultScope(fx.store, 'confidential');
    await expect(confidential.write('Displaced.md', '\n---\nsensitivity: secret\n---\n# x', '')).rejects.toMatchObject(refused);
    await expect(fx.store.read('Displaced.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps a stale hash a conflict on a visible note and removes visible notes as before', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    await expect(internal.write('Internal.md', text('internal', '# X'), 'f'.repeat(64))).rejects.toMatchObject({ code: 'STALE_WRITE' });
    const note = await internal.read('Unlabeled.md');
    await internal.remove('Unlabeled.md', note.hash);
    await expect(fx.store.read('Unlabeled.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers a removal like a missing path when what is at the path cannot be classified', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const missing = await internal.remove('Missing.md', 'f'.repeat(64)).catch(error => error);
    await symlink(join(fx.vault, 'Public.md'), join(fx.vault, 'Link.md'));
    for (const path of ['Link.md', 'Area/Secret.md/x.md']) {
      const error = await internal.remove(path, 'f'.repeat(64)).catch(caught => caught);
      expect({ path, code: error.code, message: error.message }).toEqual({ path, code: missing.code, message: missing.message });
    }
    await expect(fx.store.remove('Link.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  });
});

describe('history by clearance', () => {
  const save = async (path: string, content: string) => { await fx.store.write(path, content); await delay(3); };

  it('lists history only back to the last version above clearance', async () => {
    await save('Flow.md', text('internal', 'A'));
    await save('Flow.md', text('confidential', 'B'));                      // saves A
    await save('Flow.md', text('confidential', 'C'));                      // saves B
    await writeFile(join(fx.vault, 'Flow.md'), text('internal', 'D'));     // the owner lowers it in Obsidian
    await save('Flow.md', text('internal', 'E'));                          // saves D
    const all = await fx.store.history('Flow.md');
    expect(all).toHaveLength(3);
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    expect(await confidential.history('Flow.md')).toEqual(all);
    expect(await internal.history('Flow.md')).toEqual([all[0]]);
    const unknown = await internal.restore('Flow.md', `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`).catch(error => error);
    for (const closed of [all[1]!, all[2]!]) {
      const error = await internal.restore('Flow.md', closed.version).catch(e => e);
      expect({ code: error.code, message: error.message }).toEqual({ code: unknown.code, message: unknown.message });
    }
    expect((await internal.restore('Flow.md', all[0]!.version)).content).toBe(text('internal', 'D'));
  });

  it('hides all history while the note is hidden and after a hidden note is removed', async () => {
    await save('Area/Confidential.md', text('confidential', 'Edited'));
    const internal = new VaultScope(fx.store, 'internal');
    expect(await internal.history('Area/Confidential.md')).toEqual([]);
    await save('Gone.md', text('internal', 'old'));
    await save('Gone.md', text('confidential', 'raised'));
    await fx.store.remove('Gone.md');
    expect(await internal.history('Gone.md')).toEqual([]);
    for (const version of await fx.store.history('Gone.md'))
      await expect(internal.restore('Gone.md', version.version, '')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fx.store.read('Gone.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a restore that would lower the label and restores a removed visible note', async () => {
    await save('Keep.md', text('internal', 'first'));
    await save('Keep.md', text('confidential', 'second'));
    const confidential = new VaultScope(fx.store, 'confidential');
    const [version] = await confidential.history('Keep.md');
    await expect(confidential.restore('Keep.md', version!.version)).rejects.toMatchObject({ code: 'SENSITIVITY_REFUSED' });
    expect((await fx.store.read('Keep.md')).content).toBe(text('confidential', 'second'));
    const internal = new VaultScope(fx.store, 'internal');
    const note = await internal.read('Unlabeled.md');
    await internal.remove('Unlabeled.md', note.hash);
    const [removed] = await internal.history('Unlabeled.md');
    expect((await internal.restore('Unlabeled.md', removed!.version, '')).hash).toBe(note.hash);
    await expect(internal.restore('Unlabeled.md', 'not-a-version')).rejects.toMatchObject({ code: 'INVALID_VERSION' });
  });

  it('answers history and restore like a missing path when what is at the path cannot be classified', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const version = `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    const missing = await internal.restore('Missing.md', version).catch(error => error);
    // Saved versions at the path, visible to this connection, so the test proves they stay closed.
    await save('Link.md', text('internal', 'A'));
    await save('Link.md', text('internal', 'B'));
    const saved = await fx.store.history('Link.md');
    expect(saved).toHaveLength(1);
    await unlink(join(fx.vault, 'Link.md'));
    await symlink(join(fx.vault, 'Public.md'), join(fx.vault, 'Link.md'));
    for (const path of ['Link.md', 'Area/Secret.md/x.md']) {
      expect(await internal.history(path)).toEqual([]);
      for (const candidate of [version, ...saved.map(entry => entry.version)]) {
        const error = await internal.restore(path, candidate).catch(caught => caught);
        expect({ path, code: error.code, message: error.message }).toEqual({ path, code: missing.code, message: missing.message });
      }
    }
  });

  it('closes older versions when a raised note is renamed, whether or not it was edited through MCP first', async () => {
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    for (const [path, edit] of [['Edited.md', true], ['Untouched.md', false]] as const) {
      await save(path, '# Plan\nold');                                        // written unlabelled
      await save(path, '# Plan\nnewer');                                      // saves the unlabelled version
      await writeFile(join(fx.vault, path), text('confidential', '# Plan\nraised'));   // the owner raises it in Obsidian
      if (edit) {
        const note = await confidential.read(path);
        await confidential.write(path, note.content.replace('raised', 'raised and edited'), note.hash);
      }
      const old = (await fx.store.history(path)).at(-1)!;
      await rename(join(fx.vault, path), join(fx.vault, `Moved ${path}`));    // the owner renames it in Obsidian
      expect(await internal.history(path)).toEqual([]);
      await expect(internal.restore(path, old.version, '')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });
  const historyDir = (path: string) => join(fx.state, 'history', createHash('sha256').update(path).digest('hex'));
  const versionFiles = async (path: string) => (await readdir(historyDir(path))).filter(file => file.endsWith('.json')).sort();

  it('closes the walk at a corrupt version behind a hidden version like a missing path', async () => {
    await save('Corrupt.md', text('internal', 'A'));
    await save('Corrupt.md', text('internal', 'B'));
    await save('Corrupt.md', text('confidential', 'C'));
    await save('Corrupt.md', text('confidential', 'D'));
    await fx.store.remove('Corrupt.md');
    const real = await fx.store.history('Corrupt.md');
    await writeFile(join(historyDir('Corrupt.md'), (await versionFiles('Corrupt.md'))[0]!), '{ not json');
    const internal = new VaultScope(fx.store, 'internal');
    const unknown = `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    const missing = await internal.restore('NeverExisted.md', unknown).catch(error => error);
    expect(await internal.history('Corrupt.md')).toEqual([]);
    for (const version of [...real.map(entry => entry.version), unknown]) {
      const error = await internal.restore('Corrupt.md', version).catch(caught => caught);
      expect({ code: error.code, message: error.message }).toEqual({ code: missing.code, message: missing.message });
    }
    await expect(fx.store.history('Corrupt.md')).rejects.toMatchObject({ code: 'INVALID_VERSION' });
  });

  it('lists only the versions newer than a corrupt one behind visible versions', async () => {
    for (const body of ['A', 'B', 'C', 'D']) await save('Visible.md', text('internal', body));
    const before = await fx.store.history('Visible.md');
    expect(before).toHaveLength(3);
    const oldest = before[2]!;
    await writeFile(join(historyDir('Visible.md'), `${oldest.version}.json`), '{ not json');
    const internal = new VaultScope(fx.store, 'internal');
    expect(await internal.history('Visible.md')).toEqual([before[0], before[1]]);
    expect((await internal.restore('Visible.md', before[0]!.version)).content).toBe(text('internal', 'C'));
    const error = await internal.restore('Visible.md', oldest.version).catch(caught => caught);
    expect(error).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns no history when a stray json file with an invalid name sits in the history directory', async () => {
    await save('Stray.md', text('internal', 'A'));
    await save('Stray.md', text('internal', 'B'));
    const internal = new VaultScope(fx.store, 'internal');
    expect(await internal.history('Stray.md')).toHaveLength(1);
    await writeFile(join(historyDir('Stray.md'), 'stray.json'), '{}');
    expect(await internal.history('Stray.md')).toEqual([]);
  });

  // Where two spellings are two files this holds by itself. Where they are one (macOS and Windows by default),
  // only the stored spelling reaches the note, so no version is saved beside a record that a raise does not close.
  it.each([
    ['letter case', 'Plan.md', 'plan.md'],
    ['Unicode form', 'Café.md'.normalize('NFC'), 'Café.md'.normalize('NFD')],
  ])('opens no version through a second spelling of one file (%s) once a raise has closed its history', async (_name, stored, other) => {
    const internal = new VaultScope(fx.store, 'internal');
    await save(stored, text('internal', 'MARK_OLD'));
    await internal.read(other).then(note => internal.write(other, text('internal', 'MARK_NEW'), note.hash)).catch(() => undefined);
    await writeFile(join(fx.vault, stored), text('confidential', 'MARK_NEW'));
    expect((await internal.list()).map(note => note.path)).toEqual(VISIBLE.internal);
    await writeFile(join(fx.vault, stored), text('internal', 'cleaned'));
    for (const spelling of [stored, other])
      expect({ spelling, versions: await internal.history(spelling).catch(() => []) }).toEqual({ spelling, versions: [] });
  });

  // A removal through the server accounts for an absence only while the path is empty. Where two spellings are
  // one file, a note stored under the other spelling is at that path: the removal stops accounting for it, as it
  // does when the note comes back under its own name. Where they are two files the removed note is untouched.
  it.each([
    ['letter case', 'plan.md', 'Plan.md'],
    ['Unicode form', 'Café.md'.normalize('NFC'), 'Café.md'.normalize('NFD')],
  ])('closes the history of a removed note once a note under another spelling (%s) is seen in its place', async (_name, removed, taken) => {
    const internal = new VaultScope(fx.store, 'internal');
    await save(removed, text('internal', 'MARK_OLD'));
    const edited = await internal.write(removed, text('internal', 'MARK_NEWER'), (await internal.read(removed)).hash);
    await internal.remove(removed, edited.hash);
    const versions = await internal.history(removed);
    expect(versions).toHaveLength(2);
    await writeFile(join(fx.vault, taken), text('confidential', 'MARK_HIGH')); // the owner, outside the server
    const oneFile = await readFile(join(fx.vault, removed)).then(() => true, () => false);
    expect(await internal.history(removed)).toEqual(oneFile ? [] : versions);
    for (const expected of [undefined, '']) {
      const refused = await internal.write(removed, text('internal', 'MARK_MINE'), expected).then(() => 'written', error => error.code);
      expect({ expected, refused }).toEqual({ expected, refused: oneFile ? (expected === undefined ? 'UNAVAILABLE_PATH' : 'STALE_WRITE') : 'written' });
      if (!oneFile) await unlink(join(fx.vault, removed));
    }
    expect(await readFile(join(fx.vault, taken), 'utf8')).toBe(text('confidential', 'MARK_HIGH'));
    await unlink(join(fx.vault, taken));
    if (!oneFile) return;
    expect(await internal.history(removed)).toEqual([]);
    expect(await internal.restore(removed, versions[0]!.version, '').then(() => 'restored', error => error.code)).toBe('NOT_FOUND');
  });
});
