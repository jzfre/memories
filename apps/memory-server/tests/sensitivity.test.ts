import { expect, it, vi } from 'vitest';
import { CLEARANCES, LEVELS, allows, below, classify, parseClearance, readFrontmatter, type Clearance } from '../src/sensitivity.js';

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
  // A null is not a mapping either; only a block with nothing in it is empty.
  ['---\n~\n---\n', 'secret', false],
  ['---\nnull\n---\n', 'secret', false],
  ['---\n# only a comment\n---\n', 'internal', true],
  ['---\n  \n\n---\n', 'internal', true],
  ['---', 'secret', false],
  ['---\n', 'secret', false],
  ['--- \t', 'secret', false],
  // A block that does not start on the first line fails closed.
  ['\n---\nsensitivity: secret\n---\n# x', 'secret', false],
  ['\n\r\n \n---\nsensitivity: public\n---\n# x', 'secret', false],
  [' ---\nsensitivity: public\n---\n# x', 'secret', false],
  ['\uFEFF\uFEFF---\nsensitivity: public\n---\n# x', 'secret', false],
  ['\u200B---\nsensitivity: public\n---\n# x', 'secret', false],
  ['\n---\n# never closed', 'secret', false],
  ['\uFEFF---', 'secret', false],
  ['----\nsensitivity: secret\n----\n# Four dashes', 'internal', true],
  ['\n# Text\n---\nsensitivity: secret\n---\n', 'internal', true],
  ['', 'internal', true],
  // A lone carriage return ends a line in Obsidian, so it does here.
  ['---\rsensitivity: secret\r---\r# Old Mac line endings', 'secret', true],
  ['---\ntitle: T\rsensitivity: confidential\n---\n# Mixed', 'confidential', true],
  ['---\rsensitivity: public\r---\r# x', 'public', true],
  ['\r\r---\rsensitivity: public\r---\r# x', 'secret', false],
  ['---\rsensitivity: public\r# never closed', 'secret', false],
  // YAML that parses only with a warning, and a key repeated in another spelling.
  ['---\nsensitivity: !custom public\n---\n', 'secret', false],
  ['---\n"sensitivity ": secret\n---\n', 'secret', true],
  ['---\n"sensitivity ": public\nsensitivity: public\n---\n', 'secret', false],
  // Only a plain mapping with plain keys is read. Anything else may show another reader a label not found here.
  ['---\n!!omap\n- sensitivity: secret\n---\n', 'secret', false],
  ['---\n!!omap\n- sensitivity: public\n---\n', 'secret', false],
  ['---\n!!set\n? sensitivity\n---\n', 'secret', false],
  ['---\n!!binary aGVsbG8=\n---\n', 'secret', false],
  ['---\n!!timestamp 2026-01-01\n---\n', 'secret', false],
  ['---\n<<: {sensitivity: secret}\n---\n', 'secret', false],
  ['---\n? [sensitivity]\n: secret\n---\n', 'secret', false],
  ['---\n!!map\nsensitivity: confidential\n---\n', 'confidential', true],
  ['---\n? sensitivity\n: confidential\n---\n', 'confidential', true],
])('classifies %j as %s', (content, level, readable) => {
  expect(classify(content)).toEqual({ level, readable });
});

it('reads YAML with a warning as unreadable without printing anything', () => {
  const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(readFrontmatter('---\nsensitivity: !custom public\n---\n# Body')).toEqual({ data: {}, body: '# Body', readable: false });
    expect(emitted).not.toHaveBeenCalled();
    expect(warned).not.toHaveBeenCalled();
  } finally { emitted.mockRestore(); warned.mockRestore(); }
  expect(readFrontmatter('---\ntitle: "Quoted: title"\ntags: [one, two]\ncreated: 2026-01-02\nsensitivity: \'public\'\n---\n# Body')).toEqual({
    data: { title: 'Quoted: title', tags: ['one', 'two'], created: '2026-01-02', sensitivity: 'public' }, body: '# Body', readable: true });
});

it('separates metadata from the body and keeps a BOM out of both', () => {
  expect(readFrontmatter('\uFEFF---\r\ntitle: T\r\n---\r\n# Body')).toEqual({ data: { title: 'T' }, body: '# Body', readable: true });
  expect(readFrontmatter('# Plain')).toEqual({ data: {}, body: '# Plain', readable: true });
  expect(readFrontmatter('---\naliases: [broken\n---\n# Fallback')).toEqual({ data: {}, body: '# Fallback', readable: false });
  expect(readFrontmatter('---')).toEqual({ data: {}, body: '---', readable: false });
  expect(readFrontmatter('---\ntitle: T\nno close')).toEqual({ data: {}, body: '---\ntitle: T\nno close', readable: false });
  // The body keeps its own line endings, whichever they are.
  expect(readFrontmatter('---\r\ntitle: T\r\n---\r\n# Body\r\nmore\r\n')).toEqual({ data: { title: 'T' }, body: '# Body\r\nmore\r\n', readable: true });
  expect(readFrontmatter('---\rtitle: T\r---\r# Body\rmore')).toEqual({ data: { title: 'T' }, body: '# Body\rmore', readable: true });
  expect(readFrontmatter('---\ntitle: T\n---')).toEqual({ data: { title: 'T' }, body: '', readable: true });
});

it('orders the levels, never clears secret, and parses a clearance strictly', () => {
  expect(LEVELS).toEqual(['public', 'internal', 'confidential', 'secret']);
  expect([allows('public', 'public'), allows('public', 'internal'), allows('internal', 'confidential'), allows('confidential', 'confidential')])
    .toEqual([true, false, false, true]);
  for (const clearance of CLEARANCES) expect(allows(clearance, 'secret')).toBe(false);
  expect(allows('secret' as Clearance, 'secret')).toBe(false);
  expect([below('public', 'internal'), below('internal', 'internal'), below('secret', 'confidential')]).toEqual([true, false, false]);
  expect(parseClearance(undefined)).toBe('internal');
  for (const clearance of CLEARANCES) expect(parseClearance(clearance)).toBe(clearance);
  for (const bad of ['', 'secret', 'Internal', ' internal', 'admin']) expect(() => parseClearance(bad)).toThrow('Invalid clearance');
});
