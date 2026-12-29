# Architecture and operation

Each Markdown vault is a separate knowledge base. A desktop uses Obsidian desktop Sync; the server uses official Headless Sync and runs Memories against its local copies. Seed each server vault from its authoritative remote vault and verify synchronization in both directions.

```mermaid
flowchart LR
  Desktop[Desktop Obsidian vault] <-->|Obsidian Sync| Remote[Encrypted remote vault]
  Remote <-->|Headless Sync| Vault[Server Markdown vault]
  Clients[Codex and authorized MCP clients] -->|HTTPS| Tunnel[Cloudflare Tunnel]
  Tunnel -->|Loopback HTTP| MCP[Memories]
  MCP <--> Vault
  MCP --> State[Private history and maintenance state]
```

Configure a private HTTPS deployment, such as `https://memories.example.com/mcp`, and verify authentication, tool discovery and actual retrieval in each client. The server uses Headless Sync without an Obsidian desktop process. See [Obsidian Headless](https://obsidian.md/help/headless) and [Headless Sync](https://obsidian.md/help/sync/headless).

## Client workflow and tools

For a question involving the owner's life, projects or prior decisions, start with `kb_peek`, search the topic, then fetch the useful notes. Verify facts that may have changed. Save lasting findings and corrections in the relevant notes, retaining sources and uncertainty. The [client skill](../skills/using-memories/SKILL.md) and MCP initialization instructions describe this behavior; the server cannot force every model to retrieve on every turn.

| Tool | Operation |
|---|---|
| `kb_peek(topic?, limit?)` | Relevant snippets, recent notes, folder counts and maintenance summary |
| `search(query, limit?)` | Ranked lexical search across titles, paths, aliases, tags and note text |
| `fetch(id)` | Complete current note, metadata and full-file SHA-256; `id` is the exact relative path, including `.md`, returned by `kb_peek` or `search` |
| `kb_write(path, content, expected_hash?)` | Create or replace Markdown, preserving an existing version |
| `kb_edit(path, find, replace, expected_hash?)` | Replace exactly one raw-text occurrence (case-, accent- and whitespace-sensitive), preserving the rest of the note |
| `kb_remove(path, expected_hash)` | Remove one current note after checking its fetched SHA-256; retain its last content in private history |
| `kb_history(path)` | List previous MCP versions by version, hash and time, without content |
| `kb_restore(path, version, expected_hash?)` | Restore a version, saving current content first; pass the current hash to reject stale restoration or `""` to recreate only a missing note |
| `kb_maintenance()` | Refresh changed-file, duplicate, link and navigation reports |

The `memories://overview` resource provides bounded Markdown navigation. See [ChatGPT setup](chatgpt.md) for the web form and mobile verification, or [agent setup](agents.md) for other harnesses.

Search is case- and accent-insensitive and requires every supplied keyword to match somewhere in a note's searchable fields. Use short topic phrases; try alternate names in separate searches. Results contain bounded snippets; fetch the note before relying on details or editing it. Search reads current files directly and needs no maintenance scan to become fresh.

Optional YAML frontmatter supplies title, tags and aliases. Ordinary Markdown without frontmatter works too. Writes preserve the content supplied by the client without imposing a note template.

`kind` and `status` are editorial metadata; the server does not validate them. `sensitivity` is enforced; see below. See the
[proposed note model](note-model.md) for a small template vocabulary and a
compatible cleanup process. Existing notes and their frontmatter remain readable.

### Sensitivity levels

A note's `sensitivity` frontmatter value decides which connections may see it. Each credential carries a clearance, the highest level it may read.

| Level | Who may read it through MCP | Handling rule for the agent |
|---|---|---|
| `public` | Every connection | May be quoted anywhere |
| `internal` | Hosted and local models | Use it to help the owner; never publish or send it elsewhere |
| `confidential` | Local models only | Must not leave the owner's machines |
| `secret` | No connection, ever | Only the owner sees it, in Obsidian |

The server cannot see which model is behind a client, so "local" and "hosted" are properties of the credential. Give a `confidential` credential only to clients whose model runs on the owner's machines. A local harness that calls a hosted model counts as hosted.

The server reads the level this way:

- No frontmatter, empty frontmatter or no `sensitivity` key means `internal`.
- One of the four words (trimmed, case-insensitive) means that level.
- Anything the server cannot read with certainty means `secret`: an opening `---` with no closing line (even when it is the whole file), a note whose first visible line is `---` but whose very first line is not exactly `---` (spaces or tabs after it allowed), for example a lone `---` rule after a blank line or a `---` with another invisible character before or after it, YAML that fails to parse, parses only with a warning (for example a custom tag such as `!custom`) or is not a mapping, a value that is not one of the four words, or more than one key spelling `sensitivity` in a different case or with stray spaces.
- A misspelled key name, such as `sensitvity`, is not a label: the note counts as unlabelled (`internal`). Start notes from the templates so the key is never typed by hand.
- A path the server cannot read and classify (too large, not UTF-8, a symlink, a name with a backslash) is hidden from a connection: it is left out of listings, search, the overview and reports, and answers like a missing path.
- A path must be spelled exactly as the file is stored. On a disk that takes `plan.md` and `Plan.md` (or two
  Unicode forms of one name) for the same file, any other spelling is answered like a note the connection may
  not see: it reads like a missing path, and no note can be written, created or restored there. A note so has
  one history.
- Saved history versions are classified by the same rules.

A note above a connection's clearance is hidden. It does not appear in `kb_peek`, `search`, the overview, folder counts, reports or history. `fetch` on it returns exactly what a missing path returns. Every returned note carries its `sensitivity`, and `kb_peek` also returns the connection's `clearance`.

## Configuration and access

| Variable | Purpose | Default |
|---|---|---|
| `MEMORIES_CONFIG` | Private JSON vault registry; see `deploy/vaults.example.json` | Optional; takes precedence over legacy paths/token |
| `MEMORIES_VAULT_ID` | Vault for local stdio or maintenance; unknown IDs fail | `personal` |
| `MEMORIES_VAULT` | Absolute local vault path for legacy single-vault mode | Required without registry |
| `MEMORIES_STATE` | Private state directory outside the vault | `~/.local/state/memories` |
| `MEMORIES_CLEARANCE` | Clearance for local stdio and the maintenance command: `public`, `internal` or `confidential`; any other value fails startup | `internal` |
| `MEMORIES_TOKEN` | HTTP bearer credential; runtime requires at least 32 bytes, deployment generates 32 random bytes | Required for HTTP |
| `MEMORIES_PORT` | Loopback HTTP port | `3333` |
| `MEMORIES_PRIVATE_PORT` | Second loopback port for credentials marked private; never forward it publicly | Unset |
| `MEMORIES_CAPABILITY_URL` | Allow a credential-bearing URL for clients without custom headers | `false` |
| `MEMORIES_MAINTENANCE_SECONDS` | HTTP maintenance interval, integer seconds from 10 to 2,147,483 | `900` |

The runtime reads environment variables from its process; it does not load a `.env` file automatically. The systemd deployment uses a private `EnvironmentFile`.

HTTP uses `Authorization: Bearer <token>` at `/mcp`. The listener binds loopback and public access goes through HTTPS. Requests with a browser `Origin` header are rejected. Direct browser JavaScript is not a supported client transport. The HTTP service accepts JSON POST requests with bodies smaller than 3 MiB.

When explicitly enabled, capability mode also accepts `/<token>/mcp`. The entire URL is a credential. Keep it in private client configuration, never in a note, log, screenshot or repository. This service does not implement an OAuth sign-in flow.

Each HTTP credential is bound to exactly one vault. The private registry defines
`id`, absolute `path` and absolute `state` for each vault, with a `token`, a
`credentials` list or both, so that every vault has at least one credential; it
must include `personal`. Tokens must be distinct, URL-safe and at least 32
bytes. Vault and state directories must not overlap, including through symlink
aliases. All nine tools and resources use the authenticated vault; request
parameters cannot change it. Conflicting URL and bearer credentials are
rejected. `kb_peek` reports the active `vault`. History, locks and maintenance state are separate for each vault.

A vault entry may also list `credentials`, each with a `token` and a `clearance` of `public`, `internal` or `confidential`. `secret` is not a clearance and fails startup. The `token` field and `MEMORIES_TOKEN` keep working and mean `internal`. All tokens are distinct across the registry. HTTP clearance comes only from the credential; `MEMORIES_CLEARANCE` is not read by the HTTP service. The store is bound to the clearance before any tool runs, so a connection cannot raise its own access.

A credential may add `"private": true`. The server then accepts it only on a second loopback listener, opened when `MEMORIES_PRIVATE_PORT` is set to a port different from `MEMORIES_PORT`, and only as an `Authorization: Bearer` header. A path containing the token carries no authority there. On the main listener a private token gets the same 401 as an unknown token. Startup fails if any credential is private and `MEMORIES_PRIVATE_PORT` is unset. The public reverse proxy must forward only the main port.

Legacy environment configuration still serves personal with its existing token.
Rotating one registry token invalidates only clients using it. Stdio access uses
the permissions of the local account that starts the process, so it needs no
bearer header. A cloud service must reach the HTTPS endpoint rather than a local
stdio process. See [project client isolation](agents.md#project-isolation),
including independent connectors and filesystem access.

## Writes, recovery and limits

- Paths are vault-relative and end in `.md`. Hidden paths, traversal, symlinks, non-regular files and notes larger than 2 MiB are rejected.
- Read the note first and pass its SHA-256 as `expected_hash` when updating. An empty hash means create only. A conflict means fetch again and reconcile the change. `kb_edit` also checks the version it read internally.
- An edit, overwrite or restore through MCP never lowers a label, and no connection can write `secret`. `kb_write` is refused when the new content's level is above the clearance or below the current note's level, or when a hidden note holds the path. A connection can still remove a note it can see and write a new note with a lower label at the same path, which is the same limit as copying what it reads into a new note. `kb_edit` follows the same rules for its result, and an edit that breaks the frontmatter is refused because the result would read as `secret`. Only the owner lowers a label, in Obsidian.
- A hidden note answers like a missing path on every call except an attempt to create a note there with content the connection may write: a write without a hash is refused, and a write with the empty create-only hash gets the usual conflict, where on a free path either would create the note. A write that carries a hash gets the same conflict a missing path gives. Content above the clearance or with an unreadable label is refused before the path is looked at, so that refusal is the same on every path.
- `kb_history` is empty when the current note is hidden. Otherwise it runs newest to oldest and stops before the first saved version that is above the clearance, cannot be read, or was saved before the path was seen above the clearance. `kb_restore` accepts only versions `kb_history` would list; the restored content then follows the `kb_write` rules.
- A connection loses the history from before a path was raised above its clearance, for good. The server keeps a record beside each path's saved versions of the level it has seen there, whenever it looks at the note (listing, search, fetch, history, a write or removal attempt, the periodic scan, and its own writes), so those versions stay closed after the label is lowered again. Only a label the server can read closes versions. Writing the record never fails or delays a read.
- A note deleted, renamed or moved outside MCP cannot be restored through MCP: nothing shows what it last held, so its history is closed to every connection. It stays closed for as long as the note is missing, and a note created at that path through MCP closes the earlier versions for good. A look that finds the path empty writes nothing down, so a vault that is briefly empty loses no history. Recover such a note from Obsidian's file recovery or a backup.
- Writes use a temporary file and atomic rename. Existing content is saved outside the synced vault before an MCP replacement or restoration.
- Removal requires the exact last-read hash and saves the note before unlinking it. It removes one Markdown file, leaves its directory and history intact, and propagates through Sync. There is no bulk deletion or permanent purge tool. Use `kb_history` followed by `kb_restore(..., expected_hash: "")` to recreate a note that `kb_remove` took away, without overwriting a newly created one.
- Restoration accepts an optional hash for compatibility with existing clients. Pass it on every new restore workflow; omitting it can replace a newer note. The current content is preserved in history first.
- Every MCP writer for a vault on one host must share `MEMORIES_STATE`. Its process-owned lock serializes writes and can recover a dead owner. A live owner is never cleared automatically. An ownerless or unrecognized lock fails after 15 seconds and requires operator inspection.
- A Markdown file the server cannot read, for example one over 2 MiB, does not stop listing, search, `kb_peek`, the overview or maintenance. Connections are served without it. `pnpm maintenance` lists such files as `unreadableFiles`, and the service log says how many each scan left out. Only a file's own condition is skipped: a permission fault or a folder the server cannot read is a fault of the host and still fails the scan.
- External editors and Sync do not acquire that lock. Hash checks detect observed intervening changes, but the final compare and rename are not a transaction shared with those applications. Keep conflict copies and recoverable history.

MCP history covers MCP changes, not every edit by another application. Back up the complete vault and private state independently, retain Obsidian version history, and verify restoration. Sync propagates deletions as well as edits. Runtime state contains previous note content and requires the same privacy as the vault.

## Maintenance

The HTTP process starts its validated listener, then refreshes reports per vault at startup and every 15 minutes by default. A failed scan is reported without stopping healthy vaults; requests that depend on the failing scan still report errors. `pnpm maintenance` or `kb_maintenance` refreshes them on demand. Reports contain changed and deleted paths, exact duplicate groups, broken or ambiguous links, notes without incoming links, and a navigation summary. Each refresh reads the current collection; hashes identify changes between runs.

Reports are kept per clearance: `maintenance.json` for `internal`, `maintenance.public.json` and `maintenance.confidential.json` for the others, each computed as if the vault held only the notes visible at that clearance. A note raised above a clearance shows up there as deleted, and a link to a hidden note is reported as broken, like a link to a name that does not exist. The overview is rendered at read time from the notes visible at that moment, and counts never include a note the connection cannot see, even between two scans. A leftover `overview.md` in the state directory is unused. `pnpm maintenance` also prints `levels` (note counts per level), `unreadableLabels` (paths whose label could not be read) and `unreadableFiles` (files it could not read at all). That output stays on the host and never goes through MCP.

Maintenance does not merge or delete source notes. An unlinked note is not automatically obsolete, and a broken-link report needs context before repair. The connected AI client can use these reports to consolidate related findings and repair links while preserving sources and unique details. No independent model job or scheduled semantic rewriting is configured; the server does not wake ChatGPT.

Maintenance uses the same validated private state directory as history. Stored
reports reject symlinks and non-regular files, and each is limited to 64 MiB.
Missing derived state can be regenerated. Corrupt or unsafe state produces an
error; inspect it before replacing it, preserving private note history
separately.

## Verification

From the repository root:

```sh
pnpm test
pnpm typecheck
pnpm build
pnpm test:compiled
```

Tests use temporary vaults. Before activating or upgrading a deployment, also verify unauthenticated denial, authenticated tool discovery, search/fetch, a temporary-note edit, hash-checked removal, restoration after service restart, and synchronization in both directions. The [deployment guide](../deploy/README.md) covers service configuration and recovery.
