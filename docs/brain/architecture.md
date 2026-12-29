# Memories architecture

`apps/memory-server` serves current Markdown files through nine MCP tools and
an overview resource. Each vault has a separate root, recoverable history, lock,
and maintenance state. Keep vaults, credentials, deployed units, and operational
records outside the source checkout. Example Linux layouts are in the
[deployment guide](../../deploy/README.md).

## Vault isolation

`src/config.ts` loads legacy personal-only environment configuration or a private
`MEMORIES_CONFIG` JSON registry. A registry binding contains an ID, absolute vault
and state paths, and a distinct HTTP credential. Examples use `personal`, `work`,
and `family`; IDs are configurable, with `personal` as the required default.

`src/http.ts` authenticates and selects exactly one binding before constructing
its MCP server. All tools and resources stay within that binding; the client
cannot select another vault through tool arguments. `kb_peek.vault` and server
initialization instructions identify the authorized scope. Reject overlapping
physical roots/state, duplicate IDs/tokens, and conflicting URL/header credentials.
Local stdio and maintenance use `MEMORIES_VAULT_ID`, defaulting to `personal`;
an unknown explicit ID fails instead of falling back.

## Sensitivity and clearance

A note's `sensitivity` is `public`, `internal`, `confidential` or `secret`; no
label means `internal` and an unreadable label means `secret`. Each credential
in the private registry carries a clearance (`public`, `internal` or
`confidential`; legacy `token` means `internal`). Stdio and the maintenance
command read `MEMORIES_CLEARANCE`. A note above the clearance is hidden and
answers like a missing path.

Enforcement lives in `VaultStore` behind `VaultScope`: `src/http.ts` builds the
MCP server bound to the credential's clearance, and handlers have no unscoped
path. Labels never go down through MCP. Maintenance keeps one report per
clearance and renders the overview at read time. Source paths:
`src/sensitivity.ts` (levels and classification), `src/scope.ts` (the bound
store), `src/config.ts` (registry and credentials), `src/state.ts` (reports,
overview, level counts). The rules that must always hold, with the
test that holds each, are in [security invariants](../security-invariants/README.md);
`tests/sensitivity-invariants.test.ts` checks the ones that span tools. See the [operating guide](../filesystem-memories.md#sensitivity-levels)
and the [note model](../note-model.md).

## Note changes and recovery

`kb_remove` requires the note's fetched SHA-256, saves its content in private
history and removes only that file. `kb_restore` can recreate the removed note;
pass an empty `expected_hash` to avoid replacing a note recreated in the meantime.
A note that left the vault outside MCP cannot be restored through MCP, and
versions saved before a path was seen above a connection's clearance stay
closed to it: `VaultStore` keeps that record (`seal.json`) beside the versions.
History is kept per path as spelled, so `checkedPath` accepts only the stored
spelling of each path segment; on a disk where letter case or Unicode form does
not tell two names apart, any other spelling raises `OTHER_SPELLING`. Like
everything else found in place that cannot be read, it reads like a missing
path, refuses a create, and ends a removal's account of the path's absence.
Restoring an existing note accepts its current hash and preserves its current
content in history. Omitting the restore precondition remains supported for
older clients. Ordinary Markdown and existing frontmatter remain supported;
templates are editorial conventions rather than a storage schema.

## Clients and synchronization

Global client configuration uses personal. A project replaces the same `memories`
connection with its assigned credential and disables any independent connector
that exposes another vault. Verify the returned vault before memory use. New
repositories/worktrees need their own configuration; a parent outside a Git root
is not a reliable source of inherited settings. MCP authorization does not limit
an agent's independent OS permissions.

Each vault connects to a separate Obsidian remote vault and Headless Sync service.
Desktop Sync and Headless Sync must not write the same local vault. MCP state is
outside Sync. For migration, back up source notes/history/configuration, verify
independent remote downloads before removing originals, and transfer associated
history so restoration cannot expose migrated notes through the old vault.

## Repository privacy

Use generic fixtures and examples only. Actual project names, directory mappings,
host identities, deployment domains, credentials, and vault contents belong in
private configuration or the authorized owner vault, never repository files.
