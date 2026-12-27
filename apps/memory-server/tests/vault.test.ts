import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultStore } from '../src/vault.js';

let base: string;
let root: string;
let state: string;
let store: VaultStore;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'memories-vault-'));
  root = join(base, 'vault');
  state = join(base, 'state');
  await mkdir(root);
  store = new VaultStore(root, state);
});

afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe('live Markdown access', () => {
  it('reports each note’s sensitivity and still reads an unreadable label for the operator', async () => {
    await writeFile(join(root, 'Conf.md'), '---\nsensitivity: confidential\ntitle: Kept\n---\n# Body');
    await writeFile(join(root, 'Bad.md'), '---\naliases: [broken\n---\n# Fallback');
    expect(await store.read('Conf.md')).toMatchObject({ sensitivity: 'confidential', title: 'Kept' });
    expect(await store.read('Bad.md')).toMatchObject({ sensitivity: 'secret', title: 'Fallback' });
  });

  it('preserves a UTF-8 BOM in hashes and remove/restore while still reading metadata', async () => {
    const content = '\uFEFF---\r\ntitle: Original title\r\ntags: [reference]\r\n---\r\n# Body title\r\nText [[Related]].\r\n';
    const original = Buffer.from(content, 'utf8');
    await writeFile(join(root, 'Bom.md'), original);
    const note = await store.read('Bom.md');
    expect(note).toMatchObject({ content, title: 'Original title', tags: ['reference'], links: ['Related'] });
    expect(note.hash).toBe(createHash('sha256').update(original).digest('hex'));
    await store.remove(note.path, note.hash);
    const version = (await store.history(note.path))[0]!;
    expect(version.hash).toBe(note.hash);
    await store.restore(note.path, version.version, '');
    expect(await readFile(join(root, note.path))).toEqual(original);
    expect((await store.read(note.path)).content).toBe(content);
  });

  it('extracts a heading behind a BOM and continues rejecting invalid UTF-8', async () => {
    await writeFile(join(root, 'Bom.md'), '\uFEFF# Heading\nBody');
    expect((await store.read('Bom.md')).title).toBe('Heading');
    const invalid = Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0x28]);
    await writeFile(join(root, 'Invalid.md'), invalid);
    await expect(store.read('Invalid.md')).rejects.toThrow();
    await expect(store.remove('Invalid.md')).rejects.toThrow();
    expect(await readFile(join(root, 'Invalid.md'))).toEqual(invalid);
    expect(await store.history('Invalid.md')).toEqual([]);
  });

  it('reads complete content and metadata without rewriting the note', async () => {
    const content = '---\ntitle: Život\ntags: [rodina, domov]\naliases: [Môj život]\n---\n# Notes\nSee [[Family#People|rodina]] and [plans](Plans.md).\n';
    await writeFile(join(root, 'Life.md'), content);
    const note = await store.read('Life.md');
    expect(note).toMatchObject({ path: 'Life.md', title: 'Život', content,
      tags: ['rodina', 'domov'], aliases: ['Môj život'], links: ['Family', 'Plans.md'] });
    expect(note.hash).toBe(createHash('sha256').update(content).digest('hex'));
    expect(note.modifiedAt).toBeGreaterThan(0);
    expect(await readFile(join(root, 'Life.md'), 'utf8')).toBe(content);
  });

  it('sees external changes immediately and lists only Markdown notes', async () => {
    await mkdir(join(root, 'Folder'));
    await mkdir(join(root, '.obsidian'));
    await writeFile(join(root, 'Folder', 'First.md'), '# First\nold');
    await writeFile(join(root, 'image.png'), 'not a note');
    await writeFile(join(root, '.obsidian', 'Private.md'), 'hidden');
    expect((await store.list()).map(n => n.path)).toEqual(['Folder/First.md']);
    const old = await store.read('Folder/First.md');
    await writeFile(join(root, 'Folder', 'First.md'), '# Updated\nnew');
    const current = await store.read('Folder/First.md');
    expect(current.content).toBe('# Updated\nnew');
    expect(current.hash).not.toBe(old.hash);
    expect((await store.list())[0].title).toBe('Updated');
  });

  it.each(['\n', '\r\n'])('extracts note links while excluding inline and fenced code with %j line endings', async newline => {
    const content = [
      '[[Family#People|rodina]] ![[Embedded.md]] [plan](Plans.md "A title")',
      '[space](<Space Note.md>) [encoded](Space%20Note.md#Heading)',
      '[web](https://example.com) ![image](photo.png) [[#Local]]',
      '`[[Inline]]` `[sample](Example.md)`',
      '````typescript', '[[Code]]', '```', '[[Still code]]', '`````',
      '[[After code]]', '~~~', '[hidden](Hidden.md)', '~~~',
      '[broken [[Recovered]]', '```', '[[Unclosed code]]',
    ].join(newline);
    await writeFile(join(root, 'Links.md'), content);
    expect((await store.read('Links.md')).links).toEqual([
      'Family', 'Embedded.md', 'After code', 'Recovered', 'Plans.md', 'Space Note.md',
    ]);
  });

  it('reads the target of a wikilink whose alias pipe is escaped inside a table', async () => {
    const content = [
      '| Note | Embed |', '|---|---|',
      '| [[Folder/Target\\|shown name]] | ![[Embedded\\|300]] |',
      '| [[Plain|alias]] | [[Folder/Target#Heading\\|section]] |',
    ].join('\n');
    await writeFile(join(root, 'Table.md'), content);
    expect((await store.read('Table.md')).links).toEqual(['Folder/Target', 'Embedded', 'Plain']);
  });

  it('reads malformed frontmatter as content without executing language directives', async () => {
    const content = '---js\nthrow new Error("must not execute")\n---\n# Plain';
    await writeFile(join(root, 'Plain.md'), content);
    expect((await store.read('Plain.md')).content).toBe(content);
    await writeFile(join(root, 'Plain.md'), '---\naliases: [broken\n---\n# Fallback');
    expect((await store.read('Plain.md')).title).toBe('Fallback');
  });

  it.each([
    ['# Title with spaces ###\r\nBody', 'Title with spaces'],
    ['# C#\nBody', 'C#'],
    ['# F# ###\nBody', 'F#'],
    ['   # Indented title\nBody', 'Indented title'],
    ['```markdown\n# Example\n```\n# Actual title', 'Actual title'],
    ['~~~markdown\n# Example\n~~~\n# Actual title', 'Actual title'],
    ['````markdown\n# Example\n```\n# Still an example\n````\n# Actual title', 'Actual title'],
    ['    # Indented code\n# Actual title', 'Actual title'],
    ['```\n# Unclosed example', 'Heading'],
    ['#   \n# Next heading\nBody', 'Next heading'],
    ['No heading\n## Subheading', 'Heading'],
  ])('reads a usable heading or falls back to the filename', async (content, title) => {
    await writeFile(join(root, 'Heading.md'), content);
    expect((await store.read('Heading.md')).title).toBe(title);
  });

  it('ranks Slovak titles and aliases above body-only matches and limits snippets', async () => {
    await writeFile(join(root, 'Name.md'), '---\ntitle: Štefan Repáň\n---\nFamily');
    await writeFile(join(root, 'Alias.md'), '---\naliases: [Štefan Repáň]\n---\nFamily');
    await writeFile(join(root, 'Body.md'), '# Other\n' + 'context '.repeat(100) + 'Štefan Repáň lives here.');
    await writeFile(join(root, 'Unrelated.md'), '# Other person');
    const hits = await store.search('stefan repan', 2);
    expect(hits.map(n => n.path)).toEqual(['Name.md', 'Alias.md']);
    expect(hits.every(n => !('content' in n) && n.snippet.length <= 360)).toBe(true);
    expect(await store.search('no-such-word', 5)).toEqual([]);
    expect(await store.search(' ', 5)).toEqual([]);
  });
});

