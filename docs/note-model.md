# Readable notes and a small template vocabulary

The KB should explain a person's context to both that person and an agent.
Headings, concise prose, explicit uncertainty and useful links matter more than
a large metadata schema. A note should be understandable without knowing how
Memories works.

This is an optional editorial convention, not a server schema or access policy.
It has been reconciled with the authorized KB's protocol and template workflow.
The server continues to accept ordinary Markdown and existing frontmatter;
archived exports retain their original metadata.

## Kinds and templates

Use one active template for each kind, with an explicit one-to-one mapping.
Human-readable template filenames can differ from kind values. A kind describes the
shape and purpose of a note; tags describe its topics. Do not add a kind for each
project, hobby, source format or temporary workflow.

| Kind and template | Use when | Main content |
|---|---|---|
| `note` | Capturing a lasting fact, reference, observation or useful context | What is known, why it matters, sources and related notes |
| `project-description` | Explaining an ongoing or completed project | Purpose, current state, constraints, next steps and related decisions |
| `decision` | Recording a consequential choice with useful rationale | Decision, context, alternatives, consequences and review conditions |

Keep `decision` available without forcing ordinary observations into it. Create
a decision note when the rationale is worth remembering. Record a project's
current state in its description and link to decisions for historical reasoning.

The template supplies `kind`; there is no separate `template` property to keep in
sync. A title heading is enough unless a frontmatter title helps an existing
workflow. Add tags, aliases, dates or status only when they serve retrieval or a
real workflow. Preserve existing IDs, dates and unknown properties during cleanup.

### Note template

```markdown
---
kind: note
sensitivity: internal
---
# Descriptive title

The useful fact or context, with uncertainty stated plainly.

## Sources and related notes

Links and dates that help verify or understand this note.
```

### Project description template

```markdown
---
kind: project-description
sensitivity: internal
---
# Project title

What this project is for and why it matters.

## Current state

What works, what is in progress, and when this was last verified.

## Constraints and next steps

The important limits and the next useful action.

## Related notes

Links to decisions, references and supporting context.
```

### Decision template

```markdown
---
kind: decision
sensitivity: internal
---
# Decision title

## Decision

What was decided, by whom if relevant, and when.

## Context and alternatives

The problem, constraints and meaningful alternatives considered.

## Consequences and review

Benefits, costs, open questions, and what would justify revisiting the choice.

## Sources and related notes

Links to supporting evidence and affected projects.
```

Remove empty sections when they add no value. Put current facts before historical
detail and retain meaningful history in a clearly labeled section or linked note.
Do not turn every note into a report with a fixed number of headings.

## Compatible cleanup

1. Read the current protocol, templates and representative notes in the authorized
   vault. Inventory kinds and template links before choosing a final mapping.
2. Reconcile these three kinds with established workflows. Update the
   protocol and active templates together, including any Obsidian template settings.
3. Retire unused templates from active selection while keeping recoverable copies
   outside the synced vault. Retiring a template does not justify deleting notes
   created from it.
4. Map a legacy specialized kind to `note` only after checking that it is ordinary
   reference/context. Preserve specialized content, links, tags and provenance.
   Ambiguous notes keep their original kind until reviewed.
5. Apply focused, hash-checked edits with history. Avoid path changes unless needed;
   links and external references can depend on paths. Verify affected links and
   representative rendered notes afterward.

No runtime whitelist is introduced. Older kinds and notes without frontmatter
remain readable, searchable and editable. An optional lint report could later
flag unknown kinds or template mismatches without blocking a write.

## Sensitivity and agent authorization

