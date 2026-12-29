# Development

Follow [Get started](./start) first. Run app commands from the repository root. The launcher uses NSH 0.11.1. If needed, it downloads the matching official release, verifies its checksum and extracts it to `.nsh/tools` with `tar`.

## Run and test

`bun run dev` opens the desktop app with hot reload. `bun run preview` opens it without hot reload. For writes, migrations or watcher tests, use a temporary workspace or [copy the sample ledger](./start#sample).

```sh
YAP_WORKSPACE="$(mktemp -d)/ledger" bun run dev
```

`verify` runs lint, formatting checks, the NSH type checker and the native test suite. `build` compiles the app to QuickJS bytecode. The benchmark uses temporary ledgers with 1,000 and 10,000 transactions.

```sh
bun run verify
bun run build
YAP_WORKSPACE="$(mktemp -d)/ledger" cargo test --locked --workspace
bun run bench:frontend
```

## Build a macOS app

On an Apple silicon Mac, build and open a locally signed app. The release workflow also creates a DMG.

```sh
bun run nsh package --target macos --arch arm64 --sign -
open .nsh/out/YAP.app
```

## Where to make changes

| Path | Responsibility |
| --- | --- |
| `nsh/App.tsx`, `nsh/ledgerStore.ts` | Views, navigation and workspace state |
| `nsh/zh-CN.json` | Simplified Chinese translations |
| `nsh/api`, `ext/yap-native` | Typed Rust calls and workspace events |
| `crates/ledger-app` | Workspace sessions, Git and exchange rates |
| `crates/ledger-core` | Accounting rules and queries |
| `crates/ledger-workspace` | TOML, validation and file operations |
| `crates/ledger-cli` | Command-line interface |

## Documentation

Update both English and Chinese pages, then build and preview the site.

```sh
cd docs
bun install --frozen-lockfile
bun run build
bun run preview
```
