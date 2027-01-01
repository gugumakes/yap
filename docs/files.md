# TOML files

The desktop workspace is a folder of plain-text files. Choose the directory containing `workspace.toml` when opening a ledger. Files for a particular feature or period may only appear after use.

## Directory map

| Path | Contents |
| --- | --- |
| `workspace.toml` | Display and schema settings |
| `accounts.toml` | Account declarations |
| `journals/YYYY-MM.toml` | Monthly journal |
| `prices/YYYY.toml` | Annual exchange rates |
| `metadata/projects.toml` | Projects |
| `metadata/tags.toml` | Tags |
| `budgets/envelopes.toml` | Envelopes and budget settings |
| `budgets/allocations/YYYY.toml` | Annual allocations |
| `budgets/settlements/YYYY.toml` | Payment splits, valuations and refund links |

YAP discovers journals and price files by filename. Keep the four-digit year and the two-digit month, for example `journals/2026-03.toml`.

## Monthly journal cache

The TOML files hold the complete ledger. When opening a writable workspace, YAP checks each journal’s contents and reuses parsed records in `.ledger-state/cache/`. Saves and undo operations leave the cache untouched. The next open rebuilds entries for changed months and replaces missing or damaged entries.

The cache contains unencrypted transaction data. Exclude this directory from sync and backups. You can safely delete the cache directory while YAP is closed.

## Example workspace settings

```toml
schema_version = 1
display_currency = "CNY"
display_precision = 2
fx_stale_days = 7
```

Here reports display yuan to two decimal places. The stale-rate threshold is seven days. Display precision does not rewrite posted amounts. Preserve any other settings when editing a real file.

## Inspect a transaction

Create a practice payment in a temporary workspace. Close the app, then open that month's journal in a text editor and search for the memo. Inspect the postings together. If experimenting with edits, work on a copy, retain IDs and exact decimal strings, and reopen it to check diagnostics. Keep related files together when [restoring](./workspace).