describe('containment and bounds', () => {
  it('processes allowed-size malformed Markdown within a bounded child process', async () => {
    const source = new URL('../src/vault.ts', import.meta.url).href;
    const command = `
      import { VaultStore } from ${JSON.stringify(source)};
      import { writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      const store = new VaultStore(process.env.TEST_VAULT, process.env.TEST_STATE);
      const cases = ['['.repeat(500_000), '[]('.repeat(160_000), ' '.repeat(500_000),
        '[x](<'.repeat(100_000), '[x](target "'.repeat(40_000),
        '# ' + ' '.repeat(500_000), '# x' + ' '.repeat(500_000) + '!',
        ' \\n'.repeat(200_000), ('~~~\\n' + ' '.repeat(100) + '\\n').repeat(4_000)];
      for (const content of cases) {
        await writeFile(join(process.env.TEST_VAULT, 'Imported.md'), content);
        await store.read('Imported.md');
        await store.write('Written.md', content);
      }
      process.stdout.write('completed');
    `;
    const result = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', command], {
        env: { ...process.env, TEST_VAULT: root, TEST_STATE: state },
        timeout: 4_000, killSignal: 'SIGKILL',
      });
    expect(result.stdout).toBe('completed');
  }, 6_000);

  it.each(['../escape.md', 'a/../escape.md', '/absolute.md', '.obsidian/note.md', 'dir/.secret.md', 'a\\b.md', 'C:/file.md', 'a\u0000.md', 'note.txt'])('rejects unsafe path %j for reads and writes', async path => {
    await expect(store.read(path)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(store.write(path, 'content')).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it('never follows symlink files or folders during reads, writes, or traversal', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'Secret.md'), 'outside');
    await symlink(join(outside, 'Secret.md'), join(root, 'Link.md'));
    await symlink(outside, join(root, 'LinkFolder'));
    await expect(store.read('Link.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(store.write('Link.md', 'changed')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(store.write('LinkFolder/New.md', 'changed')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await store.list()).toEqual([]);
    expect(await readFile(join(outside, 'Secret.md'), 'utf8')).toBe('outside');
    expect(await readdir(outside)).toEqual(['Secret.md']);
  });

  it('rejects state inside the vault, including a symlink alias into it', async () => {
    await expect(new VaultStore(root, join(root, 'history')).list()).rejects.toMatchObject({ code: 'INVALID_STATE_DIR' });
    await symlink(root, join(base, 'alias'));
    await expect(new VaultStore(root, join(base, 'alias', 'history')).list()).rejects.toMatchObject({ code: 'INVALID_STATE_DIR' });
  });

  it('rejects oversized notes before mutation or indexing', async () => {
    const oversized = 'x'.repeat(2 * 1024 * 1024 + 1);
    await expect(store.write('Large.md', oversized)).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
    expect(await readdir(root)).toEqual([]);
    await writeFile(join(root, 'Large.md'), oversized);
    await expect(store.read('Large.md')).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
  });
});

