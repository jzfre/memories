import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES } from '../src/sensitivity.js';
import { VISIBLE, hiddenStrings, levelsVault } from './levels-fixture.js';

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

  it('keeps unscoped store access complete for maintenance and the operator', async () => {
    expect((await fx.store.list()).map(note => [note.path, note.sensitivity])).toEqual([
      ['Area/Confidential.md', 'confidential'], ['Area/Secret.md', 'secret'], ['Broken.md', 'secret'],
      ['Internal.md', 'internal'], ['Public.md', 'public'], ['Typo.md', 'secret'], ['Unlabeled.md', 'internal']]);
  });
});
