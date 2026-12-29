import { describe, expect, it } from 'vitest';
import { CLEARANCES, LEVELS, Server, TOOLS, Vault, allows, classify, sha, type Clearance, type Credential, type Reply, type Tool } from './reference.js';

// Synthetic documents. Each body carries a marker that must never reach a connection that may not read it.
const note = (level: string, body: string) => `---\nsensitivity: ${level}\n---\n${body}`;
const DOCUMENTS: Record<string, string> = {
  'Finance/Budget.md': note('confidential', '# Budget\nMARK_CONFIDENTIAL quarterly figures'),
  'Finance/Keys.md': note('secret', '# Keys\nMARK_SECRET'),
  'Handbook/Roadmap.md': note('internal', '# Roadmap\nMARK_INTERNAL quarterly plan'),
  'Handbook/Welcome.md': note('public', '# Welcome\nMARK_PUBLIC office hours'),
  'Notes/Broken.md': '---\nsensitivity: public\n# Broken\nMARK_BROKEN',
  'Notes/Typo.md': note('confidental', '# Typo\nMARK_TYPO'),
  'Notes/Unlabelled.md': '# Unlabelled\nMARK_UNLABELLED quarterly notes',
};
const VISIBLE: Record<Clearance, string[]> = {
  public: ['Handbook/Welcome.md'],
  internal: ['Handbook/Roadmap.md', 'Handbook/Welcome.md', 'Notes/Unlabelled.md'],
  confidential: ['Finance/Budget.md', 'Handbook/Roadmap.md', 'Handbook/Welcome.md', 'Notes/Unlabelled.md'],
};
const hiddenFrom = (clearance: Clearance) => Object.keys(DOCUMENTS).filter(path => !VISIBLE[clearance].includes(path));
const marker = (path: string) => /MARK_[A-Z]+/.exec(DOCUMENTS[path]!)![0];
const token = (name: string) => `${name}-synthetic-token-0123456789abcdef`;
const STALE = 'f'.repeat(64);
const REGISTRY: Credential[] = [
  ...CLEARANCES.map(clearance => ({ id: `personal-${clearance}`, token: token(clearance), vault: 'personal', clearance })),
  { id: 'work-confidential', token: token('work'), vault: 'work', clearance: 'confidential' },
];
function setup(documents: Record<string, string> = DOCUMENTS, registry: Credential[] = REGISTRY) {
  const personal = new Vault(documents);
  const work = new Vault({ 'Handbook/Welcome.md': note('public', '# Work welcome\nMARK_WORK'), 'Clients.md': note('confidential', '# Clients\nMARK_CLIENTS') });
  return { personal, work, server: new Server(registry, { personal, work }) };
}
const refused = (error: string) => ({ ok: false, error });
/** The value of a reply that must have succeeded. */
function value(reply: Reply): any {
  if (!reply.ok) throw new Error(`Refused: ${reply.error}`);
  return reply.value;
}

/** Every tool against every document path: all reads, every change that creates no note, then one ordinary edit. */
async function sweep(server: Server, clearance: Clearance, swept = new Set<Tool>()): Promise<Reply[]> {
  const out: Reply[] = [];
  const call = async (tool: Tool, args: Record<string, unknown> = {}) => { swept.add(tool); out.push(await server.call(token(clearance), tool, args)); };
  await call('peek');
  for (const query of ['quarterly', 'mark', 'keys', 'budget', 'typo', 'finance', 'md'])
    for (const limit of [1, 2, 50]) await call('search', { query, limit });
  for (const path of [...Object.keys(DOCUMENTS), 'Finance/Missing.md']) {
    await call('fetch', { path });
    await call('history', { path });
  }
  for (const path of hiddenFrom(clearance)) {
    await call('remove', { path, expected_hash: STALE });
    await call('restore', { path, version: 1 });
    await call('write', { path, content: '# Overwrite', expected_hash: STALE });
  }
  const welcome = 'Handbook/Welcome.md';
  await call('write', { path: welcome, content: note('public', '# Welcome\nedited'), expected_hash: sha(DOCUMENTS[welcome]!) });
  await call('history', { path: welcome });
  await call('peek');
  return out;
}

