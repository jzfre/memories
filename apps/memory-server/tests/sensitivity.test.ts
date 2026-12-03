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
  ['---', 'secret', false],
  ['---\n', 'secret', false],
  ['--- \t', 'secret', false],
])('classifies %j as %s', (content, level, readable) => {
  expect(classify(content)).toEqual({ level, readable });
});

it('separates metadata from the body and keeps a BOM out of both', () => {
  expect(readFrontmatter('\uFEFF---\r\ntitle: T\r\n---\r\n# Body')).toEqual({ data: { title: 'T' }, body: '# Body', readable: true });
  expect(readFrontmatter('# Plain')).toEqual({ data: {}, body: '# Plain', readable: true });
  expect(readFrontmatter('---\naliases: [broken\n---\n# Fallback')).toEqual({ data: {}, body: '# Fallback', readable: false });
  expect(readFrontmatter('---')).toEqual({ data: {}, body: '---', readable: false });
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
