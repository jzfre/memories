# Sensitivity Levels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make each note's `sensitivity` label decide which MCP connections can see it, with the clearance bound to the credential.

**Architecture:** A small `sensitivity` module classifies note content into one of four ordered levels. `VaultStore` methods take an optional clearance and enforce every rule inside the existing locked sections; a `VaultScope` binder hands MCP handlers a store that cannot be called without a clearance. Maintenance keeps one report per clearance from a single scan and renders the overview at read time. Registry credentials carry a clearance, and an optional second loopback listener accepts credentials marked `private`.

**Tech Stack:** Node 22, TypeScript, vitest, zod 4, `yaml`, `@modelcontextprotocol/sdk`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-sensitivity-levels-design.md`

## Global Constraints

- Levels, in order: `public`, `internal`, `confidential`, `secret`. Clearances: `public`, `internal`, `confidential`. `secret` is never a clearance.
- No frontmatter, empty frontmatter or no `sensitivity` key means `internal`. A label the server cannot read with certainty means `secret`.
- Existing credentials (`token`, `MEMORIES_TOKEN`), stdio and every existing call site default to `internal`.
- A hidden note answers exactly like a missing path. Responses about hidden notes carry nothing about them.
- A label never goes down through MCP; no connection can write `secret`.
- Tool names and parameters do not change; responses may gain fields. Writes keep the supplied bytes exactly.
- Source, tests, docs and examples stay generic: vault examples are `personal`, `work`, `family`; no real names, hosts, domains or credentials (`AGENTS.md`).
- All work happens on branch `sensitivity-levels`. Commit messages are imperative sentences in the repository's style and end with `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- Run one suite with `pnpm --filter @memories/memory-server exec vitest run tests/<file>`; run everything with `pnpm test`.

## Decisions this plan makes where the spec left room

- Store methods take an optional trailing `clearance`; omitted means the unscoped operator view used by maintenance and existing tests. MCP handlers only ever hold a `VaultScope`.
- Error codes: `SENSITIVITY_REFUSED` (label lowered, above clearance, or unreadable) and `UNAVAILABLE_PATH` (write onto a hidden path).
- State files: `maintenance.json` stays the `internal` report; `maintenance.public.json` and `maintenance.confidential.json` are new. Every saved report carries its `clearance`.
- A report saved by the previous version (no `clearance` field) is treated as absent, so its hidden paths never surface as `deleted`. The first scan after upgrade lists every visible note as changed once.
- The overview is rendered at read time from the notes visible now, so a raised label takes effect immediately. `overview.md` is no longer written.
- Frontmatter delimiters may carry trailing spaces or tabs; a zero-line block (`---` then `---`) is empty frontmatter.
- The private listener accepts any credential by bearer header and never a capability URL.
- Version becomes `0.3.0`.

## Review Focus

1. Obsidian saves `sensitivity` as a list property (`[confidential]` or a `- confidential` block): the note is hidden from every connection and listed in `unreadableLabels`. Tests: Task 1 rows, Task 5 `levels()`.
2. CRLF line endings and a UTF-8 BOM around the frontmatter, as synced from other devices: the label is still read. Test: Task 1 row.
3. The owner raises a label while a client still holds the old hash: that client's write and removal are refused without touching the file or history, and without a conflict hint. Test: Task 3.
4. A connection that can see nothing (`public` clearance, no public notes): `kb_peek`, `search`, `kb_maintenance` and the overview return empty results, not errors. Test: Task 6.
5. First start after upgrade with a saved report from the old version that lists every note: no path or count from it reaches a connection. Test: Task 5.

## File Structure

| File | Responsibility |
|---|---|
| `apps/memory-server/src/sensitivity.ts` (new) | Levels, clearances, frontmatter reading, classification |
| `apps/memory-server/src/vault.ts` | `Note.sensitivity`; clearance rules for list, read, search, write, remove, history, restore |
| `apps/memory-server/src/scope.ts` (new) | `VaultScope`: a store bound to one clearance |
| `apps/memory-server/src/state.ts` | One report per clearance, on-demand overview, operator level report |
| `apps/memory-server/src/mcp.ts` | Handlers use `VaultScope` and a maintenance view; instructions; refusal error |
| `apps/memory-server/src/config.ts` | `credentials` in the registry |
| `apps/memory-server/src/http.ts` | Credential lookup with clearance; private listener |
| `apps/memory-server/src/main.ts` | `MEMORIES_CLEARANCE`, `MEMORIES_PRIVATE_PORT`, operator report |
| `apps/memory-server/tests/levels-fixture.ts` (new) | Shared vault with one note per level and leak-check helpers |

Before Task 1: `git switch -c sensitivity-levels`, then commit the spec and this plan (`git add docs/superpowers && git commit -m "Add sensitivity levels design and plan"`).

---

### Task 1: Classify a note's sensitivity

**Files:**
- Create: `apps/memory-server/src/sensitivity.ts`, `apps/memory-server/tests/sensitivity.test.ts`
- Modify: `apps/memory-server/src/vault.ts:9-18` (`Note`), `:132-157` (`noteFrom`)
- Test: `apps/memory-server/tests/vault.test.ts` (one added test)

**Interfaces:**
- Produces:
  ```ts
  export const LEVELS = ['public', 'internal', 'confidential', 'secret'] as const;
  export type Level = (typeof LEVELS)[number];
  export const CLEARANCES = ['public', 'internal', 'confidential'] as const;
  export type Clearance = (typeof CLEARANCES)[number];
  export function allows(clearance: Clearance, level: Level): boolean;      // level is at or below clearance
  export function below(a: Level, b: Level): boolean;                        // a is strictly less protected than b
  export function parseClearance(value: string | undefined): Clearance;      // undefined -> 'internal'; else exact word or throws Error('Invalid clearance')
  export type Frontmatter = { data: Record<string, unknown>; body: string; readable: boolean };
  export function readFrontmatter(content: string): Frontmatter;
  export function levelOf(frontmatter: Frontmatter): { level: Level; readable: boolean };
  export function classify(content: string): { level: Level; readable: boolean };   // levelOf(readFrontmatter(content))
  ```
- `Note` gains `sensitivity: Level`.

- [ ] **Step 1: Write the failing tests** in `tests/sensitivity.test.ts`

