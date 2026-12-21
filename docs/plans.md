# Installments, repeats and refunds

In **Transactions**, select a saved transaction and press `r` to open **Posting Actions**. Check which posting you are acting on. A credit card purchase has both a cost and a debt.

## A laptop in 12 installments

1. Record the purchase once. Post +6000 CNY to `Expenses:Electronics` and −6000 CNY to `Liabilities:Card:Unbilled`.
2. Open **Installment** on the **Unbilled** posting. Set the counterparty to `Liabilities:Card:Billed`, choose 12 monthly periods and set the first statement date.
3. Check the schedule. Each month moves 500 from unbilled to billed debt. If the bank charges 10 per period, enter 10 as interest and use `Expenses:Interest`.
4. Verify principal totals 6000, then create the entries. For that interest example, each installment posts +500 Unbilled, +10 Interest and −510 Billed. When paying the bill, reduce Billed against your bank account.

For uneven splits, YAP puts the remainder in the first period. Review that amount and dates near the end of each month.

## Repeat rent

Start with a saved rent transaction. Choose **Repeat**, set the first repeated date to the next due date, and choose a monthly interval. Set the count to 5 for five more payments. Check the preview dates and amounts before creating them. The original plus the five generated records cover six months.

## Partial refunds

Choose **Refund** on the original purchase. For a return of 10 out of 35, verify the refund reduces the original expense by 10 and credits the receiving account by 10. Save with **Save Refund**. The remaining net expense should be 25. If the payment used an envelope, also review the [refund link in Payments](./budgets).