The label in the note restricts; the clearance in the private registry grants.
A note's `sensitivity` is `public`, `internal`, `confidential` or `secret`, and
each credential carries a clearance of `public`, `internal` or `confidential`.
A note above a connection's clearance is hidden from every tool, resource,
report and history listing, and a hidden note answers like a missing path. A
label that is missing means `internal`; one the server cannot read with
certainty means `secret`. That includes a note whose first visible line is
`---` but whose very first line is not exactly `---` (spaces or tabs after it
allowed), such as a lone `---` rule after a blank line or a `---` beside a
zero-width character; YAML that parses only with a warning (for example a
custom tag such as `!custom`); and a `sensitivity` key repeated in another
spelling. The
levels and rules are in the [operating guide](filesystem-memories.md#sensitivity-levels).

The label can be created at or below the clearance and raised up to it through
MCP. An edit, overwrite or restore through MCP never lowers it, and no
connection can write `secret`; lowering happens only in Obsidian. The grant
lives outside editable notes, so an agent cannot change its own access by
editing `sensitivity`. The server does not authenticate an agent's claimed
name; the credential is the identity.

Known limits:

- The server cannot stop a connection from copying what it may read into a new
  note with a lower label. Instructions cover this, and it is the reason a
  `confidential` credential goes only to clients whose model runs on the owner's
  machines. Marking the credential `private` makes the server refuse it on the
  public route.
- A connection can remove a note it can see and write a new note with a lower
  label at the same path. That is the copy limit above in another form.
- A client that guesses a hidden note's exact path can learn the path is taken
  only by trying to create a note there with content it may write: a write
  without a hash is refused, and a write with the empty create-only hash gets
  the usual conflict, where on a free path either would create the note. Every
  other call answers exactly as it does for a path that does not exist. That
  includes a write that carries a hash, and a write whose content is above the
  clearance or unreadable, which is refused before the path is looked at.
- A link in a visible note already shows its target's name, hidden or not.
- A cleanup agent may still rewrite a link to a hidden note because the report
  calls it broken. Instructions discourage it and history keeps the earlier
  version.
- A saved version whose label cannot be read counts as `secret`, so that
  version and everything older is closed to every connection. The files stay in
  private history, where only the operator can recover them by hand.
- Versions saved before a label was raised stay closed to connections below
  the new label, also after the label is lowered again, and a note deleted,
  renamed or moved outside MCP cannot be restored through MCP. The server
  learns of a raise only when it looks at the note, so a label raised and
  lowered again between two looks leaves the earlier versions open. The
  [deployment guide](../deploy/README.md#sensitivity-levels) shows how to close
  them for certain.
- A misspelled key name (for example `sensitvity`) is not a label, so the note
  counts as unlabelled (`internal`). Use the templates so the key is never
  typed by hand.
- `confidential` and `secret` notes are still plain files on the server host
  and in history. For `secret` notes the owner can additionally keep them off
  the server: an encryption plugin that stores a note as a non-Markdown file
  (the server only serves `.md`), or a folder the server's sync excludes. Both
  cost search and backlinks on that device.
- Notes with broken frontmatter, readable before this change, become hidden
  until the owner fixes them in Obsidian.
- Protecting vault files, history or the registry from someone with file access
  on the server host is an operational rule, not server code.

Future work: credentials with read-only or read/write scope for one vault,
followed by optional path scopes if the need is demonstrated. Default-deny
rules, explicit revocation and negative integration tests belong in that
change. Prompt instructions and MCP tool annotations help clients behave but do
not enforce authorization.

## Other software improvements to consider

The current implementation favors a small, inspectable system: current Markdown
files, lexical search, optimistic hash checks, private recovery history and
deterministic maintenance. It already fits a human-readable extended-context KB.

| Improvement | Reason and compatibility constraint |
|---|---|
| Read-only credentials | Give retrieval agents less authority while preserving existing full-access credentials |
| Optional metadata linting | Find inconsistent kinds/templates without rejecting old notes or rewriting them automatically |
| Rename/move tool | Preserve history and report affected links; keep this separate from removal |
| Bounded history listing and retention policy | Large histories need paging and explicit retention; never silently discard recovery data |
| Search scaling based on measurement | Search currently scans notes; retain immediate freshness if adding an index |
| Deployment verification record | Distinguish tested checkout behavior from the version actually running and verified Sync behavior |

External editors and Sync do not share the MCP write lock. Hash checks catch
observed changes, but the final filesystem operation cannot guarantee a shared
transaction with those writers. Independent backups and tested recovery remain
necessary even with private MCP history.
