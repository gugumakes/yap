# Development

Start with the [setup instructions](./start). Run application commands from the repository root.

## Start the desktop app

Tauri starts Vite for you when you run this command.

```sh
cargo tauri dev
```

If the local demo is using port 1420, stop it with `Ctrl+C` first.

::: details Keep an existing Vite server running
Run this command in a second terminal. It clears `beforeDevCommand` for this launch so Tauri reuses the server on port 1420.

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```
:::

## Build for macOS

On macOS use `cargo tauri build --bundles app` for just the application. Open `target/release/bundle/macos/YAP.app`. Use `cargo tauri build` for the configured bundles.

## Where to change things

| Directory | Responsibility |
| --- | --- |
| `src/features` | Svelte screens and forms |
| `src/lib/i18n` | Interface translations |
| `src/api/mockBackend.ts` | In-memory demo |
| `src-tauri` | Desktop commands, Git and exchange rates |
| `crates/ledger-core` | Accounting rules and queries |
| `crates/ledger-workspace` | TOML, validation and file operations |

## Contribute

Use a temporary ledger for write, migration and file-watcher tests. From a POSIX shell with Tauri prerequisites installed, run the checks relevant to your change.

```sh
bun run verify
bun run build
YAP_WORKSPACE="$(mktemp -d)" cargo test --locked --workspace
```

Describe the behavior and verification in your pull request. For documentation, edit matching English and Chinese Markdown files and build the site with its embedded demo from the repository root.

```sh
bun install --frozen-lockfile
cd docs
bun install --frozen-lockfile
bun run build
bun run preview
```
