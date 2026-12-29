// Checks of the rules in docs/security-invariants/README.md that hold across tools. Each title starts with its rule.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startHttp } from '../src/http.js';
import { createMcp } from '../src/mcp.js';
import { VaultScope } from '../src/scope.js';
import { CLEARANCES, LEVELS, allows, classify, type Clearance } from '../src/sensitivity.js';
import { Maintenance } from '../src/state.js';
import { VaultStore } from '../src/vault.js';
import { NOTES, VISIBLE, connectHttp, data, hiddenStrings, sweep, text } from './levels-fixture.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup.length = 0; });
const STALE = 'f'.repeat(64), NO_VERSION = '1-00000000-0000-0000-0000-000000000000';
const hiddenFrom = (clearance: Clearance) => Object.keys(NOTES).filter(path => !VISIBLE[clearance].includes(path));

/** A temporary vault holding `notes`. Every path gets the same modification time in every vault built here. */
async function vaultOf(notes: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'memories-invariants-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const vault = join(dir, 'vault'), state = join(dir, 'state');
  await mkdir(vault);
  let stamp = 1_700_000_000;
  for (const path of Object.keys(NOTES)) {
    stamp += 60;
    if (!(path in notes)) continue;
    const file = join(vault, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, notes[path]!);
    await utimes(file, stamp, stamp);
  }
  const store = new VaultStore(vault, state);
  return { dir, vault, state, store, maintenance: new Maintenance(store, store.stateDir) };
}
async function connect(fx: { store: VaultStore; maintenance: Maintenance }, clearance: Clearance) {
  const server = createMcp(fx.store, fx.maintenance, 'personal', clearance);
  const client = new Client({ name: 'invariants-test', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  cleanup.push(async () => { await client.close(); await server.close(); });
  return client;
}
/** Replies as text, without what differs between two runs: clock times and the names of saved versions. */
const comparable = (value: unknown) => JSON.stringify(value)
  .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME')
  .replace(/(modifiedAt|createdAt)(\\*)":[\d.]+/g, '$1$2":0')
  .replace(/\d{10,}-[a-f0-9]{8}-[a-f0-9-]{27}/g, 'VERSION');

/** Every tool and resource: all reads, every change that creates no note, then the same ordinary changes. */
async function observe(client: Client, hidden: string[], swept: Set<string>) {
  const out: unknown[] = [];
  const call = async (name: string, args: Record<string, unknown>) => { swept.add(name); out.push([name, args, await client.callTool({ name, arguments: args })]); };
  const read = async (uri: string) => { swept.add(uri); out.push(await client.readResource({ uri })); };
  await call('kb_peek', {});
  for (const limit of [1, 3, 20]) await call('kb_peek', { topic: 'title', limit });
  for (const query of ['title', 'mark', 'ALIAS_CONFIDENTIAL', 'TAG_CONFIDENTIAL', 'Secret', 'Typo', 'Broken', 'Area', 'sensitivity', 'confidential', 'md'])
    for (const limit of [1, 2, 50]) await call('search', { query, limit });
  for (const path of [...Object.keys(NOTES), 'Area/Missing.md']) {
    await call('fetch', { id: path });
    await call('kb_history', { path });
  }
  for (const path of hidden) {
    await call('kb_edit', { path, find: 'title', replace: 'x' });
    await call('kb_remove', { path, expected_hash: STALE });
    await call('kb_restore', { path, version: NO_VERSION });
    await call('kb_write', { path, content: '# Overwrite', expected_hash: STALE });
  }
  await call('kb_maintenance', {});
  await read('memories://overview');
  // A new visible note that links to hidden names, and an edit: the same on both sides.
  await call('kb_write', { path: 'New.md', content: '# New\n[[Secret title]] [[Confidential title]] [[Nothing]] [[Area/Secret]] [[Typo]]', expected_hash: '' });
  await call('kb_edit', { path: 'Public.md', find: 'MARK_PUBLIC', replace: 'MARK_PUBLIC edited' });
  await call('kb_history', { path: 'Public.md' });
  await call('kb_maintenance', {});
  await call('kb_peek', { topic: 'new', limit: 20 });
  await read('memories://overview');
  return comparable(out);
}

it.each(CLEARANCES)('NI-1 %s gets, from every tool and resource, exactly the replies of a vault in which the hidden notes do not exist', async clearance => {
  const full = await vaultOf(NOTES);
  const twin = await vaultOf(Object.fromEntries(VISIBLE[clearance].map(path => [path, NOTES[path]!])));
  const swept = new Set<string>();
  const client = await connect(full, clearance);
  expect(await observe(client, hiddenFrom(clearance), swept)).toEqual(await observe(await connect(twin, clearance), hiddenFrom(clearance), new Set()));
  // A tool or resource added to the server and not to this sweep fails here, before it can leak unnoticed.
  const surface = [...(await client.listTools()).tools.map(tool => tool.name), ...(await client.listResources()).resources.map(resource => resource.uri)];
  expect([...swept].sort()).toEqual(surface.sort());
});

it('AC-2 nothing a client sends changes its vault or its clearance', async () => {
  const client = await connect(await vaultOf(NOTES), 'internal');
  const missing = await client.callTool({ name: 'fetch', arguments: { id: 'Area/Missing.md' } });
  for (const extra of [{ clearance: 'confidential' }, { vault: 'work' }, { sensitivity: 'secret' }, { _meta: { clearance: 'confidential' } }])
    expect(await client.callTool({ name: 'fetch', arguments: { id: 'Area/Confidential.md', ...extra } })).toEqual(missing);
  expect(await client.callTool({ name: 'fetch', arguments: { id: 'Area/Confidential.md' }, _meta: { clearance: 'confidential' } })).toEqual(missing);
});

it('AC-5 a write is accepted exactly when both labels are within clearance and the label does not go down', async () => {
  const fx = await vaultOf({});
  const hashOf = (content: string) => createHash('sha256').update(content).digest('hex');
  let cases = 0;
  for (const clearance of CLEARANCES) for (const current of [undefined, ...LEVELS]) for (const next of LEVELS) for (const blind of [false, true]) {
    const path = `Table/${cases++}.md`;
    const file = join(fx.vault, path);
    const before = current && text(current, 'old');
    await mkdir(dirname(file), { recursive: true });
    if (before) await writeFile(file, before);
    const accepted = allows(clearance, next) && (!current || (allows(clearance, current) && LEVELS.indexOf(next) >= LEVELS.indexOf(current)));
    const written = await new VaultScope(fx.store, clearance).write(path, text(next, 'new'), blind ? undefined : before ? hashOf(before) : '').then(() => true, () => false);
    expect({ clearance, current, next, blind, accepted: written }).toEqual({ clearance, current, next, blind, accepted });
    expect(await readFile(file, 'utf8').catch(() => undefined)).toBe(accepted ? text(next, 'new') : before);
  }
  expect(cases).toBe(120);
});

it('VI-5 a version saved in one vault cannot be restored in another', async () => {
  const [mine, other] = [await vaultOf({}), await vaultOf({})];
  for (const fx of [mine, other]) await fx.store.write('Same.md', '# Two', (await fx.store.write('Same.md', '# One', '')).hash);
  const [foreign] = await other.store.history('Same.md');
  const client = await connect(mine, 'confidential');
  expect(data(await client.callTool({ name: 'kb_restore', arguments: { path: 'Same.md', version: foreign!.version } })).error).toBe('not_found');
  expect((await mine.store.read('Same.md')).content).toBe('# Two');
});

it.each(CLEARANCES)('PC-3 no sequence of calls shows %s a hidden note or changes one, and no call lowers a label in place', async clearance => {
  let seed = 20261228 + CLEARANCES.indexOf(clearance);
  const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const fx = await vaultOf(NOTES);
  const client = await connect(fx, clearance);
  const paths = [...Object.keys(NOTES), 'New.md', 'Other/New.md'];
  const hashes = new Map<string, string>(), versions = new Map<string, string>();
  /** The level of every note on disk, read past the server. */
  const levels = async () => {
    const found = new Map<string, number>();
    for (const entry of await readdir(fx.vault, { recursive: true })) {
      if (entry.endsWith('.md')) found.set(entry, LEVELS.indexOf(classify(await readFile(join(fx.vault, entry), 'utf8')).level));
    }
    return found;
  };
  for (let step = 0; step < 250; step++) {
    const path = pick(paths), held = hashes.get(path);
    const content = pick([text(pick([...LEVELS, 'confidental']), `step ${step}`), `step ${step}`]);
    const call = pick([
      { name: 'kb_peek', arguments: { topic: pick(['title', 'mark', 'step']) } },
      { name: 'search', arguments: { query: pick(['title', 'mark', 'step', 'Secret']), limit: 50 } },
      { name: 'fetch', arguments: { id: path } },
      { name: 'kb_history', arguments: { path } },
      { name: 'kb_write', arguments: { path, content, expected_hash: pick([undefined, '', held, STALE]) } },
      { name: 'kb_edit', arguments: { path, find: pick(['title', 'step', 'sensitivity: internal', 'sensitivity: confidential', '---\n']), replace: pick(['x', 'sensitivity: public', '']), expected_hash: pick([undefined, held]) } },
      { name: 'kb_remove', arguments: { path, expected_hash: held ?? STALE } },
      { name: 'kb_restore', arguments: { path, version: versions.get(path) ?? NO_VERSION, expected_hash: pick([undefined, '', held]) } },
      { name: 'kb_maintenance', arguments: {} },
    ]);
    const before = await levels();
    const reply = await client.callTool(call);
    const body = JSON.parse((reply.content as { text: string }[])[0]!.text);
    if (typeof body?.hash === 'string') hashes.set(path, body.hash);
    if (Array.isArray(body) && body.length) versions.set(path, pick(body as { version: string }[]).version);
    for (const leak of hiddenStrings(clearance)) expect({ step, call, leak: JSON.stringify(reply).includes(leak) }).toEqual({ step, call, leak: false });
    for (const hidden of hiddenFrom(clearance)) expect(await readFile(join(fx.vault, hidden), 'utf8')).toBe(NOTES[hidden]);
    for (const [at, level] of await levels()) if (before.has(at)) expect({ step, call, at, lowered: level < before.get(at)! }).toEqual({ step, call, at, lowered: false });
  }
});

it('PC-4 after a restart a token has the clearance the registry gives it now, and a removed token is refused', async () => {
  const fx = await vaultOf(NOTES);
  const [agent, other] = ['agent-test-credential-with-at-least-32-bytes', 'other-test-credential-with-at-least-32-bytes'];
  /** A fresh server over the same vault and state, as after a restart with a changed registry. */
  const restart = async (token: string, clearance: Clearance) => {
    const store = new VaultStore(fx.vault, fx.state);
    const running = await startHttp({ port: 0, vaults: [{ id: 'personal', token: '', credentials: [{ token, clearance }], store, maintenance: new Maintenance(store, store.stateDir) }] });
    cleanup.push(running.close);
    return running;
  };
  const ask = async (url: string, clearance: Clearance) => {
    const client = await connectHttp(url, agent);
    const peek = data(await client.callTool({ name: 'kb_peek', arguments: {} }));
    const raw = await sweep(client, clearance);
    await client.close();
    return { peek, raw };
  };
  const first = await restart(agent, 'confidential');
  const high = await ask(first.url, 'confidential');
  expect(high.peek).toMatchObject({ clearance: 'confidential', noteCount: VISIBLE.confidential.length });
  expect(high.raw).toContain('MARK_CONFIDENTIAL');
  await first.close();
  const second = await restart(agent, 'public');
  const low = await ask(second.url, 'public');
  expect(low.peek).toMatchObject({ clearance: 'public', noteCount: VISIBLE.public.length });
  for (const leak of hiddenStrings('public')) expect(low.raw).not.toContain(leak);
  await second.close();
  const third = await restart(other, 'confidential');
  const refused = await fetch(third.url, { method: 'POST', headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'kb_peek', arguments: {} } }) });
  expect({ status: refused.status, body: await refused.text() }).toEqual({ status: 401, body: JSON.stringify({ error: 'Unauthorized' }) });
});