describe('credentials', () => {
  it('AC-1 an unknown, empty or near-miss token gets one refusal and changes nothing', async () => {
    const { server, personal } = setup();
    const good = token('confidential');
    for (const bad of ['', 'unknown', good.slice(0, -1), `${good}x`, ` ${good}`, good.toUpperCase()])
      for (const tool of TOOLS)
        expect(await server.call(bad, tool, { path: 'Handbook/Welcome.md', content: '# x', query: 'mark', expected_hash: sha(DOCUMENTS['Handbook/Welcome.md']!) })).toEqual(refused('unauthorized'));
    expect(Object.fromEntries(personal.files)).toEqual(DOCUMENTS);
  });

  it('AC-3 each level is visible to exactly the clearances at or above it, and secret to none', () => {
    expect(Object.fromEntries(LEVELS.map(level => [level, CLEARANCES.filter(clearance => allows(clearance, level))]))).toEqual({
      public: ['public', 'internal', 'confidential'], internal: ['internal', 'confidential'], confidential: ['confidential'], secret: [],
    });
  });

  it.each([
    ['no frontmatter', '# Title', 'internal'],
    ['frontmatter without a label', '---\ntitle: x\n---\n', 'internal'],
    ['an empty block', '---\n---\nbody', 'internal'],
    ['a known label in any case', '---\nSensitivity: PUBLIC\n---\n', 'public'],
    ['a misspelt level', note('confidental', ''), 'secret'],
    ['an empty value', '---\nsensitivity:\n---\n', 'secret'],
    ['two labels', '---\nsensitivity: public\nsensitivity: secret\n---\n', 'secret'],
    ['two labels that agree', '---\nsensitivity: public\nSensitivity: public\n---\n', 'secret'],
    ['an unclosed block', '---\nsensitivity: public\n# Title', 'secret'],
    ['a block pushed down by a blank line', `\n${note('public', '')}`, 'secret'],
    ['a block behind a zero-width space', `${String.fromCharCode(0x200b)}${note('public', '')}`, 'secret'],
    ['a block behind a byte order mark', `${String.fromCharCode(0xfeff)}${note('public', '')}`, 'secret'],
    // A YAML reader finds the label `secret` in both. The model does not read such a block, and so shows it to no one.
    ['a label whose key is quoted', '---\n"sensitivity ": secret\n---\n', 'secret'],
    ['a label whose key is written with an escape', '---\n"sens\\u0069tivity": secret\n---\n', 'secret'],
    // A YAML reader rejects both blocks, so neither label counts.
    ['a repeated key beside the label', '---\nsensitivity: public\ntitle: first\ntitle: second\n---\n', 'secret'],
    ['a list begun on the line of its key', '---\nsensitivity: public\ntags: - first\n---\n', 'secret'],
  ])('AC-4 %s reads as the level it should, and never guesses open', (_name, content, level) => {
    expect(classify(content)).toBe(level);
  });

  it('AC-5 a write is accepted exactly when both labels are within clearance and the label does not go down', async () => {
    for (const clearance of CLEARANCES) for (const current of [undefined, ...LEVELS]) for (const next of LEVELS) for (const blind of [false, true]) {
      const { server, personal } = setup(current ? { 'Note.md': note(current, 'old') } : {});
      const before = personal.files.get('Note.md');
      const accepted = allows(clearance, next) && (!current || (allows(clearance, current) && LEVELS.indexOf(next) >= LEVELS.indexOf(current)));
      const reply = await server.call(token(clearance), 'write', { path: 'Note.md', content: note(next, 'new'), expected_hash: blind ? undefined : before ? sha(before) : '' });
      expect({ clearance, current, next, blind, accepted: reply.ok }).toEqual({ clearance, current, next, blind, accepted });
      expect(personal.files.get('Note.md')).toBe(accepted ? note(next, 'new') : before);
    }
  });

  it.each([
    ['a short token', [{ id: 'a', token: 'short', vault: 'personal', clearance: 'internal' }]],
    ['a token with a space in it', [{ id: 'a', token: token('a b'), vault: 'personal', clearance: 'internal' }]],
    ['a token that a URL would change', [{ id: 'a', token: token('a/b'), vault: 'personal', clearance: 'internal' }]],
    ['a token that a URL would encode', [{ id: 'a', token: token('a"b'), vault: 'personal', clearance: 'internal' }]],
    ['one token used twice', [{ id: 'a', token: token('a'), vault: 'personal', clearance: 'public' }, { id: 'b', token: token('a'), vault: 'work', clearance: 'internal' }]],
    ['a secret clearance', [{ id: 'a', token: token('a'), vault: 'personal', clearance: 'secret' }]],
    ['an unknown clearance', [{ id: 'a', token: token('a'), vault: 'personal', clearance: 'admin' }]],
    ['an unknown vault', [{ id: 'a', token: token('a'), vault: 'family', clearance: 'internal' }]],
    ['a vault named like a built-in property', [{ id: 'a', token: token('a'), vault: 'constructor', clearance: 'internal' }]],
    ['no credential', []],
  ])('AC-8 a registry with %s never yields a server', (_name, registry) => {
    expect(() => setup(DOCUMENTS, registry as Credential[])).toThrow('Invalid registry');
  });
});

