# Security invariants and regression plan for credential clearance

Written on 2026-12-28 against version 0.3.1 (commit `a950994`). It states what
must always hold when a credential decides which notes a client may see, maps
each rule to the code and tests that hold it today, and orders the tests still
to add. The rules come from the
[design](../superpowers/specs/2026-12-03-sensitivity-levels-design.md); this
page makes them checkable.

Files beside this page, all with synthetic documents only:

- `reference.ts`: a small in-memory model of the rules (about 240 lines). It is
  not the server. It exists so each rule has a test that fits on a screen.
- `invariants.test.ts`: 56 example tests against that model, one or more per rule.

To run them: copy both into `apps/memory-server/tests/model/`, then `pnpm test`.

The checks against the real server are in
`apps/memory-server/tests/sensitivity-invariants.test.ts`. Each test title
starts with the id of its rule below.

## What was found

| Finding | State |
|---|---|
| The new checks pass on the current server, including "a connection gets exactly the replies of a vault in which the hidden notes do not exist" over every tool and the overview | No leak found |
| HV-9 failed: on a file system that takes two spellings for one file (macOS and Windows by default: letter case, Unicode form), a version saved through a second spelling stayed open after a raise closed the note's history, once the label was lowered again. Linux hosts were not affected | Fixed with this page: `checkedPath` in `src/vault.ts` accepts only the stored spelling. Any other is answered like a note the connection may not see, and counts as a path in use, so a removal on record for that spelling stops accounting for the absence. Only a call on that spelling sees this; a listing does not link a stored name to a record kept under another spelling. Tests added to `tests/sensitivity-store.test.ts` |
| No audit log exists. The design lists it as a non-goal | Rules AL-1 to AL-6 proposed below; two decisions needed first |
| Two existing upload tests in `tests/server.test.ts` fail in most runs on Node 24.16 on macOS (`write EPIPE`: the client is still sending 3 MiB when the server answers 413). Same rate with and without the fix above | Fixed in the tests: a connection the server closed mid-upload now counts as a refusal, like the 413 |

## Terms

- **Vault**: one folder of notes with its own saved versions and state.
- **Credential**: a token. It selects exactly one vault and one **clearance**
  (`public`, `internal` or `confidential`).
- **Level** of a note: `public < internal < confidential < secret`, read from
  its `sensitivity` label. No label is `internal`. A label that cannot be read
  for certain is `secret`.
- **Visible**: `visible(c, l)` holds when `l` is not `secret` and `l <= c`.
  Otherwise the note is **hidden** from that connection.
- **Saved version**: the earlier content the server keeps when a note is
  replaced or removed. A version is **closed** to a connection when it may not
  be listed or restored by it.
- **The owner's editor**: changes made to the files outside the server.

Trusted: the server process, its host, the registry of credentials. Not
trusted: every MCP client and everything it sends.

## The rules

One rule carries most of the weight. Write `S` for a vault's state, `S|c` for
the same vault with every note hidden from clearance `c` deleted and every
version closed to `c` deleted, and `replies(S, c, q)` for what a connection with
clearance `c` receives for a sequence of calls `q`.

> **NI-1.** For every `S`, `c` and `q` that does not try to create a note at a
> hidden path: `replies(S, c, q) = replies(S|c, c, q)`, apart from clock times
> and version names.

Search results, counts, folders, reports, errors and history are all cases of
it. The rest of the rules are the parts that NI-1 does not say, or that are
worth pinning one by one.

Accepted limits, from the design (pinned by tests so that a change is deliberate):

- **E1** A create at a hidden path is refused, where on a free path it would
  succeed. This is the one way to learn that a hidden path is taken.
- **E2** Timing is not hidden.
- **E3** A link in a visible note shows its target's name.
- **E4** A connection can copy what it may read into a note with a lower label.
- **E5** Anyone with file access on the host reads everything.

## Requirements matrix

State: **held** = code and tests existed before this page; **added** = held,
and a stronger test was added with this page in
`tests/sensitivity-invariants.test.ts`; **not built**.

