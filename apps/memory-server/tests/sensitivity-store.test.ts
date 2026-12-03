import { readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES } from '../src/sensitivity.js';
import { VISIBLE, hiddenStrings, levelsVault, text } from './levels-fixture.js';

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
    for (const path of ['Large.md', 'Binary.md', 'Link.md', 'Area/Secret.md/x.md', 'Public.md/x.md', 'Area/Missing.md/x.md']) {
      const error = await scope.read(path).catch(caught => caught);
      expect({ path, code: error.code, message: error.message }).toEqual({ path, code: missing.code, message: missing.message });
    }
    await expect(scope.read('../outside.md')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(fx.store.read('Large.md')).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
    await expect(fx.store.read('Link.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(fx.store.read('Area/Secret.md/x.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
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
    for (const hash of [undefined, '', secret.hash, 'f'.repeat(64)])
      await expect(internal.write('Area/Secret.md', '# Overwrite', hash)).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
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
    await expect(internal.write('Internal.md', text('internal', '# Stale'), before.hash)).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
    await expect(internal.remove('Internal.md', before.hash)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await readFile(join(fx.vault, 'Internal.md'), 'utf8')).toBe(raised);
    expect(await fx.store.history('Internal.md')).toEqual([]);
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
