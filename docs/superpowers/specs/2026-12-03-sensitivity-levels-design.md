# Sensitivity levels and credential clearance

Status: approved by the owner on 2026-12-03. Built from
`docs/superpowers/plans/2026-12-03-sensitivity-levels.md`.

Amended on 2026-12-04 by two owner decisions made after the final review:
saved versions stay closed once a label has been raised (see "Saved versions
after a label is raised"), and a file the server cannot read no longer fails
listing for connections.

## Intent

The owner keeps one knowledge base for everything, including notes that must
not reach a hosted AI provider and notes no AI should read at all. Today every
credential reads its whole vault and `sensitivity` is only a description. This
change makes the label decide which AI connections can see a note, enforced by
the server on every tool, so the owner can keep sensitive notes in the same
vault without sorting them into separate ones.

## The four levels

Ordered from least to most protected. A note's level is its `sensitivity`
frontmatter value.

| Level | Who may read it through MCP | Handling rule for the agent |
|---|---|---|
| `public` | Every connection | May be quoted anywhere. Typically saved web pages and reference material |
| `internal` | Hosted and local models | Use it to help the owner; never publish or send it elsewhere |
| `confidential` | Local models only | Must not leave the owner's machines |
| `secret` | No AI connection, ever | Not applicable; only the owner sees it, in Obsidian |

The server cannot see which model is behind a client. "Local" and "hosted" are
therefore properties of the credential: each credential carries a clearance,
the highest level it may read, and the owner gives the `confidential`
credential only to clients whose model runs on the owner's machines. A local
harness that calls a hosted model counts as hosted.

## Goals

- A note above a connection's clearance is invisible on every MCP surface:
  content, title, path, snippets, counts, listings, reports and history.
- Existing clients keep working unchanged while every note is `internal`,
  `public` or unlabeled.
- No connection can raise its own access or lower a note's label through MCP.
- Agents are told each note's level and the handling rule that goes with it.

## Non-goals

- Protecting vault files, history or the registry from someone with file
  access on the server host. Agents get no vault files; that stays an
  operational rule, not server code.
- Encryption in the server.
- Read-only credentials, path scopes, per-agent identities, audit logs.
- Hiding timing differences between a hidden note and a missing one.

## Anti-goals

- A label that hides a note from one tool but leaks it through another.
- A server that guesses a level when it cannot read the label and guesses open.
- Silently changing what current clients see for correctly labeled notes.

## Constraints

- Tool names and parameters stay as they are; responses may gain fields.
- Markdown stays the source of truth; writes keep the supplied bytes exactly.
- Source, tests, docs and examples stay generic (see `AGENTS.md`).
- The label lives in the note because the owner sets it per note in Obsidian.
  The grant (clearance) lives in the private registry, outside editable notes.

## Approaches

1. **Clearance on the credential.** Each credential in the registry gets a
   clearance; the store filters by it. Smallest build. "Local only" then rests
   entirely on which client the owner pastes a credential into, and a
   `confidential` client still talks through the public HTTPS route.
2. **Clearance on the credential plus a local-only listener (chosen).** As 1,
   and a credential can be marked `private`: it is accepted only on a second
   loopback port that the public route does not forward. A hosted connector
   cannot use such a credential even if it leaks, and confidential content
   does not cross the public route. Costs a second listener and, for a local
   model on another machine, a private path to that port.
3. **One vault per level.** Uses the existing vault-per-credential boundary
   with no new code. Rejected: no per-note label, links break across vaults,
   and the owner would manage several Obsidian vaults.
4. **Server detects the model.** Rejected: impossible; the server sees a
   credential and a socket, never a model.

Chosen: 2, with `private` optional per credential, so 1 is what you get when
the flag is unused. This was the designer's pick; the owner approved it with
the rest of this document.

## Design

### Reading a note's level

- No frontmatter, empty frontmatter, or no `sensitivity` key: `internal`.
- `sensitivity` is one of the four words (trimmed, case-insensitive): that level.
- Anything the server cannot read with certainty counts as `secret`: an
  opening `---` without a closing one, YAML that fails to parse or is not a
  plain mapping (a bare `null` or `~` is a value, not an empty block; a
  collection tagged `!!omap` or `!!set` is not a plain mapping), a merge key
  (`<<`) or a key that is itself a list or mapping, a value that is not one
  of the four words (typo, empty, list, number), or more than one key
  spelling `sensitivity` in different case.
- Lines end at a line feed, a carriage return or both, as they do in
  Obsidian, so a label Obsidian shows is the label the server reads.
- The same function classifies current files and saved history versions.
- `Note` gains a `sensitivity` field, so `fetch`, `search` and `kb_peek`
  results show it.

### Clearance

- Registry entries gain `credentials: [{ token, clearance, private? }]` with
  `clearance` one of `public`, `internal`, `confidential`. `secret` is not a
  clearance and fails startup. The existing `token` field and `MEMORIES_TOKEN`
  keep working and mean `internal`. All tokens stay distinct across the
  registry and keep the current length and character rules.
- Stdio and the maintenance command read `MEMORIES_CLEARANCE` (default
  `internal`). An invalid value fails startup; there is no fallback.
- `MEMORIES_PRIVATE_PORT` opens the second loopback listener. Credentials
  marked `private` authenticate only there, by bearer header only; on the main
  listener they look like unknown tokens. A `private` credential without a
  private listener fails startup.
- Enforcement sits in the store layer: MCP handlers and maintenance receive a
  store already bound to the connection's clearance and have no unscoped path.

### What a connection sees

"Hidden" means the note's level is above the connection's clearance.

| Surface | Rule |
|---|---|
| `kb_peek`, `search`, overview | Built only from visible notes, including counts and folders. A file the server cannot read is left out. `kb_peek` also returns the connection's `clearance` |
| `fetch` | A hidden note returns exactly what a missing path returns |
| `kb_write` | Refused when the new content's level is above clearance, when it is below the current note's level, or when a hidden note holds the path |
| `kb_edit` | Hidden reads as missing; the edited result follows the `kb_write` rules |
| `kb_remove` | Hidden reads as missing; a visible note can be removed as today |
| `kb_history` | Empty when the current note is hidden, and when the note is gone without an MCP removal. Otherwise newest to oldest, stopping before the first saved version that is above clearance or was saved before the path was seen above clearance |
| `kb_restore` | Only versions `kb_history` would list; the restored content then follows the `kb_write` rules |
| `kb_maintenance` | A report computed for this clearance (below) |

Consequences worth stating:

- A label never goes down through MCP. It can be created at or below
  clearance and raised up to clearance. Lowering, and anything involving
  `secret`, happens only in Obsidian.
- An edit that would break the frontmatter is refused, because the result
  would classify as `secret`.
- Once a path has been above a connection's clearance, that connection loses
  the history from before that point, for good.
- A note deleted, renamed or moved outside MCP cannot be restored through
  MCP. `kb_restore` recreates only a note that `kb_remove` took away.
- Refusals on visible notes may say why (label lowered, level above
  clearance). Responses about hidden notes carry nothing about them.
- The answer to a write describes what that write saved. If something else
  replaces the note right afterwards, the answer does not describe the
  newcomer, which may be above the connection's clearance.

### Saved versions after a label is raised

The owner changes labels in Obsidian, where the server is not watching. The
server therefore keeps a small record beside each path's saved versions and
updates it whenever it looks at the note: in every listing and search, in a
fetch, history or restore call for that path, in a write or removal attempt
on it, in the periodic scan, and in its own writes.

- The record holds the level the path was seen at after the versions were
  saved. A connection is offered no version saved before the path was seen
  above its clearance. Lowering the label later does not reopen them.
- Only a label the server can read closes versions. A label it cannot read
  hides the note while it lasts, but it may be a half-typed edit, so it
  closes nothing for good.
- The record also says whether an MCP removal took the note away. A note
  that is gone without one may have been raised first, and nothing shows
  what it last held, so its history is closed to every connection for as
  long as it is missing. A note created through MCP at such a path closes
  the earlier versions for good. The create writes that closure as a mark of
  its own before it creates the note. While the mark stands, also after a
  crash, it closes the earlier versions to every connection. A create that
  fails takes back its mark and nothing else, so a level that a look
  recorded meanwhile stays. Once the note is in place the create has not
  failed, whatever fails afterwards.
- A removal is recorded before the note is deleted and taken back if the
  delete fails, so a removal that cannot be recorded removes nothing. The
  record of a removal holds the hash of the note it takes away, and until the
  note is deleted it says that the removal is under way. A look that reads
  that note in that time has not seen it come back, so the removal stands and
  the note stays restorable. Anything else found there has taken the note's
  place.
- No removal is under way while the record is being written, because both hold
  the write lock. A removal on record with the path in use at that moment was
  therefore cut short before it deleted the note, or was followed by something
  new, and no longer accounts for an absence. A removal that was cut short
  after it deleted the note leaves the path empty and stands.
- A scan that a fault of the host stops still records what it saw before the
  fault. A history or restore call looks at the note once and answers from
  that look.
- A look reads which removal the record holds before it reads the note, in one
  read of the record, so that the stamp, the hash and the state belong to the
  same removal. A note then found in place has come back from that removal,
  even if it is deleted again before the record is written; a removal that
  follows the look still accounts for the absence. A scan does this for each
  note, right before it reads that note.
- If the record changes while the note is being read, the note is read again,
  and what the earlier read saw is recorded too. A removal the record shows by
  then came during that read. If the read found the note that removal took
  away, the read came first and the removal stands; anything else it found may
  have replaced the note, and counts as having come back from that removal.
  After three such reads the look takes the write lock, under which no removal
  is under way, and reads the note once more. If the lock is busy, its last
  read counts as having come back from any removal on record. So does a read
  made while a fault of the host keeps the look from telling whether the
  record changed, whatever it found.
- Anything in a note's place that the server cannot read as a note (a file too
  large or not UTF-8, a folder, a symbolic link) still shows that the path is
  in use, so an earlier removal no longer accounts for a later absence. That
  holds for a write that finds such a thing in the way of its file, too. Its
  label is unknown and closes nothing. A fault of the host says nothing about
  the path and records nothing.
