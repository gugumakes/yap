# Development

Start with the [setup instructions](./start). Run application commands from the repository root.

## Start the desktop app

Tauri starts the [Native Shell](https://nsh.dev/) development server on port 1420 and opens its web renderer with access to the Rust workspace service.

```sh
cargo tauri dev
```

If the local demo is using port 1420, stop it with `Ctrl+C` first.

::: details Keep an existing NSH server running
Run this command in a second terminal. It clears `beforeDevCommand` for this launch so Tauri reuses the server on port 1420.

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```
:::

## Work on the frontend

Run `bun run dev` for the browser demo. The first run uses NSH 0.11.1 from your PATH or downloads the official CLI and web renderer to `.nsh/tools` after verifying their checksums. The launcher needs `tar`. Use `bun run verify:nsh` to type-check, test and build. Run `bun run test:nsh:web` to exercise the same scenarios in a headless Chromium browser. Run `bun run preview` to inspect the packaged files in `dist/YAP`.

Run `bun run dev:native` to preview the same TSX with native desktop controls. On Linux this requires GTK 4.14+ and glibc 2.39+. Run `bun run nsh test nsh --target linux --headless` to exercise GTK. Both standalone previews use in-memory data. Use Tauri for a persistent ledger.

The previous Svelte frontend is available with `bun run dev:classic` and `bun run build:classic`. Its output goes to `dist/svelte`.

## Build for macOS

On macOS use `cargo tauri build --bundles app` for just the application. Open `target/release/bundle/macos/YAP.app`. Use `cargo tauri build` for the configured bundles.

## Where to change things

| Directory | Responsibility |
| --- | --- |
| `nsh` | NSH screens, reusable controls, charts and interaction tests |
| `src/state` | Ledger store shared by both interfaces via `#yap-runtime` |
| `src/features` | Shared form logic and classic Svelte screens |
| `src/lib/i18n` | Shared translations, supplemented by `nsh/zh-CN.json` |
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