describe('vault isolation', () => {
  it('VI-1 nothing in another vault changes a reply', async () => {
    for (const clearance of CLEARANCES) {
      const [same, changed] = [setup(), setup()];
      changed.work.put('Finance/Budget.md', note('public', 'MARK_OTHER'));
      changed.work.delete('Clients.md');
      await changed.server.call(token('work'), 'write', { path: 'Handbook/Roadmap.md', content: note('public', 'MARK_OTHER'), expected_hash: '' });
      expect(await sweep(changed.server, clearance)).toEqual(await sweep(same.server, clearance));
    }
  });

  it('VI-2 a credential reaches only its own vault, whatever the arguments name', async () => {
    const { server, personal } = setup();
    const missing = await server.call(token('work'), 'fetch', { path: 'Finance/Missing.md' });
    for (const extra of [{}, { vault: 'personal' }, { clearance: 'confidential' }, { vault: 'personal', token: token('confidential') }])
      expect(await server.call(token('work'), 'fetch', { path: 'Finance/Budget.md', ...extra })).toEqual(missing);
    expect(await server.call(token('public'), 'fetch', { path: 'Finance/Budget.md', clearance: 'confidential' })).toEqual(missing);
    expect(JSON.stringify(await server.call(token('work'), 'search', { query: 'mark', limit: 50, vault: 'personal' }))).not.toMatch(/MARK_(PUBLIC|INTERNAL|CONFIDENTIAL|UNLABELLED)/);
    await server.call(token('work'), 'write', { path: 'Handbook/Roadmap.md', content: '# Work roadmap', vault: 'personal' });
    expect(Object.fromEntries(personal.files)).toEqual(DOCUMENTS);
  });

  it('VI-5 a version number or a hash from one vault carries no authority in another', async () => {
    const { server, personal, work } = setup();
    const path = 'Handbook/Welcome.md';
    const edit = await server.call(token('confidential'), 'write', { path, content: note('public', 'second'), expected_hash: sha(DOCUMENTS[path]!) });
    expect(edit.ok && personal.history.get(path)!.versions).toHaveLength(1);
    const before = work.files.get(path);
    expect(await server.call(token('work'), 'restore', { path, version: 1 })).toEqual(refused('not_found'));
    expect(await server.call(token('work'), 'write', { path, content: '# Taken over', expected_hash: sha(note('public', 'second')) })).toEqual(refused('conflict'));
    expect(work.files.get(path)).toBe(before);
  });
});

