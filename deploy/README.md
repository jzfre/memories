# Deploy Memories on a Linux server

The supplied units use the example Linux account `memories` and run official Obsidian Headless Sync as a lingering user service. Replace this account, its home paths and `memories.example.com` consistently with your own deployment values. Commands below run as that account on the server. The example layout keeps source and the compiled application at `/home/memories/Code/personal/memories`, deployment configuration and operations at `/home/memories/services/memories`, the personal vault at `/home/memories/memories-vault`, and private state at `/home/memories/.local/state/memories`.

## Prepare synchronization

Use Node.js 22+ and an active Obsidian Sync subscription. Follow the current [official Headless installation](https://obsidian.md/help/headless) and [Sync guide](https://obsidian.md/help/sync/headless). The supplied unit expects the package installed under `~/.local`:

```sh
npm install --global --prefix "$HOME/.local" obsidian-headless
export PATH="$HOME/.local/bin:$PATH"
ob login
ob sync-list-remote
```

Enter credentials interactively. Start with a verified backup of the current desktop vault, seed or verify the intended encrypted remote vault from that copy, and confirm its identity before attaching the server. Configure an initially empty local directory:

```sh
install -d -m 0700 ~/memories-vault
ob sync-setup --vault '<verified-vault-id-or-name>' --path ~/memories-vault --device-name memories-server
ob sync-config --path ~/memories-vault --mode pull-only --configs '' --conflict-strategy conflict
ob sync --path ~/memories-vault
```

Compare the downloaded relative paths and SHA-256 hashes with the current desktop copy. Verify selected attachments separately. Keep private settings, Git metadata and runtime state out of data synchronization. Once the copy matches, enable bidirectional mode:

```sh
ob sync-config --path ~/memories-vault --mode bidirectional
```

Use desktop Sync on the desktop and Headless Sync on the server. Do not run both Sync clients against the same vault on one device. Test a temporary note in both directions and verify deletion propagation before relying on continuous operation.

## Build and configure Memories

Deploy the reviewed code and lockfile, then run:

```sh
cd /home/memories/Code/personal/memories
pnpm install --frozen-lockfile
pnpm build
install -d -m 0700 ~/services/memories/config ~/.local/state/memories ~/.local/state/memories-work ~/.local/state/memories-family ~/memories-vaults/work ~/memories-vaults/family
```

Create a private environment file. This example refuses to overwrite an existing configuration and does not print the generated credential:

```sh
python3 - <<'PY'
import os
from pathlib import Path
from secrets import token_urlsafe

path = Path.home() / 'services/memories/config/server.env'
values = [
    'MEMORIES_VAULT=/home/memories/memories-vault',
    'MEMORIES_STATE=/home/memories/.local/state/memories',
    'MEMORIES_PORT=3333',
    'MEMORIES_TOKEN=' + token_urlsafe(32),
    'MEMORIES_CAPABILITY_URL=true',
]
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as stream:
    stream.write('\n'.join(values) + '\n')
print('Created private server configuration.')
PY
```

The example private environment file is `~/services/memories/config/server.env`.
Keep the existing credential during ordinary upgrades. This example enables capability URLs for clients that need them; the runtime default is off. Store the complete URL only in private client configuration. Prefer bearer headers for clients that support them. Authentication details and limits are in the [operating guide](../docs/filesystem-memories.md#configuration-and-access).

The application binds `127.0.0.1:3333`. The system service runs with no capabilities and a read-only filesystem except the configured vault, private state and temporary directory. If paths change, update both the environment file and `ReadWritePaths` in the unit. All local MCP writers must share the same state directory.

### Sensitivity levels

Each note's `sensitivity` frontmatter decides which connections see it, and each credential carries a clearance. See [sensitivity levels](../docs/filesystem-memories.md#sensitivity-levels) for the rules. Notes with no label count as `internal`. A label the server cannot read counts as `secret` and is hidden from every connection, so those notes cannot be fixed through MCP.

Before deploying this version to a vault that holds notes:

1. Run `pnpm maintenance` from the repository root against the real vault, with the same environment as the service (`MEMORIES_CONFIG` or the legacy variables). Set `MEMORIES_VAULT_ID` to check each vault in turn. An installation that runs a [standalone release](#standalone-production-releases) without the workspace runs the new release's entry point instead, as the service account and with the service's environment file, for example `(set -a; . ~/services/memories/config/server.env; set +a; node ~/services/memories/releases/<release-id>/dist/main.js --maintenance)`.
2. Read `levels` for the note count per level, `unreadableLabels` for the paths whose label cannot be read, and `unreadableFiles` for the files the server cannot read at all (over 2 MiB, not UTF-8, or a name the server does not accept, such as one with a backslash).
3. Fix every path in `unreadableLabels` in Obsidian. Close any opening `---` line, fix invalid YAML, and use exactly one `sensitivity` key with one of the four words. Fix or move every path in `unreadableFiles`; connections are served without those files.
4. Restore through MCP any removed note you still want back, with the version that is running now. History saved by an earlier version has no record of how a note left the vault, so after the upgrade the history of a note that is missing is closed to connections, including a note removed with `kb_remove` before the upgrade.
5. Run the command again until both lists are empty. Stop every process of the earlier version that uses the same vault and state, including local stdio servers: an earlier version enforces no labels and saves versions without records. A version it saves after step 1 is counted by the new version the next time it writes that note's record. Then deploy.

After the upgrade the server keeps saved versions closed by itself. It records the level it sees at each path beside that path's saved versions (`seal.json` in `history/SHA256(relative-path)` in the private state), and a connection is offered no version saved before the path was seen above its clearance, even after the label is lowered again. A note deleted, renamed or moved in Obsidian has its MCP history closed to every connection for as long as it is missing, and for good once a note is created at that path through MCP; recover such a note from Obsidian's file recovery or a backup. A vault that is briefly empty (not mounted yet, or syncing) closes nothing for good: the history is back when the notes are.

The server knows only what it sees when it looks at a note: in a listing, search, fetch or history call, in a write or removal attempt, and in the periodic scan. A look that cannot write its record (the write lock is held for more than a quarter of a second, or the state directory cannot be written) holds what it saw in memory and saves it when it can; restarting the service in that condition loses it, so clear the fault first. To close a note's older versions at once and for certain, for example right after raising it to `secret`, remove that note's history directory on the host as the service account that owns the state. `printf '%s' 'Area/Note.md' | sha256sum` gives the directory name for the path `Area/Note.md`. To reopen versions that were closed by mistake, by a label set too high or by a note created through MCP while the original was only missing for a while, delete only `seal.json` in that directory while the note is in place with its intended label.

The command prints this list to the terminal. It never goes through MCP.

`MEMORIES_CLEARANCE` sets the clearance for local stdio and the maintenance command (`public`, `internal` or `confidential`; default `internal`). An invalid value fails startup. The HTTP service ignores it and takes each clearance from the credential. Add a `credentials` array to a registry entry as in `deploy/vaults.example.json`; the existing `token` keeps working as `internal`. Give a `confidential` credential only to clients whose model runs on the owner's machines. Mark such a credential `"private": true` and set `MEMORIES_PRIVATE_PORT`: the service then accepts it only on a second loopback listener, by bearer header, and startup fails without the port. The public reverse proxy must forward only `MEMORIES_PORT`, never the private port. A local model on another machine reaches the private port through a private network path or an SSH port forward, for example `ssh -L 3334:127.0.0.1:3334 <host>`.

Reports are stored per clearance in the state directory: `maintenance.json` (`internal`), `maintenance.public.json` and `maintenance.confidential.json`. The overview is rendered when read. A leftover `overview.md` in the state directory is unused and can be deleted.

Owners who want `secret` notes off the server entirely have two options. Use an encryption plugin that stores a note as a non-Markdown file, since the server only serves `.md`. Or keep them in a folder that the server's Sync excludes. Both cost search and backlinks on that device.

## Enable services

```sh
cd /home/memories/Code/personal/memories
install -d -m 0700 ~/.config/systemd/user
install -m 0644 deploy/obsidian-headless.service ~/services/memories/obsidian-headless.service
ln -sfn /home/memories/services/memories/obsidian-headless.service ~/.config/systemd/user/obsidian-headless.service
systemctl --user daemon-reload
sudo loginctl enable-linger memories
systemctl --user enable --now obsidian-headless.service
install -m 0644 deploy/memories.service ~/services/memories/memories.service
sudo systemd-analyze verify ~/services/memories/memories.service
sudo ln -sfn /home/memories/services/memories/memories.service /etc/systemd/system/memories.service
sudo systemctl daemon-reload
sudo systemctl enable --now memories.service
```

The canonical deployed units live in `~/services/memories/`; installed systemd
paths are symlinks to those files. Edit deployed units there, or deliberately
refresh them from these tracked templates, then reload the appropriate manager.

Lingering starts Headless Sync at boot without an SSH session. Its account credentials and encryption key remain in the official client's private configuration.

## HTTPS and client verification

For example, a Cloudflare Tunnel can forward `memories.example.com` to `http://127.0.0.1:3333`. Substitute your own hostname and keep your tunnel identity, credential-file settings and other ingress rules. The Memories rule belongs before the final catch-all:

```yaml
ingress:
  - hostname: memories.example.com
    service: http://127.0.0.1:3333
  - service: http_status:404
```

Ensure the proxied DNS record targets your configured tunnel. Validate any ingress change before restarting `cloudflared`:

```sh
sudo cloudflared --config /etc/cloudflared/config.yml tunnel ingress validate
sudo systemctl restart cloudflared.service
sudo ss -ltnp 'sport = :3333'
systemctl --user is-active obsidian-headless.service
sudo systemctl is-active memories.service
```

The listener must remain on loopback. An unauthenticated request to your configured HTTPS `/mcp` endpoint must return 401. From an authorized MCP client, verify all nine tools, `kb_peek`, search and fetch. Then create a temporary note, edit it, inspect its history, restart Memories, and restore the previous content using its current hash. Fetch the note again and remove it with `kb_remove` and its returned hash; confirm deletion reaches the desktop. Verify recovery with `kb_history` and `kb_restore` using an empty `expected_hash`, then remove the temporary note again. Preserve test evidence outside the vault without credentials or private note bodies.

Connect Codex and Claude Code using the [agent setup guide](../docs/agents.md). Follow the [ChatGPT web/mobile guide](../docs/chatgpt.md) to configure the separate account connection and verify discovery and a real retrieval before marking that client connected. Service startup alone does not establish client compatibility.

## Standalone production releases

An existing service may run a compiled release outside the development checkout.
Preserve that layout during an upgrade. The release builder copies only `dist`,
the package manifest, and production dependencies, fixes pnpm's workspace
self-reference, rejects external or broken symlinks, and writes a SHA-256 file
manifest. It refuses an existing destination or a destination inside the checkout.
Use the pinned pnpm version and populate its package store with the frozen install
before packaging; packaging itself runs offline against the lockfile.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
release_dir="$(mktemp -d)/release"
pnpm release "$release_dir"
MEMORIES_TEST_ENTRY="$release_dir/dist/main.js" pnpm test:compiled
tar -czf "$release_dir.tar.gz" -C "$release_dir" .
sha256sum "$release_dir.tar.gz"
```

The compiled smoke check exercises the chosen artifact over stdio and HTTP using
temporary vaults. It covers all configured test scopes, removal/recovery, and
restart recovery. Keep the archive digest and `release-manifest.json` with the
private deployment receipt. Transport the archive through the authorized admin
route, compare its SHA-256 before extraction, and extract into a **new** release
directory under `~/services/memories/releases/<release-id>`. Preserve symlinks;
do not copy only `dist` or link back to development `node_modules`. Use a compatible
Node.js 22+ runtime on the target host.

Before activation, inspect the effective systemd configuration and retain the
current release and selector. Update the existing production-release override,
if one is already in use, rather than introducing competing selectors. A generic
selector looks like this after replacing the account and release ID:

```ini
[Service]
WorkingDirectory=/home/memories/services/memories/releases/<release-id>
ExecStart=
ExecStart=/usr/bin/node /home/memories/services/memories/releases/<release-id>/dist/main.js
```

Retain the current environment file, vault registry, credentials, listener,
write-path restrictions and Sync units. Validate the resulting unit, reload
systemd, restart Memories and perform the authenticated checks above. If startup
or retrieval fails, restore the previous selector, reload and restart; keep the
vault and history intact. A successful archive smoke check does not establish
production filesystem permissions or desktop Sync behavior.

## Upgrades, backups and recovery

### Multiple vaults

The examples use `personal`, `work` and `family`; actual vault IDs and paths belong
in private deployment and client configuration. Copy `deploy/vaults.example.json`
to the private deployment configuration, replace
placeholder credentials, and set `MEMORIES_CONFIG` in `config/server.env`. Preserve
the current personal token, vault path and history path. Generate independent
credentials for `work` and `family`. The example's `confidential` credential is
marked `"private": true`: set `MEMORIES_PRIVATE_PORT` as described under
[sensitivity levels](#sensitivity-levels), or remove that entry, because the service
does not start with a private credential and no private port. Keep the JSON mode
0600, outside all vaults and Git. Restart the service after configuration changes.

For example, add this to the private `server.env` after preparing the registry:

```ini
MEMORIES_CONFIG=/home/memories/services/memories/config/vaults.json
```

The registry takes precedence over legacy `MEMORIES_VAULT`, `MEMORIES_STATE`, and
`MEMORIES_TOKEN`. The [README quick start](../README.md#quick-start-personal-and-work)
shows how to generate a fresh personal/work registry without printing tokens.
Preserve existing paths and credentials when upgrading an installed service.

The supplied system unit permits writes to the personal vault/state and to
`/home/memories/memories-vaults/{work,family}` with the corresponding
`/home/memories/.local/state/memories-{work,family}` directories. Create all configured
directories before starting the unit. Keep the existing personal Sync unit;
install `obsidian-headless@.service` in the deployment directory and symlink it
from the user systemd directory for independently configured `work` and `family`
Sync instances.

For a fresh work vault, first create its separate remote vault in Obsidian Sync,
then connect an empty local directory using the remote ID returned by
`ob sync-list-remote`. Enter its Sync encryption password interactively; this is
not its MCP credential:

```sh
ob sync-setup --vault '<work-remote-vault-id>' --path ~/memories-vaults/work --device-name memories-server
ob sync-config --path ~/memories-vaults/work --mode pull-only --configs '' --conflict-strategy conflict
ob sync --path ~/memories-vaults/work
```

Compare the downloaded files with the authoritative copy before enabling writes.
Once verified, enable bidirectional Sync and the corresponding user service:

```sh
ob sync-config --path ~/memories-vaults/work --mode bidirectional
install -m 0644 deploy/obsidian-headless@.service ~/services/memories/obsidian-headless@.service
ln -sfn "$HOME/services/memories/obsidian-headless@.service" ~/.config/systemd/user/obsidian-headless@.service
systemctl --user daemon-reload
systemctl --user enable --now obsidian-headless@work.service
```

Configure a separate local desktop vault against that same work remote and verify
changes/deletions in both directions. Repeat with the selected ID/path for any
additional vault. Only instantiate the template for paths under
`~/memories-vaults/<id>`; customize it for other layouts.

Each independently synced vault needs its own remote Obsidian vault and an eligible Sync plan. If
Obsidian reports a vault limit, leave source notes in place until the owner
upgrades. Never remove synced originals before the destination and recovery
backup are verified. Stop MCP and source Sync during the final move; preserve
relative paths and transfer the corresponding `history/SHA256(relative-path)`
directories to the new private state. Remove migrated history from personal too,
otherwise `kb_restore` could recreate project notes in personal. Refresh all
maintenance reports after migration. Cross-vault links need explicit review.

Verify hashes, destination Sync completion, removal propagation from personal,
and real MCP retrieval with each credential. A work token must not read or restore
personal/family notes. Apply and verify project client overrides on every
relevant device; existing chats may need a fresh connection.
See [agent setup](../docs/agents.md#project-isolation).

Before an upgrade, retain the current application build, units and environment file privately. Before the first upgrade to a version that enforces `sensitivity` (0.3.0 or later), run the label check in [Sensitivity levels](#sensitivity-levels) against every vault. Run the test suite, typecheck, build and compiled smoke check from the [operating guide](../docs/filesystem-memories.md#verification), then replace the build and restart Memories. Recheck authentication and a read after restart.

Back up the complete vault, private history/state, and required configuration with encryption. Keep a copy independent of both synced devices and test decryption and restoration. MCP history and Obsidian version history are useful undo layers; neither replaces an independent backup.

To restore a note, inspect `kb_history` and use `kb_restore`; it saves the current version first. Pass the fetched current hash as `expected_hash`, or an empty string when recreating a note that `kb_remove` took away. A note deleted, renamed or moved in Obsidian cannot be restored through MCP. Removal preserves private history; it is not a permanent purge of the note or its synchronized backups. To recover a complete vault, stop the writer and Sync, restore a verified backup into an isolated directory, compare it with the current data, and deliberately choose what to bring back before reconnecting synchronization.

For an application rollback, stop Memories, restore the reviewed build and matching unit, reload systemd and start it again. Preserve the current vault and history. Restore the environment file only when its configuration needs reverting; credential changes require updating every client.

Inspect failures with `sudo journalctl -u memories.service -n 50 --no-pager` and `journalctl --user -u obsidian-headless.service -n 50 --no-pager`. Do not copy credentials or full private URLs into reports. For a stuck `write.lock`, inspect its owner process first; never delete a live owner's lock.