```ts
import { expect, it } from 'vitest';
import { CLEARANCES, LEVELS, allows, below, classify, parseClearance, readFrontmatter } from '../src/sensitivity.js';

it.each([
  ['# No frontmatter', 'internal', true],
  ['---\n---\n# Empty', 'internal', true],
  ['---\ntitle: T\n---\n# No key', 'internal', true],
  ['---\nsensitivity: public\n---\n', 'public', true],
  ['---\nsensitivity: internal\n---\n', 'internal', true],
  ['---\nsensitivity: confidential\n---\n', 'confidential', true],
  ['---\nsensitivity: secret\n---\n', 'secret', true],
  ['---\nSensitivity: " Confidential "\n---\n', 'confidential', true],
  ['\uFEFF---\r\nsensitivity: confidential\r\n---\r\n# CRLF and BOM', 'confidential', true],
  ['--- \nsensitivity: secret\n---\t\n# Trailing whitespace', 'secret', true],
  ['# Body\n```\n---\nsensitivity: secret\n---\n```', 'internal', true],
  ['---js\nthrow 1\n---\n# Plain', 'internal', true],
  ['---\nsensitivity: confidental\n---\n', 'secret', false],
  ['---\nsensitivity:\n---\n', 'secret', false],
  ['---\nsensitivity: [confidential]\n---\n', 'secret', false],
  ['---\nsensitivity:\n  - internal\n---\n', 'secret', false],
  ['---\nsensitivity: 3\n---\n', 'secret', false],
  ['---\nsensitivity: internal\nSensitivity: public\n---\n', 'secret', false],
  ['---\nsensitivity: internal\nsensitivity: public\n---\n', 'secret', false],
  ['---\naliases: [broken\n---\n# Body', 'secret', false],
  ['---\nsensitivity: public\n# never closed', 'secret', false],
  ['---\n- a\n- b\n---\n', 'secret', false],
])('classifies %j as %s', (content, level, readable) => {
  expect(classify(content)).toEqual({ level, readable });
});

it('separates metadata from the body and keeps a BOM out of both', () => {
  expect(readFrontmatter('\uFEFF---\r\ntitle: T\r\n---\r\n# Body')).toEqual({ data: { title: 'T' }, body: '# Body', readable: true });
  expect(readFrontmatter('# Plain')).toEqual({ data: {}, body: '# Plain', readable: true });
  expect(readFrontmatter('---\naliases: [broken\n---\n# Fallback')).toEqual({ data: {}, body: '# Fallback', readable: false });
  expect(readFrontmatter('---\ntitle: T\nno close')).toEqual({ data: {}, body: '---\ntitle: T\nno close', readable: false });
});

it('orders the levels, never clears secret, and parses a clearance strictly', () => {
  expect(LEVELS).toEqual(['public', 'internal', 'confidential', 'secret']);
  expect([allows('public', 'public'), allows('public', 'internal'), allows('internal', 'confidential'), allows('confidential', 'confidential')])
    .toEqual([true, false, false, true]);
  for (const clearance of CLEARANCES) expect(allows(clearance, 'secret')).toBe(false);
  expect([below('public', 'internal'), below('internal', 'internal'), below('secret', 'confidential')]).toEqual([true, false, false]);
  expect(parseClearance(undefined)).toBe('internal');
  for (const clearance of CLEARANCES) expect(parseClearance(clearance)).toBe(clearance);
  for (const bad of ['', 'secret', 'Internal', ' internal', 'admin']) expect(() => parseClearance(bad)).toThrow('Invalid clearance');
});
```

Add to `tests/vault.test.ts` inside `describe('live Markdown access')`:

```ts
it('reports each note’s sensitivity and still reads an unreadable label for the operator', async () => {
  await writeFile(join(root, 'Conf.md'), '---\nsensitivity: confidential\ntitle: Kept\n---\n# Body');
  await writeFile(join(root, 'Bad.md'), '---\naliases: [broken\n---\n# Fallback');
  expect(await store.read('Conf.md')).toMatchObject({ sensitivity: 'confidential', title: 'Kept' });
  expect(await store.read('Bad.md')).toMatchObject({ sensitivity: 'secret', title: 'Fallback' });
});
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity.test.ts tests/vault.test.ts`. Expected: FAIL, module `../src/sensitivity.js` not found.

- [ ] **Step 3: Implement `sensitivity.ts`.** Rules the signatures do not determine:
  - `readFrontmatter` ignores one leading BOM for metadata. The opener is a first line of `---` plus optional spaces or tabs; the closer is the first later line of the same form. Zero lines between them is valid. No opener: `{ data: {}, body: <content without BOM>, readable: true }`. Opener without closer: `readable: false`, body is the whole content. Parse with `parseYaml(text, { maxAliasCount: 50 })`; a throw or a non-mapping result gives `readable: false` and `data: {}` with the body after the block; `null` is an empty readable mapping.
  - `levelOf`: not readable gives `secret`. Otherwise collect top-level keys equal to `sensitivity` ignoring case: none gives `internal`; exactly one whose value is a string that, trimmed and lower-cased, is in `LEVELS` gives that level; anything else gives `{ level: 'secret', readable: false }`.

- [ ] **Step 4: Use it in `vault.ts`.** `noteFrom` calls `readFrontmatter(content)` once, takes `data` and `body` from it for title, tags, aliases and links exactly as today, and sets `sensitivity: levelOf(frontmatter).level`. Remove the local regex and YAML parsing.

- [ ] **Step 5: Run** `pnpm test`. Expected: every suite passes (the existing 97 tests plus the new ones).

- [ ] **Step 6: Commit** `git add apps/memory-server && git commit -m "Classify note sensitivity from frontmatter"`

---

### Task 2: Read, list and search by clearance

**Files:**
- Create: `apps/memory-server/src/scope.ts`, `apps/memory-server/tests/levels-fixture.ts`, `apps/memory-server/tests/sensitivity-store.test.ts`
- Modify: `apps/memory-server/src/vault.ts` (`list`, `read`, `search`)