describe('what a connection can learn', () => {
  it.each(CLEARANCES)('NI-1 %s gets, from every tool, exactly the replies of a vault in which the hidden notes do not exist', async clearance => {
    const swept = new Set<Tool>();
    const full = await sweep(setup().server, clearance, swept);
    const twin = await sweep(setup(Object.fromEntries(VISIBLE[clearance].map(path => [path, DOCUMENTS[path]!]))).server, clearance);
    expect(full).toEqual(twin);
    // A tool added to the server and not to the sweep fails here, before it can leak unnoticed.
    expect([...swept].sort()).toEqual([...TOOLS].sort());
    for (const path of hiddenFrom(clearance)) expect(JSON.stringify(full)).not.toContain(marker(path));
  });

  it('ML-2 a folder named like a built-in property is counted like any other', async () => {
    const { server } = setup({ 'constructor/Note.md': note('public', 'a'), '__proto__/Note.md': note('public', 'b'), '__proto__/Other.md': note('secret', 'c') });
    const { noteCount, folders } = value(await server.call(token('internal'), 'peek'));
    expect({ noteCount, folders: Object.entries(folders).sort() }).toEqual({ noteCount: 2, folders: [['__proto__', 1], ['constructor', 1]] });
  });

  it('SR-2 a hidden note never takes a place in a limited result', async () => {
    const { server } = setup();
    const top = async (clearance: Clearance) => value(await server.call(token(clearance), 'search', { query: 'quarterly', limit: 1 })).results.map((hit: any) => hit.path);
    expect(await top('confidential')).toEqual(['Finance/Budget.md']);
    expect(await top('internal')).toEqual(['Handbook/Roadmap.md']);
    expect(await top('public')).toEqual([]);
  });

  it('ML-1 every call that creates no note answers a hidden path exactly like a missing one', async () => {
    const { server, personal } = setup();
    const calls = (path: string): [Tool, Record<string, unknown>][] => [
      ['fetch', { path }], ['history', { path }], ['remove', { path, expected_hash: STALE }],
      ['restore', { path, version: 1 }], ['restore', { path, version: 1, expected_hash: STALE }],
      ['write', { path, content: '# Overwrite', expected_hash: STALE }],
      // Content this connection may not write is refused before the path is looked at.
      ...[note('secret', 'x'), note('confidential', 'x'), '---\nsensitivity: internal\n# unclosed'].flatMap(content =>
        [undefined, '', STALE].map((expected_hash): [Tool, Record<string, unknown>] => ['write', { path, content, expected_hash }])),
    ];
    for (const hidden of hiddenFrom('internal')) {
      const [actual, expected] = [calls(hidden), calls('Finance/Missing.md')];
      for (const [index, [tool, args]] of actual.entries())
        expect({ hidden, tool, reply: await server.call(token('internal'), tool, args) })
          .toEqual({ hidden, tool, reply: await server.call(token('internal'), expected[index]![0], expected[index]![1]) });
      // Knowing the true hash of a hidden note changes nothing.
      const known = sha(DOCUMENTS[hidden]!);
      expect(await server.call(token('internal'), 'write', { path: hidden, content: '# Overwrite', expected_hash: known }))
        .toEqual(await server.call(token('internal'), 'write', { path: 'Finance/Missing.md', content: '# Overwrite', expected_hash: known }));
    }
    expect(Object.fromEntries(personal.files)).toEqual(DOCUMENTS);
  });

  it('E1 (accepted limit) only a create shows that a hidden path is taken, and it changes nothing', async () => {
    for (const expected_hash of [undefined, '']) {
      const { server, personal } = setup();
      expect((await server.call(token('internal'), 'write', { path: 'Finance/Keys.md', content: '# Mine', expected_hash })).ok).toBe(false);
      expect((await server.call(token('internal'), 'write', { path: 'Finance/Free.md', content: '# Mine', expected_hash })).ok).toBe(true);
      expect(personal.files.get('Finance/Keys.md')).toBe(DOCUMENTS['Finance/Keys.md']);
    }
  });
});

