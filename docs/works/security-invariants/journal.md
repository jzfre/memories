# Security invariants and regression tests

## Asked

Formal security invariants for the credential and clearance model, a
requirements matrix, and a prioritized Vitest regression plan with a simplified
reference implementation and synthetic documents. Then: fix what the work
found, and turn the plan into tests.

## Approach

- [Rules, matrix and plan](../../security-invariants/README.md), with a small
  in-memory model and 56 example tests beside it (not part of the suite).
- The rules that span tools are checked against the real server in
  `apps/memory-server/tests/sensitivity-invariants.test.ts`.

## Decisions

- The main check compares two vaults reply by reply: the fixture, and a twin
  holding only the notes visible at that clearance. It replaces lists of marker
  strings and fails when the server offers a tool the sweep does not call.
- Found: on a disk that takes two spellings for one file, history was kept per
  spelling, so a raise recorded under one left versions saved under the other
  open. `checkedPath` now accepts only the stored spelling of each segment
  (one `realpath` per segment); another spelling answers like a missing path.
  Alternative not taken: keying history by the stored spelling, which would
  have touched every record path.
- The two oversized-upload tests failed in most runs on macOS with Node 24.16:
  the server answers 413 and closes while the body is still being sent. They
  now accept the closed connection as a refusal. The server was not changed.
- Removing a note and restoring an older, lower-labelled version is the known
  copy-down limit, not a lowered label.
- No audit log was built. Rules AL-1 to AL-6 are proposed; the owner decides.
- Review round 1 found the model at odds with the server or its own rules in
  three places.
  It now reads only plain `word: text` metadata and takes anything else as
  `secret`, closes saved versions only on a label it could read, and lets a
  refusal keep its reply when the log fails. The label-flip tests stop the
  owner in `finally`, and the upload tests count only a closed connection as
  a refusal, not an answer that fails to parse.
- Review round 2: answering another spelling as a missing path left a removal
  on record for it accounting for an absence although the path was in use.
  `checkedPath` now raises `OTHER_SPELLING`, which every caller already treats
  as something in place that cannot be read. Known limit: a listing does not
  link a stored name to a record under another spelling; a call on it does.
  The label-flip test searched escaped JSON for a quoted pattern, which could
  not match; it now reads the decoded text and checks the pattern can match.
- Review rounds 3 and 4 named token checks without detail: the model now
  compares tokens in constant time and takes only tokens made of characters a
  URL leaves as it is, which is narrower than what `http.ts` takes.

## Validated

On a clean copy, macOS (APFS), Node 24.16: 374 tests pass three runs in a row,
`tsc --noEmit` clean. The spelling test fails without the fix. Eight faults
seeded into the real source each made a test fail. Not run on Linux.

## Changed

`src/vault.ts` (`checkedPath`), `tests/sensitivity-invariants.test.ts` (new),
`tests/sensitivity-store.test.ts`, `tests/server.test.ts`,
`docs/security-invariants/`, `docs/filesystem-memories.md`, `docs/brain/architecture.md`.