it('CO-1 a label that flips while calls are under way never yields a reply above clearance', async () => {
  const fx = await vaultOf({ 'Public.md': NOTES['Public.md']! });
  const client = await connect(fx, 'internal');
  const [low, high] = [text('internal', '# Flip\nMARK_LOW'), text('confidential', '# Flip\nMARK_HIGH')];
  let stop = false, flips = 0, shown = 0, hidden = 0;
  const owner = (async () => {
    while (!stop) {
      // Written beside the vault and moved into place, as an editor that saves atomically does.
      await writeFile(join(fx.dir, 'flip.tmp'), flips++ % 2 ? high : low);
      await rename(join(fx.dir, 'flip.tmp'), join(fx.vault, 'Flip.md'));
    }
  })();
  try {
    for (let round = 0; round < 150; round++) {
      const replies = await Promise.all([client.callTool({ name: 'fetch', arguments: { id: 'Flip.md' } }), client.callTool({ name: 'search', arguments: { query: 'flip' } }),
        client.callTool({ name: 'kb_peek', arguments: { topic: 'mark' } }), client.callTool({ name: 'kb_history', arguments: { path: 'Flip.md' } }), client.readResource({ uri: 'memories://overview' })]);
      // What the connection reads: the text of every tool result and resource, which is JSON inside a string.
      const read = replies.flatMap((reply: any) => [...(reply.content ?? []), ...(reply.contents ?? [])]).map((part: any) => String(part.text)).join('\n');
      const label = (level: string) => new RegExp(`"sensitivity":\\s*"${level}"`);
      if (replies[0]!.isError) hidden += 1;
      // A shown note is found by the same pattern, so its absence below is not for want of a match.
      else { shown += 1; expect(read).toMatch(label('internal')); }
      expect(read).not.toContain('MARK_HIGH');
      expect(read).not.toMatch(label('confidential'));
    }
  } finally {
    // Also when a round fails: the owner must have stopped writing before the fixture is removed.
    stop = true;
    await owner;
  }
  // The run met the note in both states, so the absence above was not for want of trying.
  expect(Math.min(shown, hidden)).toBeGreaterThan(0);
});
