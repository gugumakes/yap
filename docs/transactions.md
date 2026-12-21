# Record a payment

Try this in the [sample ledger](./start) or a new workspace. If you are using real cash, [enter your opening balance](./accounts) first.

## Lunch for 35 CNY

1. Open **Transactions** and click **+ New**. Enter the date and type “Lunch” in the memo.
2. Enter the two postings below. Type negative amounts with a minus sign. Set both currency fields to `CNY`.
3. Check for **Balanced** and click **Save Transaction**. Search for “Lunch” with `/` and check that the transaction appears once.

| Account | Amount | Currency |
| --- | ---: | --- |
| `Expenses:Dining` | 35.00 | CNY |
| `Assets:Cash` | -35.00 | CNY |
| **Total** | **0.00** | |

![A sample register with the entry form open at the lower right](../assets/screenshot-create.png)

## Split one receipt

For a 35 CNY receipt with a 30 CNY meal and 5 CNY of groceries, change Dining to 30. Use **Add Row** to enter `Expenses:Groceries` for 5. Keep one cash posting of −35. Use the row's **=** control to balance a remaining amount.

## Salary, transfers and card payments

Each row here represents a separate two-posting transaction in CNY.

| Event | Positive posting | Negative posting |
| --- | --- | --- |
| Salary | `Assets:Bank` 8000 | `Income:Salary` −8000 |
| ATM withdrawal | `Assets:Cash` 200 | `Assets:Bank` −200 |
| Card purchase | `Expenses:Dining` 35 | `Liabilities:Card` −35 |
| Pay card bill | `Liabilities:Card` 35 | `Assets:Bank` −35 |

The purchase already recorded the meal. Paying the card reduces the debt. Entering another expense would count lunch twice.

## Exchange currencies

For a conversion, select **Exchange** and enter the actual outflow and inflow, for example −720 CNY from your yuan account and +100 USD to your dollar account. Check the reference ratio and automatic trading postings before saving. For a USD purchase paid entirely in USD, enter both lines in USD and handle any [CNY budget valuation](./budgets) separately.
