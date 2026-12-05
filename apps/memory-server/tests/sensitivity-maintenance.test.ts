import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CLEARANCES, type Clearance } from '../src/sensitivity.js';
import { NOTES, VISIBLE, hiddenStrings, levelsVault, text } from './levels-fixture.js';

let fx: Awaited<ReturnType<typeof levelsVault>>;
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { await fx.remove(); });

it.each(CLEARANCES)('reports %s as if only its visible notes existed', async clearance => {
  const report = await fx.maintenance.refresh(clearance);
  expect(report).toMatchObject({ clearance, noteCount: VISIBLE[clearance].length, orphans: VISIBLE[clearance] });
  expect(Object.keys(report.hashes)).toEqual(VISIBLE[clearance]);
  const raw = JSON.stringify([report, await fx.maintenance.status(clearance), await fx.maintenance.overview(clearance)]);
  for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
});

it('saves one report per clearance from one scan and no overview file', async () => {
  const scan = vi.spyOn(fx.store, 'scan');
  await fx.maintenance.refresh();
  expect(scan).toHaveBeenCalledTimes(1);
  expect((await readdir(fx.state)).sort()).toEqual(['maintenance.confidential.json', 'maintenance.json', 'maintenance.public.json']);
  expect(JSON.parse(await readFile(join(fx.state, 'maintenance.json'), 'utf8')).clearance).toBe('internal');
});

it('reports a link to a hidden note as broken, exactly like a link to nothing', async () => {
  await writeFile(join(fx.vault, 'Links.md'), '# Links\n[[Secret title]] [[Confidential title]] [[No such note]] [[Public title]]');
  const broken = async (clearance: Clearance) => (await fx.maintenance.refresh(clearance)).brokenLinks.map(link => link.target);
  expect(await broken('internal')).toEqual(['Confidential title', 'No such note', 'Secret title']);
  expect(await broken('confidential')).toEqual(['No such note', 'Secret title']);
});

it('drops a raised note from the overview at once and reports it as deleted below its new level', async () => {
  await fx.maintenance.refresh();
  await writeFile(join(fx.vault, 'Internal.md'), text('confidential', '# Internal title\nMARK_INTERNAL'));
  expect(await fx.maintenance.overview('internal')).not.toContain('Internal');
  expect(await fx.maintenance.refresh('internal')).toMatchObject({ deleted: ['Internal.md'], changed: [] });
  expect(JSON.parse(await readFile(join(fx.state, 'maintenance.confidential.json'), 'utf8')).changed).toEqual(['Internal.md']);
});

it('answers a call that arrives during a scan from the next scan, so a note raised before the call is left out', async () => {
  const scan = fx.store.scan.bind(fx.store);
  let reached!: () => void;
  const read = new Promise<void>(resolve => { reached = resolve; });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  // The periodic refresh has read the vault and has not answered yet.
  const scans = vi.spyOn(fx.store, 'scan').mockImplementationOnce(async () => { const result = await scan(); reached(); await gate; return result; });
  const periodic = fx.maintenance.refresh();
  await read;
  await writeFile(join(fx.vault, 'Internal.md'), text('secret', '# Internal title\nMARK_INTERNAL'));
  const calls = [fx.maintenance.view('internal').refresh(), fx.maintenance.view('internal').refresh()];
  resume();
  expect(Object.keys((await periodic).hashes)).toContain('Internal.md');
  for (const report of await Promise.all(calls)) {
    expect(Object.keys(report.hashes)).toEqual(['Public.md', 'Unlabeled.md']);
    expect(report).toMatchObject({ noteCount: 2, orphans: ['Public.md', 'Unlabeled.md'], changed: [] });
  }
  // Calls that arrive during one scan share the next.
  expect(scans).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
});