### Credentials

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| AC-1 | A request with no, an unknown or a malformed credential gets one 401 and runs nothing | `http.ts` | `server`, `vault-scope`, `private-listener` | held |
| AC-2 | The credential alone fixes vault and clearance. Nothing the client sends changes either | `http.ts` builds the server per request; no tool takes a vault or clearance | `vault-scope` (vault argument) | added (clearance argument, `_meta`) |
| AC-3 | Each level is visible to exactly the clearances at or above it; `secret` to none; `secret` is not a clearance | `sensitivity.ts`, `config.ts` | `sensitivity`, `sensitivity-http` | held |
| AC-4 | Every content has a level, and what cannot be read for certain is `secret` | `sensitivity.ts` | `sensitivity` | held |
| AC-5 | A write is accepted exactly when the new and the current label are both visible and the label does not go down | `vault.ts` `writeUnlocked` | `sensitivity-store` (cases) | added: the full table, 120 cases |
| AC-6 | A private credential works only on the private listener, by header | `http.ts` | `private-listener` | held |
| AC-7 | A request carrying two different credentials is refused | `http.ts` | `sensitivity-http` | held |
| AC-8 | Tokens are long, URL-safe and distinct; an invalid registry starts no listener | `config.ts`, `http.ts` | `sensitivity-http`, `startup` | held |

### Vault isolation

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| VI-1 | A reply depends only on the credential's own vault | `http.ts`, one store per vault | `vault-scope` | held |
| VI-2 | No argument names a vault; unknown arguments are ignored | `mcp.ts` | `vault-scope` | held |
| VI-3 | Vault and state folders do not overlap, also through links; otherwise no start | `config.ts` | `vault-scope`, `vault` | held |
| VI-4 | No path leaves the vault (`..`, absolute, links, hidden names) | `vault.ts` | `vault` | held |
| VI-5 | A version name or hash from one vault opens nothing in another | separate state folders | none across vaults | added |
| VI-6 | An unknown vault id fails; there is no fallback | `config.ts` | `vault-scope` | held |
| VI-7 | A broken report in one vault does not stop another | `main.ts` | `startup` | held |

### Search results and metadata

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| NI-1 | As above | `scope.ts`, `vault.ts` | `sensitivity-mcp` and `sensitivity-maintenance` look for marker strings and counts | added: both vaults compared reply by reply |
| SR-1 | Only visible notes are search candidates | `vault.ts` `search` | `sensitivity-store` | held |
| SR-2 | A hidden note never takes a place in a limited result, nor changes order or score | same | none with small limits | added (inside NI-1, limits 1, 2, 50) |
| SR-3 | A connection that sees nothing gets empty results, not errors | `mcp.ts` | `sensitivity-mcp` | held |
| SR-4 | No figure is computed over hidden notes. Matters the day search gets an index or a cache | no cache today | NI-1, PC-1 | held; keep when an index is added |
| ML-1 | Every call that creates no note answers a hidden path exactly like a missing one | `vault.ts`, `mcp.ts` | `sensitivity-mcp`, `sensitivity-store` | held |
| ML-2 | Counts, folders, recent notes and reports cover visible notes only | `mcp.ts`, `state.ts` | `sensitivity-mcp`, `sensitivity-maintenance` | held |
| ML-3 | A link to a hidden note is reported like a link to nothing; a raised note like a deleted one | `state.ts` | `sensitivity-maintenance` | held |
| ML-4 | Errors carry no file paths, traces or note text; content is refused before the path is looked at | `mcp.ts`, `vault.ts` | `mcp`, `sensitivity-store` | held |
| ML-5 | A file the server cannot read is invisible to connections and named only to the operator | `vault.ts`, `main.ts` | `sensitivity-mcp`, `sensitivity-maintenance`, `startup` | held |
| ML-6 | Every tool and resource is in the leak sweep | tests only | the tool list is pinned in `server`, apart from the sweep | added: the sweep fails when the server offers something it did not call |