**Interfaces:**
- Consumes: `Clearance`, `allows` (Task 1).
- Produces in `vault.ts`: `list(clearance?: Clearance)`, `read(input: string, clearance?: Clearance)`, `search(query: string, limit = 20, clearance?: Clearance)`.
- Produces `scope.ts`:
  ```ts
  export class VaultScope {
    constructor(private readonly store: VaultStore, readonly clearance: Clearance) {}
    list(): Promise<Note[]>;
    read(path: string): Promise<Note>;
    search(query: string, limit?: number): Promise<SearchHit[]>;
    write(path: string, content: string, expectedHash?: string): Promise<Note>;      // Task 3
    remove(path: string, expectedHash?: string): Promise<void>;                      // Task 3
    history(path: string): Promise<HistoryEntry[]>;                                  // Task 4
    restore(path: string, version: string, expectedHash?: string): Promise<Note>;    // Task 4
  }
  ```
  Every method forwards to the store with `this.clearance` as the last argument. This task writes `list`, `read` and `search`; Task 3 adds `write` and `remove`, Task 4 adds `history` and `restore`, each together with the store signature it forwards to, so `pnpm typecheck` passes after every task.
- Produces `tests/levels-fixture.ts`:
  ```ts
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
  /** Temporary vault holding NOTES; `remove()` deletes it. */
  export async function levelsVault(): Promise<{ dir: string; vault: string; state: string; store: VaultStore; maintenance: Maintenance; remove: () => Promise<void> }>;
  export const text = (level: string, body: string) => `---\nsensitivity: ${level}\n---\n${body}`;
  ```

- [ ] **Step 1: Write the fixture and the failing tests** in `tests/sensitivity-store.test.ts` (`fx` is created with `levelsVault()` in `beforeEach` and removed in `afterEach`)

```ts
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
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity-store.test.ts`. Expected: FAIL, `../src/scope.js` not found.

- [ ] **Step 3: Implement.** `list` reads every note unscoped, then keeps those with `clearance === undefined || allows(clearance, note.sensitivity)`. `read` with a clearance throws `new VaultError('NOT_FOUND', 'The note or version does not exist.')` for a hidden note: the same code and message `readBounded` throws for a missing file. `search` passes its clearance to `list`. Add `scope.ts`.

- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Filter list, read and search by clearance"` (after `git add` of the new files)

---

### Task 3: Write and remove by clearance

**Files:**
- Modify: `apps/memory-server/src/vault.ts` (`write`, `writeUnlocked`, `remove`), `apps/memory-server/src/scope.ts` (`write`, `remove`)
- Test: `apps/memory-server/tests/sensitivity-store.test.ts`

**Interfaces:**
- Consumes: `classify`, `allows`, `below` (Task 1); `VaultScope` (Task 2).
- Produces: `write(input, content, expectedHash?, clearance?)`, `remove(input, expectedHash?, clearance?)`; private `writeUnlocked(path, content, expectedHash?, clearance?)`. Error codes `UNAVAILABLE_PATH` and `SENSITIVITY_REFUSED`.

- [ ] **Step 1: Write the failing tests** (append; `refused = { code: 'SENSITIVITY_REFUSED' }`; import `readFile`, `writeFile`, `join`)

```ts
describe('writing by clearance', () => {
  it('creates at or below clearance and refuses anything above it', async () => {
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    expect((await internal.write('New public.md', text('public', '# P'), '')).sensitivity).toBe('public');
    expect((await internal.write('New plain.md', '# No label', '')).sensitivity).toBe('internal');
    expect((await confidential.write('New conf.md', text('confidential', '# C'), '')).sensitivity).toBe('confidential');
    await expect(internal.write('Up.md', text('confidential', '# C'), '')).rejects.toMatchObject(refused);
    for (const content of [text('secret', '# S'), text('confidental', '# Typo'), '---\nsensitivity: internal\n# unclosed'])
      await expect(confidential.write('Top.md', content, '')).rejects.toMatchObject(refused);
    for (const path of ['Up.md', 'Top.md']) await expect(fx.store.read(path)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('raises a label up to clearance and never lowers one', async () => {
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    const pub = await internal.read('Public.md');
    expect((await internal.write('Public.md', text('internal', '# Raised'), pub.hash)).sensitivity).toBe('internal');
    const conf = await confidential.read('Area/Confidential.md');
    for (const lower of [text('internal', '# Lowered'), '# Label removed', text('public', '# Lowered')])
      await expect(confidential.write('Area/Confidential.md', lower, conf.hash)).rejects.toMatchObject(refused);
    expect((await fx.store.read('Area/Confidential.md')).hash).toBe(conf.hash);
    expect(await fx.store.history('Area/Confidential.md')).toEqual([]);
    const note = await confidential.read('Internal.md');
    await confidential.write('Internal.md', text('confidential', '# Raised'), note.hash);
    await expect(internal.read('Internal.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses every write and removal on a hidden path without touching it', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const secret = await fx.store.read('Area/Secret.md');
    for (const hash of [undefined, '', secret.hash, 'f'.repeat(64)])
      await expect(internal.write('Area/Secret.md', '# Overwrite', hash)).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
    const missing = await internal.remove('Missing.md', 'f'.repeat(64)).catch(error => error);
    const hidden = await internal.remove('Area/Secret.md', secret.hash).catch(error => error);
    expect({ code: hidden.code, message: hidden.message }).toEqual({ code: missing.code, message: missing.message });
    expect((await fx.store.read('Area/Secret.md')).hash).toBe(secret.hash);
    expect(await fx.store.history('Area/Secret.md')).toEqual([]);
  });

  it('refuses a client holding an old hash after the owner raises the label', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    const before = await internal.read('Internal.md');
    const raised = text('confidential', '# Internal title\nRaised in Obsidian');
    await writeFile(join(fx.vault, 'Internal.md'), raised);
    await expect(internal.write('Internal.md', text('internal', '# Stale'), before.hash)).rejects.toMatchObject({ code: 'UNAVAILABLE_PATH' });
    await expect(internal.remove('Internal.md', before.hash)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await readFile(join(fx.vault, 'Internal.md'), 'utf8')).toBe(raised);
    expect(await fx.store.history('Internal.md')).toEqual([]);
  });

  it('keeps a stale hash a conflict on a visible note and removes visible notes as before', async () => {
    const internal = new VaultScope(fx.store, 'internal');
    await expect(internal.write('Internal.md', text('internal', '# X'), 'f'.repeat(64))).rejects.toMatchObject({ code: 'STALE_WRITE' });
    const note = await internal.read('Unlabeled.md');
    await internal.remove('Unlabeled.md', note.hash);
    await expect(fx.store.read('Unlabeled.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity-store.test.ts`. Expected: FAIL, hidden paths are overwritten and labels lowered.

