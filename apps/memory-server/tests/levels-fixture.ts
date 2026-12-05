import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Maintenance } from '../src/state.js';
import type { Clearance } from '../src/sensitivity.js';
import { VaultStore } from '../src/vault.js';

const label = (level: string, extra = '') => `---\nsensitivity: ${level}\n${extra}---\n`;
export const NOTES: Record<string, string> = {
  'Area/Confidential.md': label('confidential', 'aliases: [ALIAS_CONFIDENTIAL]\ntags: [TAG_CONFIDENTIAL]\n') + '# Confidential title\nMARK_CONFIDENTIAL',
  'Area/Secret.md': label('secret') + '# Secret title\nMARK_SECRET',
  'Broken.md': '---\naliases: [broken\n---\n# Broken title\nMARK_BROKEN',
  'Internal.md': label('internal') + '# Internal title\nMARK_INTERNAL',
  'Public.md': label('public') + '# Public title\nMARK_PUBLIC',
  'Typo.md': label('confidental') + '# Typo title\nMARK_TYPO',
  'Unlabeled.md': '# Unlabeled title\nMARK_UNLABELED',
};
export const VISIBLE: Record<Clearance, string[]> = {
  public: ['Public.md'],
  internal: ['Internal.md', 'Public.md', 'Unlabeled.md'],
  confidential: ['Area/Confidential.md', 'Internal.md', 'Public.md', 'Unlabeled.md'],
};
/** Every string that would reveal a note hidden at this clearance. */
export function hiddenStrings(clearance: Clearance): string[] {
  const names = Object.keys(NOTES).filter(path => !VISIBLE[clearance].includes(path)).map(path => path.split('/').at(-1)!.replace('.md', ''));
  return [...names.flatMap(name => [`${name}.md`, `${name} title`, `MARK_${name.toUpperCase()}`]),
    ...(clearance === 'confidential' ? [] : ['ALIAS_CONFIDENTIAL', 'TAG_CONFIDENTIAL', 'Area'])];
}
export const text = (level: string, body: string) => `---\nsensitivity: ${level}\n---\n${body}`;
/** Temporary vault holding NOTES; `remove()` deletes it. */
export async function levelsVault() {
  const dir = await mkdtemp(join(tmpdir(), 'memories-levels-'));
  const vault = join(dir, 'vault');
  const state = join(dir, 'state');
  for (const [path, content] of Object.entries(NOTES)) {
    const file = join(vault, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const store = new VaultStore(vault, state);
  const maintenance = new Maintenance(store, store.stateDir);
  return { dir, vault, state, store, maintenance, remove: () => rm(dir, { recursive: true, force: true }) };
}
/** Parses the JSON text of a tool result. */
export const data = (value: any) => JSON.parse(value.content[0].text);
/** Calls every tool and the overview against all fixture notes; returns the raw JSON of every response. */
export async function sweep(client: Client, clearance: Clearance): Promise<string> {
  const out: unknown[] = [];
  const call = async (name: string, args: Record<string, unknown>) => { out.push(await client.callTool({ name, arguments: args })); };
  await call('kb_peek', {});
  await call('kb_peek', { topic: 'title', limit: 20 });
  for (const query of ['title', 'mark', 'ALIAS_CONFIDENTIAL', 'TAG_CONFIDENTIAL', 'Secret', 'Typo', 'Broken']) await call('search', { query, limit: 50 });
  for (const path of Object.keys(NOTES)) {
    await call('fetch', { id: path });
    await call('kb_history', { path });
    if (VISIBLE[clearance].includes(path)) continue;
    await call('kb_write', { path, content: '# Overwrite', expected_hash: '' });
    await call('kb_write', { path, content: '# Overwrite' });
    await call('kb_edit', { path, find: 'title', replace: 'x' });
    await call('kb_remove', { path, expected_hash: 'f'.repeat(64) });
    await call('kb_restore', { path, version: '1-00000000-0000-0000-0000-000000000000' });
  }
  await call('kb_maintenance', {});
  out.push(await client.readResource({ uri: 'memories://overview' }));
  return JSON.stringify(out);
}
/** Connects an MCP client over HTTP, with a bearer when given; the caller closes it. */
export async function connectHttp(url: string, bearer?: string): Promise<Client> {
  const client = new Client({ name: 'levels-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), bearer ? { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } } : undefined));
  return client;
}