### Saved versions

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| HV-1 | History runs newest first and stops at the first version above clearance, without skipping it | `vault.ts` `visibleVersions` | `sensitivity-store` | held |
| HV-3 | A raise the server has seen closes earlier versions for good, also after the label is lowered | record beside the versions | `sealed-history` | held |
| HV-4 | A hidden note has no history | `visibleVersions` | `sensitivity-store` | held |
| HV-5 | A note that left the vault outside the server has no history; one removed through the server stays restorable | `visibleVersions`, `remove` | `sealed-history` | held |
| HV-6 | Restore takes only a version that history lists, and the result obeys AC-5 | `restore` | `sensitivity-store` | held |
| HV-7 | A record or version that cannot be read closes the history | `visibleVersions` | `sealed-history`, `sensitivity-store` | held |
| HV-8 | The record is written before the change it accounts for | `writeUnlocked`, `remove` | `create-cleanup`, `sealed-history` | held |
| HV-9 | One file has one history, whatever spelling a caller uses | `vault.ts` `checkedPath` | `sensitivity-store` (added with the fix) | fixed, see above |

### Permission changes

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| PC-1 | A raise takes effect on the next call of every tool | every call reads the files; no cache | `sensitivity-mcp`, `sensitivity-maintenance` (peek, overview, report) | added: CO-1 covers fetch, search, history |
| PC-2 | Lowering a label shows the current note, never earlier versions | as HV-3 | `sealed-history` | held |
| PC-3 | No sequence of calls shows a hidden note or changes one, and no call lowers a label in place (removing a note and restoring an older, lower version is E4) | AC-5; no tool changes a clearance | cases in `sensitivity-mcp` | added: a seeded random walk, 250 calls per clearance |
| PC-4 | After a restart a token has the clearance the registry gives it now; a removed token is refused; nothing saved is keyed by token | registry read at start; reports keyed by clearance | none that changes a token over a restart | added |
| PC-5 | Each HTTP request is authenticated by itself; no session carries access | `http.ts`, no session ids | 401 tests | held by construction |
| PC-6 | A hash held from before a raise opens nothing | `writeUnlocked` | `sensitivity-store` | held |

### Failing closed

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| FC-1 | A bad registry, clearance, vault id or token starts nothing | `config.ts`, `main.ts` | `startup`, `sensitivity-http` | held |
| FC-2 | A fault of the host fails listing and search loudly; it never serves a smaller vault | `vault.ts` `walk` | `sensitivity-store` | held |
| FC-3 | With no clearance stated the connection is `internal`, the level of an unlabelled note, never more | `sensitivity.ts`, `mcp.ts` | `sensitivity-mcp`, `startup` | held |
| FC-4 | The listener binds loopback only and refuses browser origins, other content types and oversized bodies before any tool runs | `http.ts` | `server` | held; the two upload tests no longer flake |
| FC-5 | A change that fails leaves the note as it was | `vault.ts` | `vault` | held |
| FC-6 | A write that cannot get the lock is refused | `vault.ts` | `vault` | held |

### Concurrent calls

| ID | Rule | Held in | Tests today | State |
|---|---|---|---|---|
| CO-1 | The label that allows a reply is the label of the bytes in that reply | one read per note in `vault.ts` | `sealed-history` (for writes) | added: a label flipping while 150 rounds of calls run |
| CO-2 | Of many conditional writes holding one hash exactly one wins, across calls, stores and processes | lock in `vault.ts` | `vault` | held |
| CO-3 | A raise seen by any call while another saves a version still closes history | `vault.ts` | `sealed-history` | held |
| CO-4 | A call that arrives during a scan is not answered from before a raise | `state.ts` | `sensitivity-maintenance` | held |
| CO-5 | A read does not wait on the write lock | `vault.ts` | `sealed-history` | held |

### Audit log (not built)

| ID | Proposed rule |
|---|---|
| AL-1 | Every call leaves exactly one record: time, vault, the credential's name, clearance, tool, how it ended. Refused and unauthenticated calls too |
| AL-2 | A record never holds a token, a request path (a capability URL carries the token in its path), note text or a snippet. A note path appears only as its SHA-256, the key history already uses |
| AL-3 | The log tells a hidden path from a missing one, so the operator can see probing. The replies stay identical |
| AL-4 | Decide, record, apply: a change that cannot be recorded does not happen. A read or refusal still answers, and the miss is counted for the operator |
| AL-5 | Sequence numbers have no gaps or repeats under concurrent calls |
| AL-6 | The log lives in the vault's private state folder: outside every vault, behind no tool or resource, inside the overlap check of VI-3 |