- A look that finds a path empty writes nothing down. A vault that is not
  mounted yet, a sync in progress and a folder renamed and renamed back all
  look the same, and a closure cannot be undone by the server.
- Writing the record never fails or delays a read. A look that cannot write
  it, or a scan that cannot list the saved versions, holds what it saw in
  memory (the level, the newest version stamp at that moment, and that a
  removed note was back in place), answers history as if it were written,
  and the next look, scan or write saves it. A history answer reads what is
  held before it reads the record, so a save in between loses nothing.
- A record the server cannot read closes that path's history. Versions saved
  before records existed have none: they stay as open as their own labels
  allow while the note exists, and are closed while it is missing. A version
  an earlier build saved after a record was written is counted at the next
  look at that note. A version is saved of a note in place, so a removal on a
  record older than a saved version no longer accounts for an absence. A
  history or restore call for a missing note checks that itself, since
  nothing is there for it to look at.
- Version stamps only go up for a path, so "saved before" does not depend on
  the clock.
- The operator's view is not restricted. The files stay in private history.

### Maintenance and overview

- One report and one overview per clearance, each computed as if the vault
  held only the notes visible at that clearance, with its own previous hashes.
  A note raised above a clearance shows up there as deleted.
- Reports know nothing about hidden notes. A link to a hidden note therefore
  appears as broken at that clearance, exactly like a link to a name that
  does not exist; otherwise a client could test guessed names against the
  report. Instructions tell agents to leave such links alone.
