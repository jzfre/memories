import { afterEach, beforeEach, expect, it } from 'vitest';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcp } from '../src/mcp.js';
import { CLEARANCES, type Clearance } from '../src/sensitivity.js';
import { NOTES, VISIBLE, data, hiddenStrings, levelsVault, sweep, text } from './levels-fixture.js';

let fx: Awaited<ReturnType<typeof levelsVault>>;
const closers: (() => Promise<unknown>)[] = [];
beforeEach(async () => { fx = await levelsVault(); });
afterEach(async () => { for (const close of closers.reverse()) await close(); closers.length = 0; await fx.remove(); });
async function connect(clearance?: Clearance) {
  const server = clearance ? createMcp(fx.store, fx.maintenance, 'personal', clearance) : createMcp(fx.store, fx.maintenance);
  const client = new Client({ name: 'levels-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  closers.push(async () => { await client.close(); await server.close(); });
  return client;
}

it.each(CLEARANCES)('reveals nothing above %s on any tool or resource', async clearance => {
  const client = await connect(clearance);
  const raw = await sweep(client, clearance);
  for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
  for (const [path, content] of Object.entries(NOTES)) expect((await fx.store.read(path)).content).toBe(content);
  const peek = data(await client.callTool({ name: 'kb_peek', arguments: {} }));
  expect(peek).toMatchObject({ clearance, noteCount: VISIBLE[clearance].length });
  expect(peek.folders).toEqual(clearance === 'confidential' ? { '(root)': 3, Area: 1 } : { '(root)': VISIBLE[clearance].length });
  expect(client.getInstructions()).toContain(`up to "${clearance}"`);
});

it.each(CLEARANCES)('keeps every tool working for %s past files the server cannot read', async clearance => {
  await writeFile(join(fx.vault, 'Large.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  await writeFile(join(fx.vault, 'Binary.md'), Buffer.from([0xff, 0xfe, 0xfd]));
  const client = await connect(clearance);
  const results = [await client.callTool({ name: 'kb_peek', arguments: { topic: 'title' } }), await client.callTool({ name: 'search', arguments: { query: 'title' } }),
    await client.callTool({ name: 'kb_maintenance', arguments: {} })];
  for (const result of results) expect(result.isError).toBeFalsy();
  expect(data(results[0])).toMatchObject({ noteCount: VISIBLE[clearance].length });
  expect(data(results[2])).toMatchObject({ noteCount: VISIBLE[clearance].length });
  const raw = JSON.stringify([results, await client.readResource({ uri: 'memories://overview' }),
    await client.callTool({ name: 'fetch', arguments: { id: 'Large.md' } }), await client.callTool({ name: 'kb_history', arguments: { path: 'Binary.md' } })]);
  for (const hidden of ['Large', 'Binary']) expect(raw).not.toContain(hidden);
});

it('answers a hidden note exactly like a missing one', async () => {
  const client = await connect('internal');
  const missing = await client.callTool({ name: 'fetch', arguments: { id: 'Missing.md' } });
  for (const id of ['Area/Confidential.md', 'Area/Secret.md', 'Typo.md', 'Broken.md'])
    expect(await client.callTool({ name: 'fetch', arguments: { id } })).toEqual(missing);
  expect(await client.callTool({ name: 'kb_history', arguments: { path: 'Area/Secret.md' } }))
    .toEqual(await client.callTool({ name: 'kb_history', arguments: { path: 'Missing.md' } }));
  expect(data(await client.callTool({ name: 'fetch', arguments: { id: 'Internal.md' } })).sensitivity).toBe('internal');
});

it('explains a refused label change and leaves the note unchanged', async () => {
  const client = await connect('confidential');
  const note = await fx.store.read('Area/Confidential.md');
  for (const attempt of [
    { name: 'kb_edit', arguments: { path: note.path, find: 'sensitivity: confidential', replace: 'sensitivity: internal', expected_hash: note.hash } },
    { name: 'kb_edit', arguments: { path: note.path, find: '---\n# Confidential title', replace: '# Confidential title', expected_hash: note.hash } },
    { name: 'kb_write', arguments: { path: 'New.md', content: text('secret', '# S'), expected_hash: '' } },
  ]) {
    const result = await client.callTool(attempt);
    expect(result.isError).toBe(true);
    expect(data(result).error).toBe('sensitivity_refused');
  }
  expect((await fx.store.read(note.path)).hash).toBe(note.hash);
});

it('returns empty results, not errors, to a connection that can see nothing', async () => {
  await unlink(join(fx.vault, 'Public.md'));
  const client = await connect('public');
  const peek = data(await client.callTool({ name: 'kb_peek', arguments: { topic: 'title' } }));
  expect(peek).toMatchObject({ noteCount: 0, relevant: [], recent: [] });
  expect(peek.folders).toEqual({});
  expect(data(await client.callTool({ name: 'search', arguments: { query: 'title' } })).results).toEqual([]);
  expect(data(await client.callTool({ name: 'kb_maintenance', arguments: {} })).noteCount).toBe(0);
  expect(JSON.stringify(await client.readResource({ uri: 'memories://overview' }))).toContain('No notes yet.');
});

it('defaults to internal clearance', async () => {
  expect(data(await (await connect()).callTool({ name: 'kb_peek', arguments: {} })).clearance).toBe('internal');
});

it('stops counting a note the moment its label is raised above the connection', async () => {
  await writeFile(join(fx.vault, 'Twin.md'), NOTES['Internal.md']!);
  const client = await connect('internal');
  await client.callTool({ name: 'kb_maintenance', arguments: {} });
  expect(data(await client.callTool({ name: 'kb_peek', arguments: {} })).maintenance.duplicates).toBe(1);
  await writeFile(join(fx.vault, 'Internal.md'), text('confidential', '# Internal title\nMARK_INTERNAL'));
  const peek = data(await client.callTool({ name: 'kb_peek', arguments: {} }));
  expect(peek).toMatchObject({ noteCount: 3, maintenance: { duplicates: 0 } });
  const overview = JSON.stringify(await client.readResource({ uri: 'memories://overview' }));
  expect(overview).toContain('3 notes;');
  expect(overview).toContain('0 exact duplicate groups');
  expect(overview).not.toContain('Internal.md');
});

it('answers every non-creating call on a hidden path exactly like the same call on a missing path', async () => {
  const client = await connect('internal');
  const hash = 'f'.repeat(64), version = '1-00000000-0000-0000-0000-000000000000';
  const calls = (path: string) => [
    { name: 'fetch', arguments: { id: path } },
    { name: 'kb_history', arguments: { path } },
    { name: 'kb_edit', arguments: { path, find: 'title', replace: 'x' } },
    { name: 'kb_edit', arguments: { path, find: 'title', replace: 'x', expected_hash: hash } },
    { name: 'kb_remove', arguments: { path, expected_hash: hash } },
    { name: 'kb_restore', arguments: { path, version } },
    { name: 'kb_restore', arguments: { path, version, expected_hash: hash } },
    { name: 'kb_write', arguments: { path, content: '# Overwrite', expected_hash: hash } },
    // Content refused for this connection is refused before the path is looked at.
    ...[text('secret', '# S'), text('confidential', '# C'), text('confidental', '# T'), '---\nsensitivity: internal\n# unclosed']
      .flatMap(content => [undefined, '', hash].map(expected_hash => ({ name: 'kb_write', arguments: { path, content, expected_hash } }))),
  ];
  const compare = async (hidden: string, missing: string) => {
    const expected = calls(missing), actual = calls(hidden);
    for (let index = 0; index < actual.length; index++) {
      expect({ hidden, tool: actual[index]!.name, result: await client.callTool(actual[index]!) })
        .toEqual({ hidden, tool: expected[index]!.name, result: await client.callTool(expected[index]!) });
    }
  };
  for (const hidden of ['Area/Confidential.md', 'Area/Secret.md', 'Typo.md', 'Broken.md']) await compare(hidden, 'Area/Missing.md');
  for (const hidden of ['Area/Secret.md/x.md', 'Area/Confidential.md/x.md', 'Public.md/x.md']) await compare(hidden, 'Area/Missing.md/x.md');
  const secret = await fx.store.read('Area/Secret.md');
  expect(await client.callTool({ name: 'kb_write', arguments: { path: secret.path, content: '# Overwrite', expected_hash: secret.hash } }))
    .toEqual(await client.callTool({ name: 'kb_write', arguments: { path: 'Area/Missing.md', content: '# Overwrite', expected_hash: secret.hash } }));
  for (const [path, content] of Object.entries(NOTES)) expect((await fx.store.read(path)).content).toBe(content);
  for (const path of ['Area/Missing.md', 'Area/Missing.md/x.md']) await expect(fx.store.read(path)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
