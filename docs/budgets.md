# Envelope budgets

An envelope sets money aside for a purpose. A target is your plan. The reserved amount shows what remains funded. Moving funds between envelopes leaves your bank balance unchanged.

## Set up a monthly food envelope

1. In **Budgets → Budget settings**, choose a start date and include the cash, checking and card accounts used for everyday payments. Earlier transactions contribute to opening balances. Leave long-term investments outside this group if transfers there should count as saving.
2. Choose **New envelope**. Name it Food, set the currency to CNY, select a one-month cycle, and choose a starting date. Set the target to 1000.
3. Under **Categories**, match `Expenses:Dining`. For nested food accounts use their common prefix, such as `Expenses:Food`. Keep payment accounts out of this list.
4. Use **Allocate** to fund it manually, or enable **Autoallocate**. Check the evaluation date when comparing balances.

## Funding and shortfalls

Automatic funding tops up toward the target once at period opening, subject to available funds in that currency. If 200 remains toward a target of 1000, the gap is 800. With only 600 available, check the 200 shortfall on the dashboard. Move funds from another envelope in that currency or allocate more when money arrives.

Manual adjustments apply after automatic funding. Switching to **Total** removes automatic rules and recalculates historical funding. Back up the workspace before changing a long-running plan.

## Settle a USD payment against a CNY budget

Suppose a 10 USD meal came from a USD account and the CNY envelope has 100 reserved.

1. Record the meal in USD, then find it in **Budgets → Payments**. Check whether it was already settled.
2. If the payment needs a value, choose the Food envelope and select **Use current rate** under **Total**. This uses the latest rate saved in your ledger as of today. At 7.20 CNY per USD the total is 72 CNY. Check the quote date and enter the actual cost from your statement when available.
3. For a shared purchase, use **Split payment** and add portions. Check that the shares cover the payment and that each envelope shows the correct currency.
4. Review the preview before confirming. If the entire 72 comes from Food, the remaining reserve should be 28 CNY. The original cash outflow is still 10 USD.

## Refunds and revisions

In **Payments**, use **Link refund** to choose the original payment. Review how the reversal affects each portion before confirming. After editing the original transaction, revisit any items marked for review. Earlier confirmations can be suspended.

::: warning Upgrading an old ledger
Back up the entire workspace first. YAP rejects the former `rollover` field and does not migrate it automatically. Envelopes without `auto_allocate_rules` default to manual funding. Keep [settlement files](./files) with the ledger to preserve split and refund history.
:::