- One vault scan per refresh serves all clearances. A call is never answered
  from a scan that began to read the vault before the call, so a note raised
  before the call is not in its report. Calls that arrive during a scan wait
  for it and share the next one.
- The maintenance command, run by the operator on the host, also prints note
  counts per level, the paths whose label could not be read and the paths of
  files it could not read at all. Those lists never go through MCP. The
  service log says how many files a scan left out, without naming them.

### Cut-over and build order

- Before the new build goes live, the operator runs that report against the
  real vault and the owner fixes every listed note in Obsidian. After
  cut-over those notes are hidden from every connection, so they cannot be
  fixed through MCP. No relabel tool is built.
- The local-only listener is separable and is built last, so it can be
  dropped or deferred without touching the rest.

### What agents are told

Server instructions, the client skill and `docs/agents.md` carry the same
rules: the connection's clearance; the handling rule per level; give a new
note the level of its most sensitive source; never lower a label; a link that
looks broken may point to a note you cannot see, so leave it; a hosted model
that sees a clearance above `internal` stops and reports a misconfiguration.
`docs/agents.md` also gets a generic snippet for a project's agent
instructions and example harness deny rules for the vault and state folders
on any machine that holds a copy.

### Tests

Follow `tests/vault-scope.test.ts`: a temporary vault with one note per level
plus unlabeled, unknown-value and broken-frontmatter notes, each holding a
unique marker string, and one credential per clearance. For every clearance,
call all nine tools and the overview resource and assert no hidden marker,
path or title appears anywhere in the raw responses. Cover the write, history
and restore rules, registry validation, legacy token behavior, stdio
clearance, and the private listener.

