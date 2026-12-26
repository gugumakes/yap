# Get started

[Try the sample ledger on the homepage](./#demo) without installing anything. Follow the [lunch example](./transactions) and reset or refresh to clear your edits.

Already running the desktop app? Skip to [opening a ledger](#workspace).

## Run the demo locally

To work with the source on your computer, install [Bun](https://bun.sh/) and Git. Make sure `tar` is available. The first launch can download NSH from its official GitHub release.

```sh
git clone https://github.com/gugumakes/yap.git
cd yap
bun install --frozen-lockfile
bun run dev
```

Open `http://localhost:1420` and try the [lunch example](./transactions). Refresh the page to start over. Use the desktop app for records you want to keep.

## Run the desktop app

Install [Rust and the platform prerequisites for Tauri 2](https://v2.tauri.app/start/prerequisites/). If the demo is running, stop it with `Ctrl+C` to free port 1420. In the same repository, run these commands after installing the dependencies above.

```sh
cargo install tauri-cli --version '^2' --locked
cargo tauri dev
```

The first build compiles Rust dependencies and may take several minutes. See [Development](./development) to build a macOS app or reuse a running demo server.

## Open or create a ledger {#workspace}

1. Open **Settings** and choose **Switch workspace**.
2. Choose an empty directory to create a ledger, or the folder containing `workspace.toml` to reopen one. Keep it outside the application source tree.
3. Check the workspace name before [adding your first transaction](./transactions). Quit and reopen YAP to verify it remembers the folder.

YAP starts with a workspace in its app data directory on first use. A launch with `YAP_WORKSPACE` overrides the remembered path. [Back up the whole folder](./workspace) before moving it.