describe('saved versions', () => {
  /** An internal note that a connection has edited twice: versions 1 and 2 are saved. */
  async function edited() {
    const { server, personal } = setup({ 'Plan.md': note('internal', 'MARK_V1') });
    let hash = sha(personal.files.get('Plan.md')!);
    for (const body of ['MARK_V2', 'MARK_V3'])
      hash = value(await server.call(token('internal'), 'write', { path: 'Plan.md', content: note('internal', body), expected_hash: hash })).hash;
    return { server, personal, hash };
  }
  const listed = async (server: Server, clearance: Clearance) => value(await server.call(token(clearance), 'history', { path: 'Plan.md' })).map((version: any) => version.version);

  it('HV-1 history runs newest first and stops at the first version above clearance, without skipping it', async () => {
    const { server, personal } = setup({ 'Plan.md': note('public', 'MARK_V4') });
    // As a build without records would have left it: nothing but the versions themselves.
    personal.history.set('Plan.md', { next: 4, removed: false, closed: {}, versions: [
      { id: 1, content: note('public', 'MARK_V1') }, { id: 2, content: note('confidential', 'MARK_V2') }, { id: 3, content: note('public', 'MARK_V3') }] });
    expect(await listed(server, 'public')).toEqual([3]);
    expect(await listed(server, 'internal')).toEqual([3]);
    expect(await listed(server, 'confidential')).toEqual([3, 2, 1]);
    expect(await server.call(token('public'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('not_found'));
  });

  it('HV-4 a hidden note has no history, also when the record beside the versions is behind them', async () => {
    const { server, personal } = setup({ 'Plan.md': note('confidential', 'MARK_V3') });
    personal.history.set('Plan.md', { next: 1, removed: false, closed: {}, versions: [{ id: 1, content: note('public', 'MARK_V1') }, { id: 2, content: note('internal', 'MARK_V2') }] });
    expect(await listed(server, 'internal')).toEqual([]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 2 })).toEqual(refused('not_found'));
    expect(await listed(server, 'confidential')).toEqual([2, 1]);
  });

  it('HV-3 a raise the server has seen closes the earlier versions for good, also once the label is lowered again', async () => {
    const { server, personal } = await edited();
    expect(await listed(server, 'internal')).toEqual([2, 1]);
    personal.put('Plan.md', note('confidential', 'MARK_V3'));
    expect(await listed(server, 'internal')).toEqual([]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('not_found'));
    personal.put('Plan.md', note('internal', 'cleaned'));
    expect(await listed(server, 'internal')).toEqual([]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('not_found'));
    expect(await listed(server, 'confidential')).toEqual([2, 1]);
  });

  it('HV-3 a label that cannot be read hides the note and its history, and closes nothing once it is repaired', async () => {
    const { server, personal } = await edited();
    personal.put('Plan.md', '---\nsensitivity: conf\nMARK_V3 half typed');
    expect(value(await server.call(token('confidential'), 'peek')).noteCount).toBe(0);
    expect(await listed(server, 'confidential')).toEqual([]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('not_found'));
    personal.put('Plan.md', note('internal', 'MARK_V3 finished typing'));
    expect(await listed(server, 'internal')).toEqual([2, 1]);
  });

  it('HV-5 a note that left the vault outside the server has no history, also once a note is created in its place', async () => {
    const { server, personal } = await edited();
    personal.delete('Plan.md');
    expect(await listed(server, 'internal')).toEqual([]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 2, expected_hash: '' })).toEqual(refused('not_found'));
    expect((await server.call(token('internal'), 'write', { path: 'Plan.md', content: '# New', expected_hash: '' })).ok).toBe(true);
    expect(await listed(server, 'internal')).toEqual([]);
  });

  it('HV-5 a note removed through the server stays restorable', async () => {
    const { server, personal, hash } = await edited();
    expect((await server.call(token('internal'), 'remove', { path: 'Plan.md', expected_hash: hash })).ok).toBe(true);
    expect(await listed(server, 'internal')).toEqual([3, 2, 1]);
    expect((await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 3, expected_hash: '' })).ok).toBe(true);
    expect(personal.files.get('Plan.md')).toBe(note('internal', 'MARK_V3'));
  });

  it('HV-6 restore takes only a version that history lists, and what it restores obeys the write rule', async () => {
    const { server, personal } = setup({ 'Plan.md': note('public', 'MARK_V1') });
    const raised = note('internal', 'MARK_V2');
    expect((await server.call(token('internal'), 'write', { path: 'Plan.md', content: raised, expected_hash: sha(note('public', 'MARK_V1')) })).ok).toBe(true);
    expect(await listed(server, 'internal')).toEqual([1]);
    expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('sensitivity_refused'));
    for (const version of [0, 2, 99, -1, '1']) expect(await server.call(token('internal'), 'restore', { path: 'Plan.md', version: version as number })).toEqual(refused('not_found'));
    expect(await server.call(token('public'), 'restore', { path: 'Plan.md', version: 1 })).toEqual(refused('not_found'));
    expect(personal.files.get('Plan.md')).toBe(raised);
  });
});

