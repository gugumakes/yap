<h1 align="center">
  <img src="assets/yap-wordmark.png" alt="YAP · Yet Another Penny" width="360">
</h1>

**English** | [简体中文](README.zh-CN.md) · [Documentation](https://yap.gugumakes.com/)

A desktop application for multi-currency, double-entry bookkeeping. YAP stores your ledger on your computer as plain-text TOML files, with one journal per month. Its account hierarchy and balance checks draw on [Beancount](https://github.com/beancount/beancount).

**Contents** · [Features](#features) · [Running from source](#running-from-source) · [License](#license) · [Credits](#credits)

## Features

- **Interface language.** Open **Settings** below Git in the sidebar and choose **Language**. Select English, 简体中文, or follow the system language. The choice is saved locally across workspaces.
- **Transaction entry.** Create and edit transactions in a form with one row per posting. Split a payment across accounts or currencies and check that the entries balance in each currency.
- **Installments, repeats, and refunds.** Split a purchase into dated installments with optional interest, generate a series of rent payments, or record a full or partial refund linked to the original purchase.
- **Multi-currency budgets.** Fund recurring envelopes automatically at each period opening, adjust allocations by hand, and review shortfalls on the dashboard. Split foreign payments across envelopes and preview how settlements and refunds change your reserves.
- **Fast register queries.** Combine account, project, tag, payee, and date filters. For example, you can find all payments to one hotel during a particular trip. Amounts retain their original currency, and balances can be valued in your display currency as of a chosen date.
- **Vim-style shortcuts.** Press `/` to search, `j` or `k` to move through the register, and `e` to edit the selected transaction. Press `?` for the full list.
- **Git backups.** Save local commits or sync with your own private remote. See [Backup and sync](https://yap.gugumakes.com/workspace.html).
- **Local storage.** Read, edit, and search your ledger offline. Open a monthly journal in a text editor or copy the workspace folder to back it up. An optional exchange-rate update sends the display currency code to a quote service. Transaction details stay local.

## Running from source

<a id="quick-start"></a>

<a id="desktop"></a>

YAP uses [Native Shell](https://nsh.dev/) and an in-process Rust ledger. Install [Bun](https://bun.sh/), [Rust](https://rustup.rs/) and the [platform dependencies](https://nsh.dev/docs/installation), then run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run dev
```

Open **Settings** below Git in the sidebar and choose **Switch workspace**. Select a folder containing `workspace.toml` to open a ledger, or an empty folder to create one. YAP remembers your choice. A launch with `YAP_WORKSPACE` overrides that choice for the session.

To explore [the sample ledger](tests/fixtures/sample) in a temporary directory, run the following in a POSIX shell.

```sh
sample="$(mktemp -d)"
cp -R tests/fixtures/sample/. "$sample/"
YAP_WORKSPACE="$sample" bun run preview
```

See [Development](docs/development.md) for checks, benchmarks and desktop packaging.

## Screenshots

![Dashboard with net worth, cash flow and exchange rates](assets/screenshot-dashboard.png)
![A balanced 35 CNY transaction](assets/screenshot-create.png)

## License

YAP’s source code is licensed under the [Apache License 2.0](LICENSE).

The app icon, favicon, and wordmark have separate terms. You may keep the original artwork when redistributing YAP as released. Derivative products must use their own icons and wordmarks.

## Credits

Logo design by [@gugucoolsxy-git](https://github.com/gugucoolsxy-git).

Bundled fonts include Special Elite (Apache 2.0) and Courier Prime (SIL Open Font License 1.1).

Google Gemini and OpenAI ChatGPT assisted in the development of YAP.
