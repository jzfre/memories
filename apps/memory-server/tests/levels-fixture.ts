import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