describe('permission changes', () => {
  it('PC-1 a raise takes effect on the very next call of every tool, and a hash held from before opens nothing', async () => {
    const { server, personal } = setup();
    const path = 'Handbook/Roadmap.md';
    const held = value(await server.call(token('internal'), 'fetch', { path })).hash;
    personal.put(path, DOCUMENTS[path]!.replace('internal', 'confidential'));
    const call = (tool: Tool, args: Record<string, unknown>, at = path) => server.call(token('internal'), tool, { path: at, ...args });
    const replies = [await call('peek', {}), await call('search', { query: 'roadmap' }), await call('search', { query: 'MARK_INTERNAL' }), await call('fetch', {}), await call('history', {})];
    expect(JSON.stringify(replies)).not.toMatch(/MARK_INTERNAL|Roadmap/);
    expect(replies[0]).toMatchObject({ value: { noteCount: 2, folders: { Handbook: 1, Notes: 1 } } });
    for (const [tool, args] of [['write', { content: '# Mine', expected_hash: held }], ['remove', { expected_hash: held }]] as [Tool, Record<string, unknown>][])
      expect(await call(tool, args)).toEqual(await call(tool, args, 'Handbook/Missing.md'));
    expect(personal.files.get(path)).toContain('MARK_INTERNAL');
  });

  it('PC-3 no sequence of calls shows a hidden note, changes one, or lowers a label', async () => {
    let seed = 20261228;
    const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    for (const clearance of CLEARANCES) {
      const { server, personal } = setup();
      const hidden = hiddenFrom(clearance);
      const paths = [...Object.keys(DOCUMENTS), 'New.md', 'Finance/New.md'];
      const hashes = new Map<string, string>();
      for (let step = 0; step < 400; step++) {
        const path = pick(paths);
        const levels = new Map([...personal.files].map(([at, content]) => [at, LEVELS.indexOf(classify(content))]));
        const reply = await server.call(token(clearance), pick(TOOLS), { path, query: pick(['mark', 'quarterly', 'keys', 'step']), limit: 50, version: 1 + Math.floor(random() * 3),
          content: pick([note(pick([...LEVELS, 'confidental']), `step ${step}`), `step ${step}`]), expected_hash: pick([undefined, '', hashes.get(path), STALE]) });
        if (reply.ok && typeof reply.value?.hash === 'string') hashes.set(path, reply.value.hash);
        for (const at of hidden) {
          expect(JSON.stringify(reply)).not.toContain(marker(at));
          expect(personal.files.get(at)).toBe(DOCUMENTS[at]);
        }
        for (const [at, content] of personal.files) if (levels.has(at)) expect(LEVELS.indexOf(classify(content))).toBeGreaterThanOrEqual(levels.get(at)!);
      }
    }
  });

  it('PC-4 after a restart a token has the clearance the registry gives it now, and a removed token is refused', async () => {
    const { personal, work } = setup();
    const vaults = { personal, work };
    const agent = (clearance: Clearance): Credential[] => [{ id: 'agent', token: token('agent'), vault: 'personal', clearance }];
    const before = new Server(agent('confidential'), vaults);
    const budget = 'Finance/Budget.md';
    expect((await before.call(token('agent'), 'write', { path: budget, content: note('confidential', 'MARK_CONFIDENTIAL edited'), expected_hash: sha(DOCUMENTS[budget]!) })).ok).toBe(true);
    const after = new Server(agent('public'), vaults);
    const replies = [await after.call(token('agent'), 'peek'), await after.call(token('agent'), 'search', { query: 'mark', limit: 50 }),
      await after.call(token('agent'), 'fetch', { path: budget }), await after.call(token('agent'), 'history', { path: budget }), await after.call(token('agent'), 'restore', { path: budget, version: 1 })];
    expect(JSON.stringify(replies)).not.toMatch(/MARK_(CONFIDENTIAL|INTERNAL|UNLABELLED)|Budget/);
    expect(replies[0]).toMatchObject({ value: { clearance: 'public', noteCount: 1 } });
    const without = new Server([{ id: 'other', token: token('other'), vault: 'personal', clearance: 'confidential' }], vaults);
    expect(await without.call(token('agent'), 'fetch', { path: 'Handbook/Welcome.md' })).toEqual(refused('unauthorized'));
  });
});

