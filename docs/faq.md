# Troubleshooting

## My changes disappeared after a refresh

The browser demo uses memory. For persistent records, [start the desktop app](./start). On desktop, check the workspace path, date range and filters. If the app reported that saving succeeded but refreshing failed, reload and look for the entry before submitting it again.

## My transaction will not balance

Group the lines by currency. A debit of 10 USD and a credit of 72 CNY cannot cancel each other in a standard transaction. Check signs and currency codes. Use [Exchange](./transactions) for a real conversion.

## Why is my budget short?

Check the evaluation date, budget start date and selected cash accounts. A target alone does not reserve funds. Check available money in the right currency at period opening, manual moves and payments awaiting review. See [Envelope budgets](./budgets).

## An upgrade fails on rollover

Preserve the complete workspace. Older `rollover` configurations need a manual transition. Do not delete files to silence validation errors. To return to a previous version, use the matching pre-upgrade backup. See [Backup and sync](./workspace).

## How do I report a problem?

Check [GitHub issues](https://github.com/gugumakes/yap/issues) for similar reports. Include your OS, application revision, steps, expected result and what happened. Reproduce with fictitious data. Remove personal amounts, paths, account names and remote URLs before sharing examples.