- [ ] **Step 3: Implement in `writeUnlocked`**, inside the lock and before any backup, in this order when a clearance is given:
  1. the current note exists and is hidden: `throw new VaultError('UNAVAILABLE_PATH', 'The operation could not be completed.')`;
  2. `checkExpected` as today;
  3. `next = classify(content).level`; if `!allows(clearance, next)` or the current note exists and `below(next, current.sensitivity)`: `throw new VaultError('SENSITIVITY_REFUSED', 'The sensitivity label cannot be lowered, set above this connection’s clearance, or left unreadable.')`.

  `remove` with a clearance throws the Task 2 `NOT_FOUND` error when the note it read inside the lock is hidden.

- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Enforce clearance on writes and removals"`

---

### Task 4: History and restore by clearance

**Files:**
- Modify: `apps/memory-server/src/vault.ts` (`history`, `restore`), `apps/memory-server/src/scope.ts` (`history`, `restore`)
- Test: `apps/memory-server/tests/sensitivity-store.test.ts`

**Interfaces:**
- Produces: `history(input, clearance?)`, `restore(input, version, expectedHash?, clearance?)`.

- [ ] **Step 1: Write the failing tests** (append). Versions sort by millisecond timestamp, so `save` waits between writes: `const save = async (path: string, content: string) => { await fx.store.write(path, content); await delay(3); };`

```ts
describe('history by clearance', () => {
  it('lists history only back to the last version above clearance', async () => {
    await save('Flow.md', text('internal', 'A'));
    await save('Flow.md', text('confidential', 'B'));                      // saves A
    await save('Flow.md', text('confidential', 'C'));                      // saves B
    await writeFile(join(fx.vault, 'Flow.md'), text('internal', 'D'));     // the owner lowers it in Obsidian
    await save('Flow.md', text('internal', 'E'));                          // saves D
    const all = await fx.store.history('Flow.md');
    expect(all).toHaveLength(3);
    const internal = new VaultScope(fx.store, 'internal'), confidential = new VaultScope(fx.store, 'confidential');
    expect(await confidential.history('Flow.md')).toEqual(all);
    expect(await internal.history('Flow.md')).toEqual([all[0]]);
    const unknown = await internal.restore('Flow.md', `1-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`).catch(error => error);
    for (const closed of [all[1]!, all[2]!]) {
      const error = await internal.restore('Flow.md', closed.version).catch(e => e);
      expect({ code: error.code, message: error.message }).toEqual({ code: unknown.code, message: unknown.message });
    }
    expect((await internal.restore('Flow.md', all[0]!.version)).content).toBe(text('internal', 'D'));
  });

  it('hides all history while the note is hidden and after a hidden note is removed', async () => {
    await save('Area/Confidential.md', text('confidential', 'Edited'));
    const internal = new VaultScope(fx.store, 'internal');
    expect(await internal.history('Area/Confidential.md')).toEqual([]);
    await save('Gone.md', text('internal', 'old'));
    await save('Gone.md', text('confidential', 'raised'));
    await fx.store.remove('Gone.md');
    expect(await internal.history('Gone.md')).toEqual([]);
    for (const version of await fx.store.history('Gone.md'))
      await expect(internal.restore('Gone.md', version.version, '')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fx.store.read('Gone.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a restore that would lower the label and restores a removed visible note', async () => {
    await save('Keep.md', text('internal', 'first'));
    await save('Keep.md', text('confidential', 'second'));
    const confidential = new VaultScope(fx.store, 'confidential');
    const [version] = await confidential.history('Keep.md');
    await expect(confidential.restore('Keep.md', version!.version)).rejects.toMatchObject({ code: 'SENSITIVITY_REFUSED' });
    expect((await fx.store.read('Keep.md')).content).toBe(text('confidential', 'second'));
    const internal = new VaultScope(fx.store, 'internal');
    const note = await internal.read('Unlabeled.md');
    await internal.remove('Unlabeled.md', note.hash);
    const [removed] = await internal.history('Unlabeled.md');
    expect((await internal.restore('Unlabeled.md', removed!.version, '')).hash).toBe(note.hash);
    await expect(internal.restore('Unlabeled.md', 'not-a-version')).rejects.toMatchObject({ code: 'INVALID_VERSION' });
  });
});
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity-store.test.ts`. Expected: FAIL, the internal scope sees all three versions.

- [ ] **Step 3: Implement.** Extract a private `versions(path): Promise<SavedVersion[]>` (newest first, the current sort). `history` with a clearance returns `[]` when the current note exists and is hidden; otherwise it walks `versions` newest first and stops before the first one whose `classify(content).level` is above clearance. `restore` with a clearance, inside the lock: validate the version pattern as today, then throw the Task 2 `NOT_FOUND` error unless the version is in `history(path, clearance)`, then call `writeUnlocked(path, saved.content, expectedHash, clearance)` so the Task 3 rules apply.

- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Limit history and restore by clearance"`

---

### Task 5: One maintenance report per clearance

**Files:**
- Modify: `apps/memory-server/src/state.ts`, `apps/memory-server/tests/state.test.ts`
- Create: `apps/memory-server/tests/sensitivity-maintenance.test.ts`

**Interfaces:**
- Consumes: `store.list(clearance?)` (Task 2), `classify`, `CLEARANCES`, `LEVELS`.
- Produces:
  ```ts
  export type Report = MaintenanceReport & { clearance: Clearance; checkedAt: string; noteCount: number };
  export type LevelReport = { levels: Record<Level, number>; unreadableLabels: string[] };
  export interface MaintenanceView { refresh(): Promise<Report>; status(): Promise<Report>; overview(): Promise<string> }
  class Maintenance {
    refresh(clearance: Clearance = 'internal'): Promise<Report>;   // one scan computes and saves all three
    status(clearance: Clearance = 'internal'): Promise<Report>;
    overview(clearance: Clearance = 'internal'): Promise<string>;
    view(clearance: Clearance): MaintenanceView;                    // each method calls this.<method>(clearance) when invoked
    levels(): Promise<LevelReport>;                                 // operator only; never passed to MCP
  }
  ```

- [ ] **Step 1: Write the failing tests** in `tests/sensitivity-maintenance.test.ts`

