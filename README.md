# basilisk-qcc

Basilisk C support for Zed, powered by `qcc-lsp`.

This extension runs the Node-based `qcc-lsp` language server directly (not a clangd wrapper), while keeping Basilisk language registration and tree-sitter query support in this repository.

## Architecture

- Bundled server snapshot: `lsp/*.js`
- Extension runtime: `src/lib.rs`
- Language metadata and queries: `languages/basilisk/`
- Server settings key in Zed: `lsp.qcc-lsp`

The extension bootstraps these runtime npm dependencies in the extension work directory:

- `vscode-languageserver@9.0.1`
- `vscode-languageserver-textdocument@1.0.12`
- `vscode-uri@3.1.0`

## Updating Bundled Server Snapshot

Use:

```bash
scripts/sync-qcc-lsp-server.sh
```

Optional source override:

```bash
scripts/sync-qcc-lsp-server.sh /path/to/qcc-lsp
```

Snapshot provenance is recorded in:

- `lsp/UPSTREAM.txt`

## Install

Install from Zed's extensions interface when a build is available, or open the
command palette and install this repository as a dev extension. If a dev
install cannot find `lsp/server.js`, copy the committed `lsp/` directory into
the extension's work directory. The extension normally launches the bundled
entrypoint using Zed's Node runtime. A custom binary entry is not required.

The default mode uses the bundled JavaScript server for Basilisk-aware
completion, hover, symbols and lightweight validation. Syntax highlighting
and editor queries come from the grammar, independently of the server.
qcc and clangd are neither bundled nor started by default.

### Native tooling for trusted projects only

To enable compiler diagnostics and the optional clangd integration, supply the
absolute root of a **specific trusted project** in
`BASILISK_QCC_TRUSTED_ROOTS` before launching Zed. Separate multiple roots with
the operating system's PATH separator. Every folder in a multi-root workspace
must be on this list. Start a fresh editor process after changing it.

Set `BASILISK` to an absolute path to a trusted Basilisk source installation.
Place qcc and clangd on a trusted absolute PATH, or set the absolute executable
paths in `BASILISK_QCC_PATH` and `BASILISK_CLANGD_PATH` before starting Zed.
Remove `lsp.qcc-lsp.binary` from your user and project settings. Zed can
replace the server command or change its environment after a worktree is
trusted. The extension refuses to start the bundled server when it sees
a binary override. A replacement server runs outside this extension’s policy.

In an approved project, a `.comphy-basilisk` file can still supply qcc include
paths, but cannot select executables or clangd arguments. Keep project source,
headers, compile databases, and locally configured tools trusted when opting
in. This allowlist controls this extension's native tools, not Zed or other
extensions. Do not approve a general directory that you use for untrusted
downloads or checkouts. Changing the workspace folders rechecks the list.

### Project settings for clangd

To keep a workspace folder out of clangd, put `{"clangd":{"enabled":false}}`
in its `.comphy-basilisk` file, or set `mode` to `"disabled"` in the same
`clangd` object. A global preference cannot override this setting.
Other approved folders can still use clangd. If any folder or open buffer
opts out, workspace symbol searches use the local index of open buffers.

For a nested project, the nearest configuration file within the workspace
and Git search boundaries controls whether the server forwards its buffers.
Directory links follow the physical directory. Put the opt-out in the target
project if you open it through a directory link. For a link to an individual
file, both the link directory and the target directory must permit forwarding.
Other approved files can still include headers from these directories.

Set the preference before opening the project. To change it during a session,
stop the language server, edit the file and restart the server. A settings
refresh or a file-change notification also reloads it, but the extension
does not register its own file watch. An empty or unparseable configuration
disables clangd for that project when read. Only the first error at each
path produces a warning during a server session. After correcting the file,
restart the server to reload the settings and reset the warnings.

## What is shipped

The package uses committed JavaScript modules and Zed's extension WebAssembly
build. It does not need a vendored Basilisk compiler, a compiled clangd binary,
or the upstream standalone CLI. An even smaller grammar-only package would
also give up the server's Basilisk-specific completion, hover, symbols, and
diagnostics; this package retains those features. For highlighting alone, use
Zed's per-language `enable_language_server: false` setting for Basilisk C.

When updating the bundled JavaScript snapshot, the sync script stages it and
applies the checked-in Zed-specific hardening patch first. If a new upstream
version already changes those files, review and rebase the local patch and
run the runtime tests rather than accepting a raw snapshot.

Compile/run commands are out of scope for this extension.