it('never serves a report saved by the previous version', async () => {
  const paths = Object.keys(NOTES);
  await mkdir(fx.state, { recursive: true });
  await writeFile(join(fx.state, 'maintenance.json'), JSON.stringify({ hashes: Object.fromEntries(paths.map(path => [path, 'f'.repeat(64)])),
    changed: [], deleted: [], duplicates: [], brokenLinks: [], ambiguousLinks: [], orphans: paths, checkedAt: new Date(0).toISOString(), noteCount: paths.length }));
  const status = await fx.maintenance.status('internal');
  expect(status).toMatchObject({ clearance: 'internal', noteCount: 3, deleted: [], changed: VISIBLE.internal });
  for (const hidden of hiddenStrings('internal')) expect(JSON.stringify(status)).not.toContain(hidden);
});

it('gives the operator level counts and the notes whose label cannot be read', async () => {
  await writeFile(join(fx.vault, 'List.md'), '---\nsensitivity: [confidential]\n---\n# List');
  expect(await fx.maintenance.levels()).toEqual({
    levels: { public: 1, internal: 2, confidential: 1, secret: 4 }, unreadableLabels: ['Broken.md', 'List.md', 'Typo.md'], unreadableFiles: [] });
});

it('reports without the files it cannot read and names them only for the operator', async () => {
  await writeFile(join(fx.vault, 'Large.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  await writeFile(join(fx.vault, 'Binary.md'), Buffer.from([0xff, 0xfe, 0xfd]));
  for (const clearance of CLEARANCES) {
    const report = await fx.maintenance.view(clearance).refresh();
    expect(Object.keys(report.hashes)).toEqual(VISIBLE[clearance]);
    const raw = JSON.stringify([report, await fx.maintenance.view(clearance).overview()]);
    for (const hidden of ['Large', 'Binary']) expect(raw).not.toContain(hidden);
  }
  expect(fx.maintenance.skipped).toBe(2);
  expect(await fx.maintenance.levels()).toEqual({
    levels: { public: 1, internal: 2, confidential: 1, secret: 3 }, unreadableLabels: ['Broken.md', 'Typo.md'], unreadableFiles: ['Binary.md', 'Large.md'] });
});

it('binds a view to one clearance', async () => {
  const view = fx.maintenance.view('public');
  expect((await view.refresh()).clearance).toBe('public');
  expect((await view.status(await fx.store.list('public'))).noteCount).toBe(1);
  // @ts-expect-error The connection's view always restricts the saved report to the notes it can see.
  void (() => view.status());
  expect(await view.overview()).toContain('Public.md');
});

it('drops every entry about a note raised since the last scan from the served report', async () => {
  await writeFile(join(fx.vault, 'Twin.md'), NOTES['Internal.md']!);
  await writeFile(join(fx.vault, 'Links.md'), '# Links\n[[Internal title]] [[No such note]]');
  const saved = await fx.maintenance.refresh('internal');
  expect(saved.duplicates).toEqual([['Internal.md', 'Twin.md']]);
  expect(saved.ambiguousLinks).toHaveLength(1);
  await writeFile(join(fx.vault, 'Internal.md'), text('confidential', '# Internal title\nMARK_INTERNAL'));
  const visible = await fx.store.list('internal');
  const served = await fx.maintenance.view('internal').status(visible);
  expect(served).toMatchObject({ clearance: 'internal', checkedAt: saved.checkedAt, noteCount: 4, duplicates: [], ambiguousLinks: [],
    brokenLinks: [{ source: 'Links.md', target: 'No such note' }] });
  expect(Object.keys(served.hashes)).toEqual(['Links.md', 'Public.md', 'Twin.md', 'Unlabeled.md']);
  expect(served.changed).toEqual(['Links.md', 'Public.md', 'Twin.md', 'Unlabeled.md']);
  expect(JSON.stringify(served)).not.toContain('Internal.md');
  const overview = await fx.maintenance.overview('internal');
  expect(overview).toContain('4 notes; 4 changed; 0 deleted since the previous scan.');
  expect(overview).toContain('0 exact duplicate groups; 1 broken links; 0 ambiguous links;');
  expect(overview).not.toContain('Internal.md');
  expect((await fx.maintenance.status('internal')).noteCount).toBe(5);
});
