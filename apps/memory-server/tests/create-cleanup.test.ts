import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VaultScope } from '../src/scope.js';
import { levelsVault, text } from './levels-fixture.js';

// Every module in this file gets this `unlink`. When a test names a temporary file, removing it fails once.
const failing = vi.hoisted(() => ({ cleanup: undefined as RegExp | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
      if (failing.cleanup?.test(String(path))) {
        failing.cleanup = undefined;
        throw Object.assign(new Error('input/output error'), { code: 'EIO' });
      }
      return actual.unlink(path);
    },
  };
});

let fx: Awaited<ReturnType<typeof levelsVault>>;
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { failing.cleanup = undefined; await fx.remove(); });

const PATH = 'Plan.md';
const NOTE_TEMP = /\.memories-[^/]*\.tmp$/;
const RECORD_TEMP = /\.seal\.json\.[^/]*\.tmp$/;
const REPORT_TEMP = /\.maintenance[^/]*\.tmp$/;

it('keeps the earlier versions closed when a create put the note in place and could not tidy up afterwards', async () => {
  const internal = new VaultScope(fx.store, 'internal');
  let note = await internal.write(PATH, text('internal', '# Plan\nfirst'), '');
  note = await internal.write(PATH, text('internal', '# Plan\nsecond'), note.hash);
  const earlier = (await fx.store.history(PATH)).map(entry => entry.version);
  expect(earlier).toHaveLength(1);
  // The note leaves outside MCP, and a note is created at its path through MCP.
  await unlink(join(fx.vault, PATH));
  failing.cleanup = NOTE_TEMP;
  const created = await internal.write(PATH, text('internal', '# Plan\nfresh'), '');
  expect(created.content).toContain('fresh');
  expect((await internal.read(PATH)).hash).toBe(created.hash);
  expect((await internal.history(PATH)).map(entry => entry.version).filter(version => earlier.includes(version))).toEqual([]);
});

it('carries out a removal whose record was saved and could not tidy up afterwards', async () => {
  const internal = new VaultScope(fx.store, 'internal');
  let note = await internal.write(PATH, text('internal', '# Plan\nfirst'), '');
  note = await internal.write(PATH, text('internal', '# Plan\nsecond'), note.hash);
  failing.cleanup = RECORD_TEMP;
  await internal.remove(PATH, note.hash);
  expect(failing.cleanup).toBe(RECORD_TEMP);
  await expect(internal.read(PATH)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const history = await internal.history(PATH);
  expect(history).toHaveLength(2);
  expect((await internal.restore(PATH, history[0]!.version, '')).hash).toBe(note.hash);
});

it('answers a refresh whose report was saved and could not tidy up afterwards', async () => {
  failing.cleanup = REPORT_TEMP;
  expect((await fx.maintenance.refresh('internal')).noteCount).toBe(3);
  expect(failing.cleanup).toBe(REPORT_TEMP);
});
