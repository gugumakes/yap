<h1 align="center">
  <img src="assets/yap-wordmark.png" alt="YAP · Yet Another Penny" width="360">
</h1>

**English** | [简体中文](README.zh-CN.md) · [Documentation](https://yap.gugumakes.com/)

A desktop application for multi-currency, double-entry bookkeeping. YAP stores your ledger on your computer as plain-text TOML files, with one journal per month. Its account hierarchy and balance checks draw on [Beancount](https://github.com/beancount/beancount).

**Contents** · [Features](#features) · [Running from source](#running-from-source) · [License](#license) · [Credits](#credits)

## Features

- **Interface language.** Open the workspace menu at the top left and choose **Language**. Select English, 简体中文, or follow the system language. The choice is saved locally across workspaces.
- **Transaction entry.** Create and edit transactions in a form with one row per posting. Split a payment across accounts or currencies and check that the entries balance in each currency.
- **Installments, repeats, and refunds.** Split a purchase into dated installments with optional interest, generate a series of rent payments, or record a full or partial refund linked to the original purchase.
- **Multi-currency budgets.** Fund recurring envelopes automatically at each period opening, adjust allocations by hand, and review shortfalls on the dashboard. Split foreign payments across envelopes and preview how settlements and refunds change your reserves.
- **Fast register queries.** Combine account, project, tag, payee, and date filters. For example, you can find all payments to one hotel during a particular trip. Amounts retain their original currency, and balances can be valued in your display currency as of a chosen date.
- **Vim-style shortcuts.** Press `/` to search, `j` or `k` to move through the register, and `e` to edit the selected transaction. Press `?` for the full list.
- **Git backups.** Save local commits or sync with your own private remote. See [Backup and sync](https://yap.gugumakes.com/workspace.html).
- **Local storage.** Read, edit, and search your ledger offline. Open a monthly journal in a text editor or copy the workspace folder to back it up. An optional exchange-rate update sends the display currency code to a quote service. Transaction details stay local.

## Running from source

<a id="quick-start"></a>

**Browser demo.** The frontend uses [Native Shell (NSH)](https://nsh.dev/). Install Bun, make sure `tar` is available and run these commands from the repository root. Open `http://localhost:1420` to try a sample ledger. The demo keeps edits in memory.

```sh
bun install --frozen-lockfile
bun run dev
```

On first use, the launcher looks for NSH 0.11.1. If needed, it downloads the CLI and web renderer from the official GitHub release, checks their SHA-256 digests and installs them under `.nsh/tools`. Run `bun run verify:nsh` to type-check, test and package the frontend. Run `bun run preview` to serve the resulting `dist/YAP` build.

To try the same interface with native desktop controls, use `bun run dev:native` with the [NSH platform dependencies](https://nsh.dev/docs/installation). This standalone preview also uses the sample ledger. The previous Svelte interface remains available with `bun run dev:classic` or `bun run build:classic`.

<a id="desktop"></a>

**Desktop app.** For persistent ledgers, YAP runs the NSH web renderer inside Tauri and connects it to the Rust workspace service. Install Bun, Rust and the WebView development dependencies for your platform. From the repository root, install the Tauri CLI and frontend dependencies.

```sh
cargo install tauri-cli --version '^2' --locked
cargo tauri --version
bun install --frozen-lockfile
```

If the browser demo is already running on port 1420, leave it open and start the desktop app in a second terminal. The override skips starting a second NSH server.

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```

If port 1420 is free, start both NSH and the desktop app with `cargo tauri dev`.

Open **Settings** and choose **Switch workspace**. Select a folder containing `workspace.toml` to open a ledger, or an empty folder to create one. YAP remembers your selection the next time you open the app.

Setting `YAP_WORKSPACE` explicitly overrides the remembered folder for that launch. On first use, the app saves the ledger under `workspace` in its application data directory. Existing ledgers in the previous default directory are opened in place when the new default has no ledger.

On macOS, run `cargo tauri build` and open `target/release/bundle/macos/YAP.app` in Finder. Use `cargo tauri build --bundles app` to build just the `.app`.

## Screenshots

![Dashboard with net worth, allocation and cash flow](assets/screenshot-dashboard.png)
![A balanced 35 CNY transaction](assets/screenshot-create.png)

## License

YAP’s source code is licensed under the [Apache License 2.0](LICENSE).

The app icon, favicon, and wordmark have separate terms. You may keep the original artwork when redistributing YAP as released. Derivative products must use their own icons and wordmarks.

## Credits

Logo design by [@gugucoolsxy-git](https://github.com/gugucoolsxy-git).

Bundled fonts include Special Elite (Apache 2.0) and Courier Prime (SIL Open Font License 1.1).

Google Gemini and OpenAI ChatGPT assisted in the development of YAP.