describe('recoverable writes', () => {
  it('creates parents and uses normalized vault-relative paths', async () => {
    const note = await store.write('Family//New.md', '# New\ncontent', '');
    expect(note.path).toBe('Family/New.md');
    expect(await readFile(join(root, 'Family', 'New.md'), 'utf8')).toBe('# New\ncontent');
    expect(await store.history(note.path)).toEqual([]);
    await expect(store.write(note.path, 'collision', '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
  });

  it('keeps history outside the vault and restores after removal across restart', async () => {
    const original = await store.write('Life.md', '# Before');
    await store.write('Life.md', '# After', original.hash);
    const versions = await store.history('Life.md');
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ hash: original.hash });
    expect(versions[0].createdAt).toBeGreaterThan(0);
    expect(await readdir(root)).toEqual(['Life.md']);
    await store.remove('Life.md');
    await expect(store.read('Life.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const restarted = new VaultStore(root, state);
    const restored = await restarted.restore('Life.md', versions[0].version);
    expect(restored.content).toBe('# Before');
    expect(await restarted.history('Life.md')).toHaveLength(2);
    await restarted.restore('Life.md', versions[0].version);
    expect(await restarted.history('Life.md')).toHaveLength(3);
    await expect(restarted.restore('Other.md', versions[0].version)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(restarted.restore('Life.md', '../escape')).rejects.toMatchObject({ code: 'INVALID_VERSION' });
  });

  it('rejects stale writes and removals without creating history or losing content', async () => {
    const original = await store.write('Life.md', '# Before');
    await writeFile(join(root, 'Life.md'), '# Human edit');
    await expect(store.write('Life.md', '# Agent edit', original.hash)).rejects.toMatchObject({ code: 'STALE_WRITE' });
    await expect(store.remove('Life.md', original.hash)).rejects.toMatchObject({ code: 'STALE_WRITE' });
    expect((await store.read('Life.md')).content).toBe('# Human edit');
    expect(await store.history('Life.md')).toEqual([]);
  });

  it('serializes competing conditional updates and continues after a rejected update', async () => {
    const original = await store.write('Life.md', '# Before');
    const outcomes = await Promise.allSettled([
      store.write('Life.md', '# First', original.hash),
      store.write('Life.md', '# Second', original.hash),
    ]);
    expect(outcomes.filter(n => n.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(n => n.status === 'rejected')).toHaveLength(1);
    expect(await store.history('Life.md')).toHaveLength(1);
    await store.write('Life.md', '# Next');
    expect((await store.read('Life.md')).content).toBe('# Next');
    expect(await readdir(root)).toEqual(['Life.md']);
  });

  it('allows exactly one conditional update across separate store instances', async () => {
    const original = await store.write('Life.md', '# Before');
    const other = new VaultStore(root, state);
    const outcomes = await Promise.allSettled([
      store.write('Life.md', '# First', original.hash),
      other.write('Life.md', '# Second', original.hash),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find(result => result.status === 'rejected');
    expect(rejected && rejected.status === 'rejected' && rejected.reason).toMatchObject({ code: 'STALE_WRITE' });
    expect(await store.history('Life.md')).toHaveLength(1);
  });

  it('coordinates writes from separate Node processes using the same state directory', async () => {
    const original = await store.write('Life.md', '# Before');
    const run = promisify(execFile);
    const source = new URL('../src/vault.ts', import.meta.url).href;
    const command = `
      import { VaultStore } from ${JSON.stringify(source)};
      const store = new VaultStore(process.env.TEST_VAULT, process.env.TEST_STATE);
      try {
        await store.write('Life.md', process.env.TEST_CONTENT, process.env.TEST_HASH);
        process.stdout.write('written');
      } catch (error) { process.stdout.write(error.code ?? 'error'); }
    `;
    const results = await Promise.all(['# First process', '# Second process'].map(content =>
      run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', command], {
        env: { ...process.env, TEST_VAULT: root, TEST_STATE: state, TEST_CONTENT: content, TEST_HASH: original.hash },
      })));
    expect(results.map(r => r.stdout).sort()).toEqual(['STALE_WRITE', 'written']);
    expect(await store.history('Life.md')).toHaveLength(1);
  });

  it('recovers an abandoned lock only after its owning process has exited', async () => {
    await store.write('Life.md', '# Before');
    const run = promisify(execFile);
    await run(process.execPath, ['--input-type=module', '-e', `
      import { mkdir, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      const dir = join(process.env.TEST_STATE, 'write.lock');
      await mkdir(dir);
      await writeFile(join(dir, process.pid + '-00000000-0000-0000-0000-000000000000.owner'), '');
    `], { env: { ...process.env, TEST_STATE: state } });
    await store.write('Life.md', '# Recovered');
    expect((await store.read('Life.md')).content).toBe('# Recovered');
  });

  it('waits for a live owner without removing its lock', async () => {
    await store.write('Life.md', '# Before');
    const lock = join(state, 'write.lock');
    await mkdir(lock);
    const marker = `${process.pid}-00000000-0000-0000-0000-000000000000.owner`;
    await writeFile(join(lock, marker), '');
    const pending = store.write('Life.md', '# After');
    await delay(75);
    expect((await store.read('Life.md')).content).toBe('# Before');
    expect(await readdir(lock)).toEqual([marker]);
    await rm(lock, { recursive: true });
    await pending;
    expect((await store.read('Life.md')).content).toBe('# After');
  });
});


describe('history validation and conditional restoration', () => {
  it('keeps a note when its removal backup cannot be saved', async () => {
    const note = await store.write('Life.md', '# Keep this note');
    const outside = join(base, 'outside');
    await mkdir(outside);
    await symlink(outside, join(state, 'history'));
    await expect(store.remove('Life.md', note.hash)).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect((await store.read('Life.md')).content).toBe(note.content);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses to remove symlink notes or files in symlink folders', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'Keep.md'), '# Keep');
    await symlink(join(outside, 'Keep.md'), join(root, 'Link.md'));
    await symlink(outside, join(root, 'Folder'));
    await expect(store.remove('Link.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(store.remove('Folder/Keep.md')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await readFile(join(outside, 'Keep.md'), 'utf8')).toBe('# Keep');
  });

  it('can restore conditionally without overwriting an intervening edit or recreated note', async () => {
    const original = await store.write('Life.md', '# Before');
    const edited = await store.write('Life.md', '# After', original.hash);
    const version = (await store.history('Life.md'))[0]!.version;
    await expect(store.restore('Life.md', version, original.hash)).rejects.toMatchObject({ code: 'STALE_WRITE' });
    expect((await store.read('Life.md')).content).toBe('# After');
    expect(await store.history('Life.md')).toHaveLength(1);
    await store.remove('Life.md', edited.hash);
    const restored = await store.restore('Life.md', version, '');
    expect(restored.content).toBe('# Before');
    await expect(store.restore('Life.md', version, '')).rejects.toMatchObject({ code: 'STALE_WRITE' });
    expect(await store.history('Life.md')).toHaveLength(2);
  });

  it('rejects an oversized saved version before it replaces the current note', async () => {
    await store.write('Life.md', '# Before');
    await store.write('Life.md', '# Current');
    const version = (await store.history('Life.md'))[0]!.version;
    const key = createHash('sha256').update('Life.md').digest('hex');
    const file = join(state, 'history', key, `${version}.json`);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    saved.content = 'x'.repeat(2 * 1024 * 1024 + 1);
    saved.hash = createHash('sha256').update(saved.content).digest('hex');
    await writeFile(file, JSON.stringify(saved));
    await expect(store.restore('Life.md', version)).rejects.toMatchObject({ code: 'NOTE_TOO_LARGE' });
    expect((await store.read('Life.md')).content).toBe('# Current');
    expect((await readdir(join(state, 'history', key))).sort()).toEqual([`${version}.json`, 'seal.json']);
  });

  it('reports invalid history JSON without echoing its contents', async () => {
    await store.write('Life.md', '# Before');
    await store.write('Life.md', '# Current');
    const version = (await store.history('Life.md'))[0]!.version;
    const key = createHash('sha256').update('Life.md').digest('hex');
    await writeFile(join(state, 'history', key, `${version}.json`), 'private invalid data');
    await expect(store.restore('Life.md', version)).rejects.toMatchObject({ code: 'INVALID_VERSION', message: 'The saved version is not valid JSON.' });
    expect((await store.read('Life.md')).content).toBe('# Current');
  });

  it('keeps supporting BOM-prefixed JSON history while preserving note bytes', async () => {
    const original = await store.write('Life.md', '\uFEFF# Before');
    await store.write('Life.md', '# Current');
    const version = (await store.history('Life.md'))[0]!.version;
    const key = createHash('sha256').update('Life.md').digest('hex');
    const file = join(state, 'history', key, `${version}.json`);
    await writeFile(file, '\uFEFF' + await readFile(file, 'utf8'));
    expect((await store.history('Life.md'))[0]!.hash).toBe(original.hash);
    await store.restore('Life.md', version);
    expect(await readFile(join(root, 'Life.md'), 'utf8')).toBe(original.content);
  });

  it('rejects a state root that contains the vault', async () => {
    await expect(new VaultStore(root, base).list()).rejects.toMatchObject({ code: 'INVALID_STATE_DIR' });
  });
});