## Known limits

- The server cannot stop a connection from copying what it may read into a
  new note with a lower label. Instructions cover this; it is the reason a
  `confidential` credential goes only to trusted local clients.
- A client that guesses a hidden note's exact path can learn the path is
  taken only by trying to create a note there: a write without a hash, or
  with the empty create-only hash, is refused, where on a free path it would
  create the note. Every other call, including a write that carries a hash,
  answers exactly as it does for a path that does not exist.
- A link in a visible note already shows its target's name, hidden or not.
- A cleanup agent may still rewrite a link to a hidden note because the
  report calls it broken. Instructions discourage it and history keeps the
  earlier version.
- A saved version whose label cannot be read counts as `secret`, so that
  version and everything older is closed to every connection. The files stay
  in private history, where only the operator can recover them by hand.
- The server knows only what it sees when it looks. A label raised and
  lowered again with no look at the note in between leaves no record.
  Neither does a raised note that leaves the vault before any look and is
  then replaced, outside MCP, by a new note at the same path. Versions saved
  before such a raise stay open. Removing that note's history directory on
  the host closes them for certain.
- What a look could not write down (the write lock was held for more than a
  quarter of a second, or the state directory could not be written) is held
  in the memory of that process only. It is lost if the process stops before
  it is saved, and another process sharing the state does not see it until
  then. Writes fail visibly in the same conditions.
- A label set too high by mistake, once the server has seen it, closes the
  earlier versions for good. So does a note created through MCP at a path
  whose note was only missing for a while. The operator reopens them by
  deleting the record file in that note's history directory.
- Only a file's own condition is skipped (too large, not UTF-8, a name the
  server does not accept). A permission fault or a folder the server cannot
  read is a fault of the host and still fails the scan for everyone.
- A call for one path answers "not found" for everything a connection may
  not be shown, and that includes a note the host fails to read. Listing and
  search fail visibly on the same fault, which is how the operator learns of
  it. Telling the two apart per path would let a client test for hidden notes.
- A look records the label against the newest version at the moment it
  writes the record, not the moment it read the note. If the owner lowers
  the label and a connection edits the note in between, the version saved by
  that edit is closed too. The operator reopens it as above.
- A look tells the note a removal took away from what replaced it by its
  content. The same content put back outside MCP counts as the removed note in
  two narrow cases: while a removal whose last record write failed is still on
  record as under way, and when the removal came during the look's own read.
  If that content is deleted again outside MCP before a later look finds it,
  the removal still accounts for the absence and the note stays restorable.
  Nothing is offered that the removal did not already leave restorable.
- A note that was already missing when this version was installed has no
  record, so its history is closed, including a note removed through MCP
  before the upgrade.
- `confidential` and `secret` notes are still plain files on the server host
  and in history. For `secret` notes the owner can additionally keep them off
  the server: an encryption plugin that stores a note as a non-Markdown file
  (the server only serves `.md`), or a folder the server's sync excludes. Both
  cost search and backlinks on that device and are the owner's choice.
- Notes with broken frontmatter, readable today, become hidden until fixed.

## Left to the builder

- Shape of the clearance-bound store, error codes and wording, state file
  names and reuse of the existing report for the `internal` view.
- Exact instruction wording, deny-rule syntax checked against current harness
  documentation, and the version number.
- Updating every place that calls `sensitivity` descriptive: `README.md`,
  `docs/filesystem-memories.md`, `docs/note-model.md`,
  `docs/brain/architecture.md`, `docs/agents.md`, `deploy/README.md`,
  `deploy/vaults.example.json`, `skills/using-memories/SKILL.md`.

## Designer's calls for the owner to check

- The top level is named `secret`.
- Unlabeled notes count as `internal`; unreadable labels count as `secret`.
- Labels never go down through MCP, and no credential can hold `secret`.
- Existing credentials default to `internal`.
- The local-only listener is included, optional per credential, built last.
- A link to a hidden note is reported as broken to connections that cannot
  see its target, and agents are told to leave such links.
- Notes with unreadable labels are fixed by the owner in Obsidian before
  cut-over; older saved versions with unreadable labels stay closed.

## Outside this repository

With the owner's consent, through hash-checked edits: the vault's protocol
note defines the four values, and every template carries `sensitivity`.
Credential values, ports and client mappings stay in private configuration.
