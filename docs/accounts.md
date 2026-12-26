# Accounts and balances

An account name is a path. In `Expenses:Food:Dining`, the colon puts Dining under Food. Use the same spelling each time so related payments roll up together.

## Choose an account

| Root | Example | Typical increase |
| --- | --- | ---: |
| Assets | `Assets:Cash` | +100 |
| Liabilities | `Liabilities:Card` | −100 |
| Income | `Income:Salary` | −100 |
| Expenses | `Expenses:Dining` | +100 |
| Equity | `Equity:Opening` | −100 |

Type a full account path in a posting row or choose a suggestion. New account paths are declared when you save. Check **Accounts** for accidental variations such as `Assets:Bank` and `Assets:Banks`.

## Enter a starting balance

If you start with 500 CNY in cash, record `Assets:Cash` **+500** and `Equity:Opening` **−500** on your starting date. This keeps existing money out of salary. After a [35 CNY lunch](./transactions), cash should be 465 CNY.

## Check a statement

In **Accounts**, choose the scales icon beside the account or click **Assert EOD** and enter the account name. Enter the statement date, currency and expected end-of-day balance. Use the account's signed balance. A card debt of 200 appears as −200 in the ledger.

An assertion checks the ledger without changing its balance. If the comparison fails, filter by account and check missing payments, duplicate entries and posting dates through that day.

## Read a converted balance

Choose an as-of date and compare the native amounts to the display total. If a price is missing, check the unpriced currencies before relying on the total. Updating quotes affects valuation while the original postings retain their currency.