```ts
it.each(CLEARANCES)('reports %s as if only its visible notes existed', async clearance => {
  const report = await fx.maintenance.refresh(clearance);
  expect(report).toMatchObject({ clearance, noteCount: VISIBLE[clearance].length, orphans: VISIBLE[clearance] });
  expect(Object.keys(report.hashes)).toEqual(VISIBLE[clearance]);
  const raw = JSON.stringify([report, await fx.maintenance.status(clearance), await fx.maintenance.overview(clearance)]);
  for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
});

it('saves one report per clearance from one scan and no overview file', async () => {
  const list = vi.spyOn(fx.store, 'list');
  await fx.maintenance.refresh();
  expect(list).toHaveBeenCalledTimes(1);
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
    levels: { public: 1, internal: 2, confidential: 1, secret: 4 }, unreadableLabels: ['Broken.md', 'List.md', 'Typo.md'] });
});

it('binds a view to one clearance', async () => {
  const view = fx.maintenance.view('public');
  expect((await view.refresh()).clearance).toBe('public');
  expect((await view.status()).noteCount).toBe(1);
  expect(await view.overview()).toContain('Public.md');
});
```

- [ ] **Step 2: Update four tests in `tests/state.test.ts`** for the on-demand overview:
  - `navigation stays outside the vault and excludes note bodies`: replace the `readFile(join(state, 'overview.md'), 'utf8')` line with `await maintenance.overview()`.
  - `a failed scan keeps the last good snapshot...`: delete the two lines that read `overview.md`.
  - `maintenance refuses symlinked reports and overviews...`: rename to `maintenance refuses a symlinked report without exposing or modifying its target` and delete the three lines from `unlink(join(state, 'overview.md'))` through the `maintenance.overview()` expectation, plus the `refresh()` expectation that followed it; keep the `maintenance.json` half and add `await expect(maintenance.refresh()).rejects.toMatchObject({ code: 'UNSAFE_PATH' });` after the `status()` expectation.
  - `rebuilds a missing overview from current notes`: rename to `renders the overview from current notes without a saved overview file`; replace the `unlink` line with `expect(await readdir(state)).not.toContain('overview.md');`.

- [ ] **Step 3: Run** `vitest run tests/sensitivity-maintenance.test.ts tests/state.test.ts`. Expected: FAIL, `refresh` takes no clearance and `overview.md` is still written.

- [ ] **Step 4: Implement in `state.ts`.**
  - File name per clearance: `internal` is `maintenance.json`; the others are `maintenance.<clearance>.json`. `reportSchema` gains `clearance: z.enum(CLEARANCES).optional()`.
  - `run()`: read the saved report for all three clearances first (a corrupt or unsafe file fails the whole refresh before anything is written, as today); a saved report whose `clearance` differs from its file's clearance counts as absent. Call `store.list()` once. For each clearance, filter with `allows`, run `analyzeNotes(visible, previousHashes)`, add `clearance`, `checkedAt` and `noteCount`. Check all sizes, then save the three files. `pending` deduplication stays; `refresh(clearance)` returns that clearance's report from the shared run.
  - `status(clearance)`: the saved report when present and marked with that clearance, otherwise `refresh(clearance)`.
  - `overview(clearance)`: `renderOverview(await this.store.list(clearance), await this.status(clearance))`. Delete the `overview.md` save and recovery code.
  - `levels()`: one unscoped `store.list()`; count `note.sensitivity` per level (all four keys present); `unreadableLabels` is the sorted paths where `classify(note.content).readable` is false.

- [ ] **Step 5: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 6: Commit** `git commit -am "Keep one maintenance report per clearance"`

---

### Task 6: MCP handlers bound to a clearance

**Files:**
- Modify: `apps/memory-server/src/mcp.ts`, `apps/memory-server/tests/levels-fixture.ts`
- Create: `apps/memory-server/tests/sensitivity-mcp.test.ts`

