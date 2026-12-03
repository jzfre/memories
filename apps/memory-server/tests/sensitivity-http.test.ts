import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { loadVaults, validateVaults } from '../src/config.js';
import { startHttp } from '../src/http.js';
import { CLEARANCES, type Clearance } from '../src/sensitivity.js';
import { connectHttp, data, hiddenStrings, levelsVault, sweep } from './levels-fixture.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup.length = 0; });
const token = (name: string) => `${name}-test-credential-with-at-least-32-bytes`;

async function registry(extra: Record<string, unknown> = {}) {
  const fx = await levelsVault();
  cleanup.push(fx.remove);
  const config = join(fx.dir, 'vaults.json');
  await writeFile(config, JSON.stringify({ vaults: [{ id: 'personal', path: fx.vault, state: fx.state, token: token('legacy'),
    credentials: CLEARANCES.map(clearance => ({ token: token(clearance), clearance })), ...extra }] }));
  return config;
}

it('gives each credential its clearance on every tool, by header and by capability URL', async () => {
  const vaults = await loadVaults({ MEMORIES_CONFIG: await registry() });
  const running = await startHttp({ vaults, port: 0, capabilityUrl: true });
  cleanup.push(running.close);
  for (const [name, clearance] of [['legacy', 'internal'], ...CLEARANCES.map(c => [c, c])] as [string, Clearance][]) {
    const client = await connectHttp(running.url, token(name));
    cleanup.push(() => client.close());
    expect(data(await client.callTool({ name: 'kb_peek', arguments: {} })).clearance).toBe(clearance);
    const raw = await sweep(client, clearance);
    for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
  }
  const capability: Client = await connectHttp(`${new URL(running.url).origin}/${token('public')}/mcp`);
  cleanup.push(() => capability.close());
  expect(data(await capability.callTool({ name: 'kb_peek', arguments: {} }))).toMatchObject({ clearance: 'public', noteCount: 1 });
});

it.each([
  ['a secret clearance', { credentials: [{ token: token('x'), clearance: 'secret' }] }],
  ['an unknown clearance', { credentials: [{ token: token('x'), clearance: 'admin' }] }],
  ['an unknown credential field', { credentials: [{ token: token('x'), clearance: 'internal', scope: 'all' }] }],
  ['a credential repeating the legacy token', { credentials: [{ token: token('legacy'), clearance: 'public' }] }],
])('rejects a registry with %s', async (_name, extra) => {
  await expect(loadVaults({ MEMORIES_CONFIG: await registry(extra) })).rejects.toThrow();
});

it('applies the token rules to every credential, requires one per vault and keeps tokens distinct across vaults', async () => {
  const [vault] = await loadVaults({ MEMORIES_CONFIG: await registry({ credentials: [{ token: 'short', clearance: 'internal' }] }) });
  await expect(startHttp({ vaults: [vault!], port: 0 })).rejects.toThrow('at least 32 bytes');
  await expect(startHttp({ vaults: [{ ...vault!, token: '', credentials: [] }], port: 0 })).rejects.toThrow('at least 32 bytes');
  const other = await levelsVault();
  cleanup.push(other.remove);
  const work = { id: 'work', token: '', credentials: [{ token: token('legacy'), clearance: 'public' as const }], store: other.store, maintenance: other.maintenance };
  await expect(validateVaults([{ ...vault!, credentials: [] }, work])).rejects.toThrow('distinct credential');
});