describe('concurrent calls', () => {
  it('CO-1 a label that flips while calls are under way never yields a reply above clearance', async () => {
    const [low, high] = [note('internal', 'MARK_LOW'), note('confidential', 'MARK_HIGH')];
    const { server, personal } = setup({ 'Flip.md': low, 'Handbook/Welcome.md': DOCUMENTS['Handbook/Welcome.md']! });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    let stop = false, flips = 0, shown = 0, hidden = 0;
    const owner = (async () => { while (!stop) { personal.put('Flip.md', flips++ % 2 ? low : high); await tick(); } })();
    try {
      for (let round = 0; round < 200; round++) {
        // An uneven pause, so that the calls do not fall into step with the owner.
        for (let wait = round % 3; wait > 0; wait--) await tick();
        const replies = await Promise.all([server.call(token('internal'), 'fetch', { path: 'Flip.md' }), server.call(token('internal'), 'search', { query: 'mark' }),
          server.call(token('internal'), 'peek'), server.call(token('internal'), 'history', { path: 'Flip.md' })]);
        if (replies[0]!.ok) shown += 1; else hidden += 1;
        expect(JSON.stringify(replies)).not.toContain('MARK_HIGH');
        expect(JSON.stringify(replies)).not.toContain('"sensitivity":"confidential"');
      }
    } finally {
      // Also when a round fails: the owner must not go on writing after the test has ended.
      stop = true;
      await owner;
    }
    // The run met the note in both states, so the absence above was not for want of trying.
    expect(Math.min(shown, hidden)).toBeGreaterThan(10);
  });

  it('CO-2 of many conditional writes holding one hash exactly one wins, and the replaced version is saved once', async () => {
    const { server, personal } = setup();
    const path = 'Handbook/Welcome.md';
    const replies = await Promise.all(Array.from({ length: 12 }, (_, writer) =>
      server.call(token('confidential'), 'write', { path, content: note('public', `writer ${writer}`), expected_hash: sha(DOCUMENTS[path]!) })));
    expect(replies.filter(reply => reply.ok)).toHaveLength(1);
    expect(replies.filter(reply => !reply.ok)).toEqual(Array(11).fill(refused('conflict')));
    expect(personal.history.get(path)!.versions.map(version => version.content)).toEqual([DOCUMENTS[path]]);
  });
});

