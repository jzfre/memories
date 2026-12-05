import { afterEach, expect, it } from 'vitest';
import { startHttp } from '../src/http.js';
import { connectHttp, data, levelsVault } from './levels-fixture.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup.length = 0; });
const token = (name: string) => `${name}-test-credential-with-at-least-32-bytes`;

async function bindings() {
  const fx = await levelsVault();
  cleanup.push(fx.remove);
  return [{ id: 'personal', token: token('main'), credentials: [{ token: token('local'), clearance: 'confidential' as const, private: true }], store: fx.store, maintenance: fx.maintenance }];
}

async function status(url: string, bearer?: string) {
  const response = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: '{}',
  });
  await response.text();
  return response.status;
}

const raw = async (url: string, bearer?: string) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: '{}' });
  return { status: response.status, headers: [...response.headers].filter(([k]) => k !== 'date'), body: await response.text() };
};

it('accepts a private credential only on the private listener and only by header', async () => {
  const running = await startHttp({ vaults: await bindings(), port: 0, privatePort: 0, capabilityUrl: true });
  cleanup.push(running.close);
  const main = new URL(running.url).origin, local = new URL(running.privateUrl!).origin;
  expect(running.privateUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(await status(running.url, token('local'))).toBe(401);
  expect(await status(`${main}/${token('local')}/mcp`)).toBe(401);
  expect(await status(`${local}/${token('local')}/mcp`)).toBe(401);
  expect(await status(`${local}/${token('local')}/mcp`, token('local'))).toBe(401);
  expect(await status(`${local}/${token('main')}/mcp`)).toBe(401);
  const client = await connectHttp(running.privateUrl!, token('local'));
  cleanup.push(() => client.close());
  expect(data(await client.callTool({ name: 'kb_peek', arguments: {} }))).toMatchObject({ clearance: 'confidential', noteCount: 4 });
  const ordinary = await connectHttp(running.privateUrl!, token('main'));
  cleanup.push(() => ordinary.close());
  expect(data(await ordinary.callTool({ name: 'kb_peek', arguments: {} })).clearance).toBe('internal');
});

it('answers a private credential on the main listener exactly like an unknown token', async () => {
  const running = await startHttp({ vaults: await bindings(), port: 0, privatePort: 0, capabilityUrl: true });
  cleanup.push(running.close);
  const main = new URL(running.url).origin;
  expect(await raw(running.url, token('local'))).toEqual(await raw(running.url, token('nobody')));
  expect(await raw(`${main}/${token('local')}/mcp`)).toEqual(await raw(`${main}/${token('nobody')}/mcp`));
});

it('refuses a private credential without its listener, and two listeners on one port', async () => {
  await expect(startHttp({ vaults: await bindings(), port: 0 })).rejects.toThrow('private listener');
  await expect(startHttp({ vaults: await bindings(), port: 45901, privatePort: 45901 })).rejects.toThrow('Invalid private port');
});

it('closes both listeners', async () => {
  const running = await startHttp({ vaults: await bindings(), port: 0, privatePort: 0 });
  await running.close();
  await expect(fetch(running.url)).rejects.toThrow();
  await expect(fetch(running.privateUrl!)).rejects.toThrow();
});

it('rejects every capability-style path on the private listener by shape', async () => {
  const running = await startHttp({ vaults: await bindings(), port: 0, privatePort: 0 });
  cleanup.push(running.close);
  const local = new URL(running.privateUrl!).origin;
  expect(await status(`${local}/${token('nobody')}/mcp`, token('local'))).toBe(401);
  const baseline = await raw(`${local}/${token('nobody')}/mcp`);
  expect(baseline.status).toBe(401);
  for (const name of ['nobody', 'main', 'local']) expect(await raw(`${local}/${token(name)}/mcp`, token('local'))).toEqual(baseline);
  expect(await raw(`${local}/x/mcp`, token('local'))).toEqual(baseline);
});
