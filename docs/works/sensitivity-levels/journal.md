# Sensitivity levels and credential clearance

## Asked

Make a note's `sensitivity` label decide which MCP connections can see it, with
the clearance on the credential. A hidden note must be invisible on every tool.

- Design: [spec](../../superpowers/specs/2026-12-03-sensitivity-levels-design.md)
- Plan: [plan](../../superpowers/plans/2026-12-03-sensitivity-levels.md)

## Approach

- `src/sensitivity.ts` classifies content; `VaultStore` enforces inside its
  locked sections; `VaultScope` binds a store to one clearance.
- Maintenance keeps one report per clearance from one scan.
- Registry credentials carry a clearance. The legacy `token` means `internal`.

## Decisions

- Store methods without a clearance are the unscoped operator view.
- Error codes: `SENSITIVITY_REFUSED` and `UNAVAILABLE_PATH`.
- `maintenance.json` stays the `internal` report; a saved report without a
  `clearance` field is treated as absent; `overview.md` is no longer written.
- Delimiter lines may carry trailing spaces or tabs; `---` then `---` is empty.
- A lone, unclosed or late `---` opener and YAML with a warning fail closed.
- Unreadable paths are hidden; a history walk stops at an unreadable version.
- Served counts cover only notes visible at that moment.
- A hidden path answers like a missing one on writes that carry a hash.
- Owner decision, 2026-12-04: a file the server cannot read is left out for
  connections. `scan()` returns such paths; the maintenance command prints
  them as `unreadableFiles` and the service log counts them. A fault that is
  not one file's (permissions, no descriptors, an unreadable folder) still
  fails the scan, or a broken host would be served as a smaller vault.
- Owner decision, 2026-12-04: versions saved before a label was raised stay
  closed. `seal.json` beside a path's versions records the level the path was
  seen at and whether an MCP removal took the note away. Cost accepted by the
  owner: a note deleted, renamed or moved outside MCP cannot be restored
  through MCP.
- Only a readable label closes versions; a half-typed label must not.
- Version stamps only go up per path, so the record ignores the clock.
- A look that finds a path empty writes nothing down. Recording it was tried
  and dropped: one scan of an unmounted vault closed every history for good.
- A record that cannot be saved does not fail a read or a completed write; a
  look waits 250 ms for the lock and holds what it saw in memory, where it
  counts as written until the next look or write saves it.
- Docs: a `confidential` credential goes only to clients with a local model.
- Credentials marked `private` authenticate only on a second loopback port.
- A write without a hash onto a hidden path is refused; refused content is
  checked before the path, so its refusal is path-blind.
- From the code review of 2026-12-04: a lone carriage return ends a line when
  a label is read; a removal is recorded before the delete and taken back if
  it fails; a failed create takes its closure back; a record catches up with
  versions an earlier build saved; MCP labels filesystem errors by code.
- From the Copilot reviews that day: every read inside a write or removal is a
  recorded look; a write answers with what it wrote; a failed scan keeps what
  it saw; a look reads the recorded removal first, and again if the record
  changed; a removal under way names its note, and is undone if its path is in
  use; a create's closure is its own mark; only a plain YAML mapping is read.
- Kept after that review: a call for one path answers not found on a host
  fault too, so hidden and unreadable notes cannot be told apart.
- Version is `0.3.0`.

## Changed

- Code: `sensitivity.ts`, `scope.ts`, `vault.ts`, `state.ts`, `mcp.ts`,
  `config.ts`, `http.ts`, `main.ts`.
- Docs: `README.md`, `docs/filesystem-memories.md`, `docs/note-model.md`,
  `docs/brain/architecture.md`, `docs/agents.md`, `deploy/README.md`,
  `deploy/vaults.example.json`, `skills/using-memories/SKILL.md`.

## Validated

- `pnpm test && pnpm typecheck && pnpm build && pnpm test:compiled`: exit 0;
  14 test files, 342 tests passed; compiled stdio and HTTP smoke passed.
- Each of the 82 record-keeping rules in `vault.ts` removed in turn: every
  removal fails a test. A concurrent run over two stores sharing one state
  directory settled and never offered a version its record closes.
- `git diff --check main...HEAD`: no output.
- Privacy scan of the lines added since `main` and of the commit messages:
  only loopback addresses, generic example paths, placeholders and attribution.