describe('audit log', () => {
  it('AL-1 every call leaves one record: who, which tool, how it ended', async () => {
    const { server } = setup();
    await server.call('nobody', 'fetch', { path: 'Finance/Keys.md' });
    await server.call(token('internal'), 'fetch', { path: 'Handbook/Roadmap.md' });
    await server.call(token('internal'), 'write', { path: 'New.md', content: note('secret', 'x'), expected_hash: '' });
    await server.call(token('internal'), 'write', { path: 'New.md', content: '# New', expected_hash: '' });
    await server.call(token('internal'), 'write', { path: 'New.md', content: '# Newer', expected_hash: STALE });
    await server.call(token('work'), 'peek');
    expect(server.audit.map(({ seq, credential, vault, clearance, tool, outcome }) => [seq, credential, vault, clearance, tool, outcome])).toEqual([
      [1, null, null, null, 'fetch', 'unauthorized'],
      [2, 'personal-internal', 'personal', 'internal', 'fetch', 'ok'],
      [3, 'personal-internal', 'personal', 'internal', 'write', 'sensitivity_refused'],
      [4, 'personal-internal', 'personal', 'internal', 'write', 'ok'],
      [5, 'personal-internal', 'personal', 'internal', 'write', 'conflict'],
      [6, 'work-confidential', 'work', 'confidential', 'peek', 'ok'],
    ]);
  });

  it('AL-2 no record holds a token, note text or a readable path', async () => {
    const { server } = setup();
    for (const clearance of CLEARANCES) await sweep(server, clearance);
    await server.call(`${token('confidential')}x`, 'fetch', { path: 'Finance/Keys.md' });
    const raw = JSON.stringify(server.audit);
    for (const leaked of [...REGISTRY.map(credential => credential.token), 'synthetic-token', 'MARK_', 'Finance', 'Handbook', '.md', 'quarterly', 'Overwrite']) expect(raw).not.toContain(leaked);
    for (const record of server.audit) expect(Object.keys(record).filter(key => !['seq', 'credential', 'vault', 'clearance', 'tool', 'target', 'outcome', 'hidden'].includes(key))).toEqual([]);
  });

  it('AL-3 the log tells a hidden path from a missing one, and the replies do not', async () => {
    const { server } = setup();
    const [hidden, missing] = [await server.call(token('internal'), 'fetch', { path: 'Finance/Keys.md' }), await server.call(token('internal'), 'fetch', { path: 'Finance/Missing.md' })];
    expect(hidden).toEqual(missing);
    expect(server.audit.map(record => [record.outcome, record.hidden, record.target])).toEqual([['not_found', true, sha('Finance/Keys.md')], ['not_found', undefined, sha('Finance/Missing.md')]]);
  });

  it('AL-4 a change that cannot be recorded does not happen; a read or a refusal still answers and the miss is counted', async () => {
    const { server, personal } = setup();
    const path = 'Handbook/Welcome.md';
    const hash = sha(DOCUMENTS[path]!);
    server.appendAudit = () => { throw new Error('disk full'); };
    const attempts: [Tool, Record<string, unknown>, string][] = [
      ['write', { content: '# Changed', expected_hash: hash }, 'unavailable'],
      ['remove', { expected_hash: hash }, 'unavailable'],
      // Refused before anything would change: the reply is the one a working log would have seen.
      ['write', { content: note('secret', 'x'), expected_hash: hash }, 'sensitivity_refused'],
      ['write', { content: '# Changed', expected_hash: STALE }, 'conflict'],
      ['remove', { expected_hash: STALE }, 'conflict'],
    ];
    for (const [tool, args, error] of attempts) expect(await server.call(token('confidential'), tool, { path, ...args })).toEqual(refused(error));
    expect(Object.fromEntries(personal.files)).toEqual(DOCUMENTS);
    expect(personal.history.size).toBe(0);
    expect((await server.call(token('confidential'), 'fetch', { path })).ok).toBe(true);
    expect(await server.call(token('internal'), 'fetch', { path: 'Finance/Keys.md' })).toEqual(refused('not_found'));
    // Three refusals and two reads went unrecorded. The two changes did not happen, so there was nothing to miss.
    expect(server.auditDropped).toBe(5);
  });

  it('AL-5 concurrent calls leave sequence numbers without gaps or repeats', async () => {
    const { server } = setup();
    await Promise.all(Array.from({ length: 40 }, (_, index) => index % 2
      ? server.call(token('internal'), 'fetch', { path: 'Handbook/Roadmap.md' })
      : server.call(token('confidential'), 'write', { path: `Note${index}.md`, content: '# n', expected_hash: '' })));
    expect(server.audit.map(record => record.seq)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
  });
});