AL-1 needs a name per credential in the registry; today a credential is only
a token, a clearance and the private flag.

## Regression plan, in order

**Done with this page**, in `tests/sensitivity-invariants.test.ts` unless said otherwise:

1. NI-1 with the ML-6 guard: build the fixture vault and a twin holding only the
   visible notes, run every tool and the overview against both, compare the
   replies. Catches any new field, count or ordering that depends on a hidden
   note, without listing marker strings by hand.
2. AC-2: `clearance`, `vault`, `sensitivity` and `_meta` sent by a client change nothing.
3. CO-1: the owner's editor flips a label while 150 rounds of calls run; no
   reply ever carries the higher content.
4. HV-9: the fix and its test in `tests/sensitivity-store.test.ts`.
5. AC-5 as a full table: 3 clearances x 5 current states x 4 new levels x with
   and without a hash, 120 cases, the expected answer computed from the rule.
6. PC-3: a seeded random walk of 250 calls per clearance. After each call: no
   hidden marker in the reply, no hidden file changed, no label lower than before.
7. PC-4: the server started three times over one vault, the same token at
   `confidential`, then `public`, then absent.
8. VI-5: a version name from another vault is refused.
9. FC-4: the two upload tests in `tests/server.test.ts` made stable.

**Open, with the audit log, tests first.** AL-1 to AL-6; five example tests are
in `invariants.test.ts`.

**Open, later.**

10. Keep the model in the repository and run random call sequences against the
    model and the server side by side.
11. Before a release, seed faults into the real guards and confirm a test fails
    for each. Eight were tried with this page (see the end); the list for the
    model below is a starting point for more.

## Example tests

All examples use the model in `reference.ts`. The synthetic vault:

| Path | Level |
|---|---|
| `Handbook/Welcome.md` | public |
| `Handbook/Roadmap.md` | internal |
| `Notes/Unlabelled.md` | none, so internal |
| `Finance/Budget.md` | confidential |
| `Finance/Keys.md` | secret |
| `Notes/Typo.md` | `confidental`, so secret |
| `Notes/Broken.md` | unclosed block, so secret |

NI-1, with the guard that the sweep covers every tool:

```ts
it.each(CLEARANCES)('NI-1 %s gets, from every tool, exactly the replies of a vault in which the hidden notes do not exist', async clearance => {
  const swept = new Set<Tool>();
  const full = await sweep(setup().server, clearance, swept);
  const twin = await sweep(setup(Object.fromEntries(VISIBLE[clearance].map(path => [path, DOCUMENTS[path]!]))).server, clearance);
  expect(full).toEqual(twin);
  // A tool added to the server and not to the sweep fails here, before it can leak unnoticed.
  expect([...swept].sort()).toEqual([...TOOLS].sort());
  for (const path of hiddenFrom(clearance)) expect(JSON.stringify(full)).not.toContain(marker(path));
});
```

HV-3, a raise and a later lowering made in the owner's editor:

```ts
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
```

The other rules, by test name in `invariants.test.ts`: AC-1, AC-3, AC-4 (16
contents), AC-5 (120 cases), AC-8 (10 registries), VI-1, VI-2, VI-5, ML-2
(folder counts), SR-2, ML-1, E1, HV-1, HV-3 (a label that cannot be read), HV-4, HV-5 (two), HV-6, PC-1,
PC-3, PC-4, CO-1, CO-2, AL-1 to AL-5.

The model reads less metadata than the server does: only lines of
`word: plain text`, each key once. A block holding anything else (a quoted
key, a nested value) is `secret` to it, where the server's YAML reader may
find a label.

## Do the example tests catch anything?

Each fault below was put into `reference.ts` alone and the 56 tests run. All 39
made at least one test fail.

