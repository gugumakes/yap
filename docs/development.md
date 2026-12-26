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

## Compare frontends

The browser demo, documentation site and Tauri app use Svelte by default. Stop Vite on port 1420 before starting the [Native Shell](https://nsh.dev/) port with `bun run dev:nsh`. The launcher finds NSH 0.11.1 or downloads the official CLI and web renderer, checks their digests and extracts them under `.nsh/tools` with `tar`.

Run `bun run verify:nsh` to check, test and package NSH. Run `bun run preview:nsh` to serve `dist/YAP`. Svelte builds into `dist/svelte`. Use a local server for packaged builds because browsers block manifest and module requests from `file://`.

For the NSH web renderer in Tauri, add `--config src-tauri/tauri.nsh.conf.json` to `cargo tauri dev` or `cargo tauri build`. For a sample ledger with native desktop controls, install the [platform dependencies](https://nsh.dev/docs/installation) and run `bun run dev:native`.

With Node.js 22.14+ and Bun installed, set `CHROME_BIN` to your Chrome or Chromium executable and run `bun run bench:frontend`. This builds both production sites and alternates them for 30 pairs using the same sample ledger, date and viewport. The raw samples and summary are saved to `dist/frontend-benchmark.json`.

## Build for macOS

On macOS use `cargo tauri build --bundles app` for just the application. Open `target/release/bundle/macos/YAP.app`. Use `cargo tauri build` for the configured bundles.

## Where to change things

| Directory | Responsibility |
| --- | --- |
| `nsh` | Native Shell views, controls and interaction tests |
| `src/state` | Ledger store shared by both renderers |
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
