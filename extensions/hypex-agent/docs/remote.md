# Remote Development via SSH

Hypex lets you open a workspace on a remote machine via SSH and code on it as
if it were local — same chat, ghost completions, inline edit, auto-fix,
checkpoints, everything.

Because Hypex ships on Open VSX and Microsoft's `ms-vscode-remote.remote-ssh`
is a proprietary extension (not allowed on Open VSX), we integrate with the
open-source alternative: **[Open Remote SSH](https://open-vsx.org/extension/jeanp413/open-remote-ssh)**
by jeanp413.

## 1. One-time setup

### Install Open Remote SSH

Run the Hypex command once:

- Command Palette → **Hypex Remote: Connect to SSH Host...**

If the extension isn't installed yet, Hypex will open the extension view on
`jeanp413.open-remote-ssh` and you can click **Install**.

Alternatively, install it manually:

- Extensions view → search `Open Remote SSH` → Install.

### Make sure `ssh` works from your shell

Hypex does not bundle an SSH client. You need one on your PATH.

| OS      | Check                                                                  |
|---------|------------------------------------------------------------------------|
| Windows | `where ssh` (Git for Windows, Windows OpenSSH or WSL all work)         |
| macOS   | `which ssh` (ships by default)                                         |
| Linux   | `which ssh` (install `openssh-client` if missing)                      |

## 2. Connect to a host

Three ways, pick your poison:

### a) Quick connect

- Command: **Hypex Remote: Connect to SSH Host...**
- Type `user@host` or `user@host:port` or just an alias from your
  `~/.ssh/config`.

### b) Pick from `~/.ssh/config`

- Command: **Hypex Remote: List SSH Hosts (from ~/.ssh/config)**
- Hypex parses your config and shows a QuickPick with every `Host` entry
  (wildcards are filtered out).

### c) Add a new host via a form

- Command: **Hypex Remote: Add SSH Host to ~/.ssh/config**
- Fill in: alias, hostname, user, port (defaults to 22), identity file.
- Hypex appends a new `Host` block to your config. A backup of the previous
  config is saved to `~/.ssh/config.hypex-backup` just in case.

## 3. Configuring `~/.ssh/config`

A minimal entry looks like:

```sshconfig
Host my-dev-box
    HostName 203.0.113.42
    User ubuntu
    Port 22
    IdentityFile ~/.ssh/id_ed25519
```

Hypex parses: `Host`, `HostName`, `User`, `Port`, `IdentityFile`. Anything
more exotic (Match, Include, ProxyJump, tokens) will pass through untouched —
it just won't show up nicely in the QuickPick, but the SSH client itself will
honor it.

## 4. What works on a remote (and what doesn't)

| Feature                  | Works remote?                                                          |
|--------------------------|------------------------------------------------------------------------|
| Chat                     | Yes — the extension runs on the remote, fetches context from the remote fs |
| Ghost completions        | Yes                                                                    |
| Inline edit (`Ctrl+I`)   | Yes                                                                    |
| Auto-fix scan            | Yes                                                                    |
| Checkpoints              | Yes — shadow git repo lives on the remote                              |
| `read_file` / `write_file` tools | Yes — use `vscode.workspace.fs`, which is remote-aware          |
| `run_command` tool       | **Runs on the extension host.** If Hypex runs on the remote (normal Open Remote SSH mode), that means the remote. In hybrid setups it may run locally — Hypex prints a warning in the tool output when the workspace is remote but the tool is about to execute. |
| MCP servers              | **Local only.** MCP servers are spawned by the extension host; configure them to run on the same side as your workspace. |
| Live Preview panel       | Works for files reachable via HTTP on the remote; use port forwarding  |
| Dev Servers panel        | Works — ports are auto-detected from the remote's terminal output      |

## 5. Status bar indicator

When Hypex Agent is active on a remote SSH workspace, a small
`$(remote) Hypex SSH: <host>` chip appears in the bottom-left status bar.
Click it to open the SSH host QuickPick.

## 6. Troubleshooting

**`Neither Remote-SSH extension is installed` dialog keeps popping.**
Install [Open Remote SSH](https://open-vsx.org/extension/jeanp413/open-remote-ssh)
from the Extensions view. Hypex only integrates — it does not bundle the
transport.

**`Permission denied (publickey)` on connect.**
The Open Remote SSH extension shows the full `ssh` log in its output channel
(Output → `Remote SSH`). Most of the time it's a missing `IdentityFile` or
an agent not being forwarded. Add the key path to `~/.ssh/config`.

**`run_command` is running locally even though I opened a remote workspace.**
Open the remote workspace *via* Open Remote SSH (File → Open Remote Window).
If you opened the folder from a local path that happens to be a mounted SSHFS,
the extension host is local and `child_process.exec` is local too. There's no
reliable fix in that mode — open a proper remote window instead.

**MCP servers don't reach my local secrets.**
MCP servers are spawned by the extension host. Running on a remote means they
run on the remote and can't see local secrets. Either (a) put the secrets on
the remote, (b) forward them via SSH agent, or (c) move the MCP server
definition to a local multi-root folder.

**The SSH host QuickPick is empty.**
Check that `~/.ssh/config` exists and contains `Host` entries. Hypex skips
wildcard patterns like `Host *` because you can't connect directly to them.

**I want to use Microsoft's Remote-SSH instead.**
If you have the Microsoft build of VS Code (or you're running in a fork that
bundles the MS marketplace), set `hypex.remote.preferredExtension` to
`ms-vscode-remote.remote-ssh`. Hypex will try that extension first and fall
back to Open Remote SSH.

## 7. Config reference

| Setting                             | Default              | Description                                                |
|-------------------------------------|----------------------|------------------------------------------------------------|
| `hypex.remote.autoDetectSshHosts`   | `true`               | Scan `~/.ssh/config` to populate the host QuickPick.       |
| `hypex.remote.preferredExtension`   | `open-remote-ssh`    | Which extension to launch for SSH connections.             |