| Seeded fault | Tests that fail |
|---|---|
| Visibility one level too open | AC-3, NI-1, SR-2, ML-1, HV-1, HV-3, HV-4, HV-6, PC-1, PC-3, PC-4, CO-1 |
| A misspelt label read as internal | AC-4, NI-1, ML-1, PC-1, PC-3 |
| An unclosed block read as internal | AC-4, NI-1, ML-1, HV-3, PC-1, PC-3 |
| The first of two labels taken | AC-4 |
| A block behind an invisible character ignored | AC-4 |
| A block that is not plain metadata read anyway | AC-4 |
| A repeated key read anyway | AC-4 |
| A value that begins like a list read anyway | AC-4 |
| Listing not filtered by clearance | NI-1, ML-2, SR-2, HV-3, PC-1, PC-3, PC-4, CO-1 |
| Search limit applied before the filter | NI-1, SR-2 |
| A hidden note answered differently from a missing one | VI-2, NI-1, ML-1, AL-3, AL-4 |
| The note count includes hidden notes | NI-1, ML-2, HV-3, PC-1, PC-4 |
| Folders counted on a plain object | ML-2 |
| A label can be lowered | AC-5, HV-6, PC-3 |
| A hidden note can be overwritten | ML-1 |
| Content above clearance can be written | AC-5, ML-1, AL-1, AL-4 |
| A stale hash accepted | VI-5, NI-1, ML-1, PC-1, CO-2, AL-1, AL-4 |
| Closures ignored when listing versions | HV-3, HV-5 |
| A version above clearance skipped instead of ending the list | HV-1 |
| History offered for a note that left outside the server | HV-5 |
| History offered while the note is hidden | HV-3, HV-4 |
| A raise that was seen is not written down | HV-3 |
| A label that cannot be read closes saved versions | HV-3 |
| A create over an unexplained absence reopens history | HV-5 |
| Restore reads any saved version | HV-1, HV-3, HV-4, HV-5, HV-6 |
| The vault taken from an argument | VI-2 |
| The clearance taken from an argument | VI-2 |
| A token matched by its beginning | AC-1 |
| A registry may hold a `secret` clearance | AC-8 |
| A registry may hold a token with a space or a slash | AC-8 |
| A registry may hold a token that a URL would encode | AC-8 |
| Fetch checks one read and returns another | CO-1 |
| Changes not serialized, with a wait between check and apply | CO-2 |
| The token of a refused caller written to the log | AL-1, AL-2 |
| The plain path written to the log | AL-2, AL-3 |
| A change applied though it could not be recorded | AL-4 |
| A refusal that cannot be recorded answers as unavailable | AL-4 |
| Refused reads not logged | AL-3, AL-4 |
| A failing log breaks a read | AL-4 |

## Decisions for the owner

1. **Build the audit log?** It is a stated non-goal today. Without it nobody
   can tell afterwards which credential read or changed what.
2. **If yes, what happens when the log cannot be written?** Proposed in AL-4:
   changes are refused, reads still answer and the miss is counted. The
   stricter choice refuses reads too, and then a full disk stops the server.
3. **If yes, paths in the log:** as SHA-256 (proposed, safe to ship elsewhere)
   or in plain text (easier to read, but note titles leave the vault).

## How this was checked

All runs were on a clean copy of the repository with these files, on macOS
(APFS, not case-sensitive) and Node 24.16.

- Before any change: 359 tests; the two upload tests failed in most runs, the rest passed.
- Now: 374 tests, all passing in three runs in a row; `tsc --noEmit` clean.
- The HV-9 test fails without the fix in `checkedPath` and passes with it. It
  was not run on Linux, where the file system keeps the two spellings apart
  and the rule holds without the fix.
- Eight faults were seeded into the real source, one at a time: listing not
  filtered, a label lowered, a hidden note overwritten, content above clearance
  written, a hidden note answered differently from a missing one, reports over
  all notes, the search limit applied before the filter, any spelling accepted.
  Six made a test in `sensitivity-invariants.test.ts` fail; the other two were
  caught by `sensitivity-mcp` and `sensitivity-store`.
- `invariants.test.ts`: 56 pass, stable over repeated runs, typechecked.
