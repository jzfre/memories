# Sensitivity levels and credential clearance

## Asked

Make a note's `sensitivity` label decide which MCP connections can see it, with
the clearance on the credential. A hidden note must be invisible on every tool.

- Design: [spec](../../superpowers/specs/2026-12-03-sensitivity-levels-design.md)
- Plan: [plan](../../superpowers/plans/2026-12-03-sensitivity-levels.md)

## Approach

- `src/sensitivity.ts` classifies content; `VaultStore` enforces inside its
  locked sections; `VaultScope` binds a store to one clearance.
- Maintenance keeps one report per clearance from one scan; the overview is
  rendered at read time.
- Registry credentials carry a clearance. The legacy `token` means `internal`.

## Decisions

- Store methods without a clearance are the unscoped operator view.
- Error codes: `SENSITIVITY_REFUSED` and `UNAVAILABLE_PATH`.
- `maintenance.json` stays the `internal` report; the other two are new files.
- A saved report without a `clearance` field is treated as absent.
- `overview.md` is no longer written.
- Delimiter lines may carry trailing spaces or tabs; `---` then `---` is empty.
- A lone or unclosed `---` opener fails closed as `secret`.
- Unreadable paths (too large, not UTF-8, symlink) count as hidden.
- The history walk stops at the first unreadable saved version.
- Served counts cover only notes visible at that moment.
- A hidden path answers like a missing one on writes that carry a hash.
- Listing, search and `kb_peek` still fail while the vault holds an unreadable
  Markdown file; this is unchanged.
- Docs state that a `confidential` credential goes only to clients whose model
  runs on the owner's machines.
- The local-only listener is built: credentials marked `private` authenticate
  only on a second loopback port, by bearer header.
- A write without a hash onto a hidden path is refused (`UNAVAILABLE_PATH`).
- Refused content is checked before the path, so its refusal is path-blind.
- A `---` block that does not start on the first line fails closed.
- YAML that parses only with a warning fails closed; the parser prints nothing.
- Version is `0.3.0`.

## Changed

- Code: `sensitivity.ts`, `scope.ts`, `vault.ts`, `state.ts`, `mcp.ts`,
  `config.ts`, `http.ts`, `main.ts`.
- Docs: `README.md`, `docs/filesystem-memories.md`, `docs/note-model.md`,
  `docs/brain/architecture.md`, `docs/agents.md`, `deploy/README.md`,
  `deploy/vaults.example.json`, `skills/using-memories/SKILL.md`.

## Validated

- `pnpm test && pnpm typecheck && pnpm build && pnpm test:compiled`: exit 0;
  13 test files, 195 tests passed; compiled stdio and HTTP smoke passed.
- `git diff --check main...HEAD`: no output.
- Scan of the 2587 added lines in `git diff main...HEAD`: URLs and IPs are
  loopback only (`127.0.0.1`, `localhost`); 1 e-mail, the commit attribution
  address in the plan; home paths are the generic `/home/memories` and `~/`
  examples; long strings are placeholders, test credentials or file paths.