**Interfaces:**
- Consumes: `VaultScope` (Tasks 2 to 4), `Maintenance.view` (Task 5).
- Produces: `createMcp(store: VaultStore, maintenance: Maintenance, vaultId = 'personal', clearance: Clearance = 'internal')`.
- Produces in the fixture: `data(result)` (parse a tool result's JSON text) and
  ```ts
  /** Calls every tool and the overview against all fixture notes; returns the raw JSON of every response. */
  export async function sweep(client: Client, clearance: Clearance): Promise<string>;
  ```
  `sweep` calls, collecting every result: `kb_peek {}` and `kb_peek { topic: 'title', limit: 20 }`; `search` with limit 50 for each of `title`, `mark`, `ALIAS_CONFIDENTIAL`, `TAG_CONFIDENTIAL`, `Secret`, `Typo`, `Broken`; for every path in `NOTES`: `fetch` and `kb_history`, and when the path is not in `VISIBLE[clearance]` also `kb_write` (`content: '# Overwrite'`, once with `expected_hash: ''` and once without), `kb_edit { find: 'title', replace: 'x' }`, `kb_remove { expected_hash: 'f'.repeat(64) }` and `kb_restore { version: '1-00000000-0000-0000-0000-000000000000' }`; then `kb_maintenance {}` and `readResource('memories://overview')`.

- [ ] **Step 1: Write the failing tests** in `tests/sensitivity-mcp.test.ts` (`connect(clearance?)` builds `createMcp(fx.store, fx.maintenance, 'personal', clearance)` on an `InMemoryTransport` pair, as `tests/mcp.test.ts` does)

```ts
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
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity-mcp.test.ts`. Expected: FAIL, every clearance sees all seven notes.

- [ ] **Step 3: Implement in `mcp.ts`.**
  - First lines of `createMcp`: `const scope = new VaultScope(store, clearance); const view = maintenance.view(clearance);`. Every handler uses only `scope` and `view`; after this change the names `store` and `maintenance` appear nowhere below those two lines.
  - `kb_peek` adds `clearance` next to `vault`.
  - `safe()` checks first: `error?.code === 'SENSITIVITY_REFUSED'` returns `isError` with `{ error: 'sensitivity_refused', message: 'The note’s sensitivity would be lowered, would exceed this connection’s clearance, or cannot be read from its frontmatter. Keep a valid label at or above the current one; only the owner lowers labels, in Obsidian.' }`.
  - Insert into the instructions, directly after the vault sentence, this exact text:
    > This connection may read notes up to "${clearance}" sensitivity; more protected notes do not appear in any tool. Every returned note reports its sensitivity. public: may be quoted anywhere. internal: use it to help the owner, and never publish it or send it to another service, repository, issue or web request. confidential: it must stay on the owner’s machines; never send it to a hosted model or external service. Give a new note the label of its most sensitive source and never lower a label; only the owner lowers labels, in Obsidian. A link that looks broken may point to a note this connection cannot see, so leave it. If you are a hosted model and this clearance is above "internal", stop and report a configuration mismatch.

- [ ] **Step 4: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Bind MCP handlers to a clearance"`

---

### Task 7: Credentials with a clearance; stdio and operator report

**Files:**
- Modify: `apps/memory-server/src/config.ts`, `apps/memory-server/src/http.ts`, `apps/memory-server/src/main.ts`, `apps/memory-server/tests/startup.test.ts`, `apps/memory-server/tests/compiled-smoke.mjs`, `apps/memory-server/tests/levels-fixture.ts`
- Create: `apps/memory-server/tests/sensitivity-http.test.ts`

**Interfaces:**
- Consumes: `createMcp(..., clearance)` (Task 6), `parseClearance` (Task 1), `Maintenance.levels` (Task 5).
- Produces in `config.ts`:
  ```ts
  export interface Credential { token: string; clearance: Clearance }
  export interface VaultBinding { id: string; token: string; credentials?: Credential[]; store: VaultStore; maintenance: Maintenance }
  /** The legacy `token` as an internal credential (when non-empty) followed by `credentials`. */
  export function credentialsOf(vault: VaultBinding): Credential[];
  ```
  Registry entries accept `credentials: [{ token, clearance }]` (strict objects, `clearance` one of `CLEARANCES`). `private` is not accepted until Task 9.
- Produces in the fixture: `connectHttp(url: string, bearer?: string): Promise<Client>` (the caller closes it). The new suites close clients, listeners and fixtures through the same `cleanup` array pattern as `tests/vault-scope.test.ts`.

- [ ] **Step 1: Write the failing tests** in `tests/sensitivity-http.test.ts` (`token = (name: string) => `${name}-test-credential-with-at-least-32-bytes``; `registry(extra = {})` creates `fx`, writes a registry with one `personal` vault `{ id, path: fx.vault, state: fx.state, token: token('legacy'), credentials: CLEARANCES.map(clearance => ({ token: token(clearance), clearance })), ...extra }` and returns its path)

```ts
it('gives each credential its clearance on every tool, by header and by capability URL', async () => {
  const vaults = await loadVaults({ MEMORIES_CONFIG: await registry() });
  const running = await startHttp({ vaults, port: 0, capabilityUrl: true });
  for (const [name, clearance] of [['legacy', 'internal'], ...CLEARANCES.map(c => [c, c])] as [string, Clearance][]) {
    const client = await connectHttp(running.url, token(name));
    expect(data(await client.callTool({ name: 'kb_peek', arguments: {} })).clearance).toBe(clearance);
    const raw = await sweep(client, clearance);
    for (const hidden of hiddenStrings(clearance)) expect(raw).not.toContain(hidden);
  }
  const capability = await connectHttp(`${new URL(running.url).origin}/${token('public')}/mcp`);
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
  const work = { id: 'work', token: '', credentials: [{ token: token('legacy'), clearance: 'public' as const }], store: other.store, maintenance: other.maintenance };
  await expect(validateVaults([{ ...vault!, credentials: [] }, work])).rejects.toThrow('distinct credential');
});
```

Add to `tests/startup.test.ts` (`main` is the `fileURLToPath(new URL('../src/main.ts', import.meta.url))` already used by `start`; import `spawnSync`):

```ts
it('prints level counts and unreadable labels from the maintenance command and rejects a bad clearance', async () => {
  const vault = (await fixture()).entries[0]!;
  await writeFile(join(vault.path, 'Typo.md'), '---\nsensitivity: confidental\n---\n# Typo');
  await writeFile(join(vault.path, 'Conf.md'), '---\nsensitivity: confidential\n---\n# Conf');
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', main, ...args],
    { env: { ...process.env, MEMORIES_CONFIG: '', MEMORIES_VAULT: vault.path, MEMORIES_STATE: vault.state, ...env }, encoding: 'utf8', timeout: 10_000 });
  expect(JSON.parse(run(['--maintenance']).stdout)).toMatchObject({ clearance: 'internal', noteCount: 1,
    levels: { public: 0, internal: 1, confidential: 1, secret: 1 }, unreadableLabels: ['Typo.md'] });
  expect(JSON.parse(run(['--maintenance'], { MEMORIES_CLEARANCE: 'confidential' }).stdout).noteCount).toBe(2);
  for (const mode of ['--maintenance', '--stdio']) {
    const bad = run([mode], { MEMORIES_CLEARANCE: 'secret' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Invalid clearance');
  }
}, 30_000);
```

Add to `tests/compiled-smoke.mjs` after the first stdio block (after the `await client.close()` on line 45):

```js
await writeFile(join(vault, 'Hidden.md'), '---\nsensitivity: confidential\n---\n# Hidden');
client = await connect();
assert.equal((await client.callTool({ name: 'fetch', arguments: { id: 'Hidden.md' } })).isError, true);
assert.equal(parse(await client.callTool({ name: 'kb_peek', arguments: {} })).clearance, 'internal');
await client.close();
client = await connect({ MEMORIES_CLEARANCE: 'confidential' });
assert.match(parse(await client.callTool({ name: 'fetch', arguments: { id: 'Hidden.md' } })).text, /# Hidden/);
await client.close();
const badClearance = spawnSync(process.execPath, [entry, '--stdio'], { env: { ...env, MEMORIES_CLEARANCE: 'secret' }, encoding: 'utf8', timeout: 5000 });
assert.equal(badClearance.status, 1);
assert.match(badClearance.stderr, /Invalid clearance/);
```

- [ ] **Step 2: Run** `vitest run tests/sensitivity-http.test.ts tests/startup.test.ts`. Expected: FAIL, the registry schema rejects `credentials`.

- [ ] **Step 3: Implement.**
  - `config.ts`: extend the schema and `loadVaults`; `validateVaults` checks distinctness over every `credentialsOf(vault)` token of every vault and keeps the message `Each vault must have a distinct credential`.
  - `http.ts`: build `pairs = vaults.flatMap(vault => credentialsOf(vault).map(credential => ({ vault, credential })))`. The existing token rule applies to every pair, and a vault with no credential fails with the same `Each HTTP token must have at least 32 bytes and be URL-safe` message. Bearer and capability lookups search `pairs`; the conflict check compares pairs; `createMcp(vault.store, vault.maintenance, vault.id, credential.clearance)`.
  - `main.ts`: in the `--maintenance` / `--stdio` branch call `parseClearance(process.env.MEMORIES_CLEARANCE)` before anything else. `--maintenance` prints `{ ...(await vault.maintenance.refresh(clearance)), ...(await vault.maintenance.levels()) }`. `--stdio` passes the clearance to `createMcp`.

- [ ] **Step 4: Run** `pnpm test && pnpm build && pnpm test:compiled`. Expected: all pass; the smoke prints its success line.

- [ ] **Step 5: Commit** `git commit -am "Give each credential a clearance"` (after `git add` of the new test)

---

### Task 8: Documentation, skill, examples and version

**Files:**
- Modify: `README.md`, `docs/filesystem-memories.md`, `docs/note-model.md`, `docs/brain/architecture.md`, `docs/agents.md`, `deploy/README.md`, `deploy/vaults.example.json`, `skills/using-memories/SKILL.md`, `package.json`, `apps/memory-server/package.json`, `apps/memory-server/src/mcp.ts:15`
- Create: `docs/works/sensitivity-levels/journal.md`

- [ ] **Step 1: Version.** Set `0.3.0` in both `package.json` files and in the `McpServer` constructor.

- [ ] **Step 2: Replace every statement that `sensitivity` is descriptive.**
  - `docs/filesystem-memories.md:39-42`: the four levels table from the spec, the unlabeled and unreadable rules, and that results carry `sensitivity` and `kb_peek` carries `clearance`. In "Configuration and access" add the `MEMORIES_CLEARANCE` row (`Clearance for local stdio and the maintenance command`, default `internal`) and a paragraph on `credentials` with a clearance. In "Writes, recovery and limits" add the label rules: never lowered through MCP, history closed before the last version above clearance. In "Maintenance" state that reports are per clearance, the overview is rendered at read time, and the maintenance command prints `levels` and `unreadableLabels`.
  - `docs/note-model.md` "Sensitivity and agent authorization": rewrite to describe the implemented model (label in the note restricts; clearance in the registry grants; no lowering through MCP), list the spec's "Known limits" there, keep the read-only-credential idea as future work, and add `sensitivity` to the three template examples.
  - `docs/brain/architecture.md:25-30`: replace the paragraph with a short "Sensitivity and clearance" section: levels, clearance on the credential, enforcement in `VaultStore` behind `VaultScope`, per-clearance reports, source paths.
  - `README.md` "How vaults work": two sentences on levels and clearances, linking to `docs/filesystem-memories.md`.
  - `skills/using-memories/SKILL.md:41`: replace the last sentence with "Every note reports its `sensitivity`; see Respect sensitivity." Add a "## Respect sensitivity" section with the six rules from the Task 6 instruction text. Replace the closing paragraph that allows direct file access when MCP is unavailable with: "If MCP is unavailable, report it and stop. Do not read vault files directly: file access bypasses sensitivity labels."

- [ ] **Step 3: `docs/agents.md`.** Add a "## Sensitivity and clearance" section: which credential a client gets (a local harness calling a hosted model is hosted and gets `internal`); this snippet for a project's agent instructions:

  ```markdown
  ### Memories sensitivity
  - Every note returned by Memories reports its `sensitivity`.
  - `public`: may be quoted anywhere.
  - `internal`: use it for the owner's work; never put it in a public repository, issue, web request or third-party tool.
  - `confidential`: it stays on the owner's machines; never send it to a hosted model or external service.
  - Give a new note the label of its most sensitive source. Never lower a label.
  - Never read the vault, its history or the Memories configuration from the filesystem; use the MCP connection.
  - A link that looks broken may point to a note this connection cannot see. Leave it.
  ```

  and an example deny rule for a machine that holds a vault copy, using the paths from `deploy/vaults.example.json`:

  ```json
  { "permissions": { "deny": [
    "Read(//home/memories/memories-vault/**)",
    "Read(//home/memories/.local/state/memories/**)",
    "Read(//home/memories/services/memories/config/**)"
  ] } }
  ```

  Before committing, confirm this rule syntax against the current Claude Code permissions documentation and correct it if it differs. State next to it that a deny rule is a second layer, that a harness without per-path read denial must not run under an account that can read those folders, and that the first layer is not running agents where the files are.

- [ ] **Step 4: Deployment.** `deploy/vaults.example.json`: give `personal` a `credentials` array with one `internal` and one `confidential` placeholder token alongside its existing `token`. `deploy/README.md`: a "Sensitivity levels" subsection under "Build and configure Memories" with the cut-over steps from the spec (run `pnpm maintenance` against the real vault, fix every path in `unreadableLabels` in Obsidian, then deploy), `MEMORIES_CLEARANCE`, the new state file names, that a leftover `overview.md` in the state directory is unused and can be deleted, and the optional ways to keep `secret` notes off the server.

- [ ] **Step 5: Journal.** Create `docs/works/sensitivity-levels/journal.md` (at most 80 lines; sections Asked, Approach, Decisions, Changed) linking the spec and this plan and recording the decisions listed at the top of this plan.

- [ ] **Step 6: Verify.** Run `grep -rn "descriptive" README.md docs/filesystem-memories.md docs/note-model.md docs/brain skills deploy`; expected: no line still calls `sensitivity` descriptive. Run `node -e "JSON.parse(require('fs').readFileSync('deploy/vaults.example.json','utf8'))"`; expected: no output. Run `pnpm test && pnpm typecheck`; expected: PASS.

- [ ] **Step 7: Commit** `git add -A docs deploy skills README.md package.json apps/memory-server && git commit -m "Document sensitivity levels and credential clearance"`

---

### Task 9: Local-only listener for private credentials

Separable: if the owner drops it, skip this task and nothing else changes; the registry keeps rejecting `private`.

**Files:**
- Modify: `apps/memory-server/src/config.ts`, `apps/memory-server/src/http.ts`, `apps/memory-server/src/main.ts`, `apps/memory-server/tests/startup.test.ts`, `docs/filesystem-memories.md`, `deploy/README.md`, `deploy/vaults.example.json`
- Create: `apps/memory-server/tests/private-listener.test.ts`

**Interfaces:**
- Consumes: `Credential`, `credentialsOf` (Task 7).
- Produces: `Credential` gains `private?: boolean`, accepted by the registry schema as an optional boolean. `HttpOptions` gains `privatePort?: number` (`0` picks a free port; omitted means no private listener); `startHttp` resolves `{ url: string; privateUrl?: string; close(): Promise<void> }`.

- [ ] **Step 1: Write the failing tests** in `tests/private-listener.test.ts` (`bindings()` returns `[{ id: 'personal', token: token('main'), credentials: [{ token: token('local'), clearance: 'confidential' as const, private: true }], store: fx.store, maintenance: fx.maintenance }]`; `status(url, bearer?)` POSTs `{}` as JSON with an optional bearer header and returns the HTTP status)

```ts
it('accepts a private credential only on the private listener and only by header', async () => {
  const running = await startHttp({ vaults: bindings(), port: 0, privatePort: 0, capabilityUrl: true });
  const main = new URL(running.url).origin, local = new URL(running.privateUrl!).origin;
  expect(running.privateUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(await status(running.url, token('local'))).toBe(401);
  expect(await status(`${main}/${token('local')}/mcp`)).toBe(401);
  expect(await status(`${local}/${token('local')}/mcp`)).toBe(401);
  expect(await status(`${local}/${token('main')}/mcp`)).toBe(401);
  const client = await connectHttp(running.privateUrl!, token('local'));
  expect(data(await client.callTool({ name: 'kb_peek', arguments: {} }))).toMatchObject({ clearance: 'confidential', noteCount: 4 });
  const ordinary = await connectHttp(running.privateUrl!, token('main'));
  expect(data(await ordinary.callTool({ name: 'kb_peek', arguments: {} })).clearance).toBe('internal');
});

it('refuses a private credential without its listener, and two listeners on one port', async () => {
  await expect(startHttp({ vaults: bindings(), port: 0 })).rejects.toThrow('private listener');
  await expect(startHttp({ vaults: bindings(), port: 45901, privatePort: 45901 })).rejects.toThrow('Invalid private port');
});

it('closes both listeners', async () => {
  const running = await startHttp({ vaults: bindings(), port: 0, privatePort: 0 });
  await running.close();
  await expect(fetch(running.url)).rejects.toThrow();
  await expect(fetch(running.privateUrl!)).rejects.toThrow();
});
```

Add to `tests/startup.test.ts`: give `start` a second parameter `env: Record<string, string> = {}` merged into the child's environment, then

```ts
it('starts the private listener from MEMORIES_PRIVATE_PORT and rejects an invalid value', async () => {
  const { config, entries } = await fixture();
  const local = 'local-test-credential-with-at-least-32-bytes';
  await writeFile(config, JSON.stringify({ vaults: [{ ...entries[0], credentials: [{ token: local, clearance: 'confidential', private: true }] }, entries[1]] }));
  const port = await freePort();
  const running = await start(config, { MEMORIES_PRIVATE_PORT: String(port) });
  await waitFor(running.child, () => running.stderr().includes(`Memories private listener on http://127.0.0.1:${port}/mcp`));
  expect((await call(`http://127.0.0.1:${port}/mcp`, local, 'kb_peek', {})).isError).not.toBe(true);
  const invalid = await start(config, { MEMORIES_PRIVATE_PORT: 'abc' });
  expect(await invalid.exited).toBe(1);
  expect(invalid.stderr()).toContain('Invalid private port');
}, 15_000);
```

- [ ] **Step 2: Run** `vitest run tests/private-listener.test.ts`. Expected: FAIL, `privateUrl` is undefined and the private credential works on the main listener.

- [ ] **Step 3: Implement.**
  - `http.ts`: before listening, throw `A private credential requires the private listener` when any pair is `private` and `privatePort` is undefined, and `Invalid private port` when `privatePort` is non-zero and equals `port`. Make the request handler a function of `listener: 'main' | 'private'`: the main listener considers only pairs that are not `private`; the private listener considers all pairs and ignores capability URLs. Start a second `createServer` on the same loopback host with the same timeouts when `privatePort` is defined. `close()` closes both.
  - `main.ts`: read `MEMORIES_PRIVATE_PORT`; when set it must be an integer from 1 to 65535 and differ from the main port, else `throw new Error('Invalid private port')`. Pass it to `startHttp` and write `Memories private listener on <privateUrl>` to stderr.

- [ ] **Step 4: Document.** `docs/filesystem-memories.md`: `MEMORIES_PRIVATE_PORT` row (`Second loopback port for credentials marked private; never forward it publicly`, default unset) and a paragraph on `private` credentials. `deploy/README.md`: mark the `confidential` example credential `"private": true` in `deploy/vaults.example.json`, explain that the public reverse proxy must forward only the main port, and that a local model on another machine reaches the private port through a private network path or an SSH port forward.

- [ ] **Step 5: Run** `pnpm test`. Expected: PASS.

- [ ] **Step 6: Commit** `git commit -am "Add a local-only listener for private credentials"` (after `git add` of the new test)

---

### Task 10: Final verification

- [ ] **Step 1:** Run `pnpm test && pnpm typecheck && pnpm build && pnpm test:compiled`. Expected: every suite passes and the smoke prints its success line.
- [ ] **Step 2:** Run `git diff --check main...HEAD`. Expected: no output.
- [ ] **Step 3:** Run an external, ad hoc privacy scan of `git diff main...HEAD` for owner-specific names, hosts, domains and credentials, without writing the search terms into the repository. Expected: no matches.
- [ ] **Step 4:** Add a Validated section to `docs/works/sensitivity-levels/journal.md` with the commands run and their actual results, confirm `wc -l` is at most 80, and commit: `git commit -am "Record sensitivity levels verification"`.
- [ ] **Step 5:** Report to the owner that nothing is deployed: the running service changes only when the reviewed build is activated, after the cut-over check in `deploy/README.md`. Name the follow-ups outside this repository that need the owner's consent: the vault's protocol note and templates, and the installed copy of the client skill.
