# Meet YAP

YAP (Yet Another Penny) is a desktop app for keeping a personal ledger. You can record a coffee in Tokyo, pay your credit card in dollars and track a travel budget in yuan. Each posting keeps its original currency.

## Two sides of a payment

For a 35 CNY lunch, your cash falls by 35 and your dining expense rises by 35. These two lines are **postings**. Together they form one transaction. YAP checks that the postings sum to zero in each currency before saving.

Start with [your first payment](./transactions). When you need to answer “How much can I still spend?”, set aside money in [budget envelopes](./budgets).

## What stays on your computer?

The desktop app works offline. It writes one text file per month in a folder you control. A text editor can read those files, so protect the folder and any copies as you would a bank statement.

- A manual exchange-rate update sends your display currency code to the quote service. Your transaction details stay local.
- If you enable [remote Git sync](./workspace), the remote receives ledger data and its history. Use a private repository you control.
- The browser demo uses sample data in memory. Reloading discards your changes.

## Choose a language

Open the workspace menu in the upper left and select **Language**. Choose English, 简体中文 or the system language. This choice follows you across workspaces on this device. Account names and notes keep the text you entered.
