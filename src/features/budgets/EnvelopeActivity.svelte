<script lang="ts">
  import { EMPTY_REGISTER_FILTER, type TransactionDto } from '../../api/types';
  import { t } from '../../lib/i18n/index.svelte';
  import { isNegativeWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import {
    analyzeTransactionForAccount,
    getFlowCounterpartyAccounts,
  } from '../accounts/accountAnalysis';
  import BalancedJournalDrawer from '../accounts/BalancedJournalDrawer.svelte';
  import StatementCounterpartyCell from '../shared/StatementCounterpartyCell.svelte';
  import StatementDetailCell from '../shared/StatementDetailCell.svelte';
  import StatementPostingRow from '../shared/StatementPostingRow.svelte';
  import StatementTable from '../shared/StatementTable.svelte';
  import {
    fmt,
    groupActivityRows,
    loadActivityTransactions,
    stamp,
    type Movement,
    type Point,
  } from './budgetSeries';

  let {
    rows,
    project,
    dayMap,
    known,
    allowance,
    currency,
    expectedVersion,
    highlight = $bindable(null),
  }: {
    rows: Movement[];
    project: string | null;
    dayMap: Map<string, Point>;
    known: boolean;
    allowance: (point: Point) => string;
    currency: string;
    expectedVersion: number;
    highlight: string | null;
  } = $props();

  const groups = $derived(groupActivityRows(rows));
  const money = (amount: string | null) => fmt(amount, currency);
  let transactions = $state.raw<Map<number, TransactionDto> | null>(null);
  let expanded = $state.raw<Movement | null>(null);
  let error = $state('');

  $effect(() => {
    const task = new AbortController();
    transactions = null;
    error = '';
    expanded = null;
    loadActivityTransactions(ledger.api, rows, expectedVersion, task.signal)
      .then((result) => {
        if (!task.signal.aborted) transactions = result;
      })
      .catch((reason) => {
        if (!task.signal.aborted) error = String(reason);
      });
    return () => task.abort();
  });

  function openLink(link: string) {
    void ledger.drillToTransactions({ ...EMPTY_REGISTER_FILTER, link });
  }
</script>

{#if error}
  <p role="alert" class="py-2 text-negative">{error}</p>
{/if}
<div class="overflow-auto">
  <StatementTable label={t('Activity')} class="min-w-[784px] bg-paper">
    {#snippet header()}
      <th scope="col" class="w-[106px] whitespace-nowrap py-2 pl-4 pr-2">{t('Date')}</th>
      <th scope="col" class="px-2.5 py-2">{t('Payee & Detail')}</th>
      <th scope="col" class="w-[130px] px-2.5 py-2">{t('Paid From')}</th>
      <th scope="col" class="w-[110px] px-2.5 py-2 text-right">{t('Amount')}</th>
      <th scope="col" class="w-[126px] px-2.5 py-2 text-right">{t('Spent to date')}</th>
      <th scope="col" class="w-[116px] py-2 pl-2.5 pr-4 text-right">{t('Available')}</th>
    {/snippet}
    {#snippet children()}
      {#each groups as row (row)}
        {@const point = dayMap.get(row.date)!}
        {@const id = row.transactionId}
        {@const tx = id ? transactions?.get(id) : undefined}
        {@const grouped = row.lines.length > 1}
        {@const analyzed = tx
          ? analyzeTransactionForAccount(tx, row.indices.size ? row.indices : row.name)
          : null}
        {@const isExpandable = !!analyzed && (analyzed.topology !== 'simple-1-1' || grouped)}
        {@const isExpanded = expanded === row}
        {@const counterparties = row.paymentAccounts.length
          ? row.paymentAccounts
          : analyzed
            ? getFlowCounterpartyAccounts(analyzed, 'expenses')
            : []}
        {#snippet viewTransaction(name: string)}
          {#if id}
            <button
              type="button"
              title={t('View transaction →')}
              class="mt-0.5 block max-w-full text-left text-caption text-ink-secondary hover:text-accent hover:underline [overflow-wrap:anywhere]"
              onclick={(e) => {
                e.stopPropagation();
                void ledger.openBudgetTransaction(id);
              }}>{name}</button
            >
          {:else}
            {name}
          {/if}
        {/snippet}
        {#snippet singleAccount()}
          {@render viewTransaction(row.name)}
        {/snippet}
        <tr
          data-posting-count={row.lines.length}
          data-selected-group={grouped && isExpanded ? 'start' : undefined}
          class:border-none={grouped}
          data-statement-row="transaction"
          data-transaction-id={id}
          data-topology={analyzed?.topology}
          class="group {isExpanded
            ? grouped
              ? 'bg-surface-selected'
              : 'bg-surface-selected outline outline-1 -outline-offset-1 outline-accent'
            : 'hover:bg-surface-hover/60'}"
          class:cursor-pointer={isExpandable}
          onpointerenter={() => (highlight = row.date)}
          onpointerleave={() => (highlight = null)}
          onclick={() => {
            if (isExpandable) expanded = isExpanded ? null : row;
          }}
        >
          <td
            class="num whitespace-nowrap py-2 pl-4 pr-2.5 align-top text-note text-ink-secondary"
            title={stamp(row.date, true)}
          >
            <div class="flex items-center gap-1.5">
              <span>{row.date}</span>
              {#if tx?.status === 'pending'}
                <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-warning" title={t('Pending')}
                ></span>
              {/if}
            </div>
          </td>
          {#if tx && analyzed}
            <StatementDetailCell
              {tx}
              selfPostings={analyzed.selfPostings}
              accountName={row.name}
              {grouped}
              {isExpandable}
              {isExpanded}
              hideProject={project}
              showExpression={false}
              wrapText
              detail={grouped ? undefined : singleAccount}
              onLink={openLink}
            />
          {:else}
            <td class="px-2.5 py-2 align-top">
              {#if !transactions && !error}
                <span class="text-note text-ink-muted">{t('Loading activity…')}</span>
              {:else if grouped}
                <span class="font-medium text-ink">{t('Journal Entry')}</span>
              {/if}
              {#if !grouped}
                {@render singleAccount()}
              {/if}
            </td>
          {/if}
          <StatementCounterpartyCell {counterparties} />
          <td
            class="num whitespace-nowrap px-2.5 py-2 text-right align-top {row.pending
              ? 'text-note text-ink-muted'
              : isNegativeWire(row.amount)
                ? 'font-bold text-positive'
                : 'font-bold text-ink'}"
          >
            {money(row.pending ? null : row.amount)}
            {#if grouped}
              <div class="mt-0.5 text-caption font-normal text-ink-muted">
                {t('{0} postings', row.lines.length)}
              </div>
            {/if}
          </td>
          <td class="num whitespace-nowrap px-2.5 py-2 text-right align-top font-bold text-ink">
            {money(point.values[0])}
          </td>
          <td
            class="num whitespace-nowrap py-2 pl-2.5 pr-4 text-right align-top {known
              ? 'font-bold text-ink'
              : 'text-note text-ink-muted'}"
          >
            {money(known ? allowance(point) : null)}
          </td>
        </tr>
        {#if grouped}
          {#each row.lines as line, index (line)}
            {@const posting =
              line.expenseIndex === undefined
                ? undefined
                : analyzed?.visiblePostings[line.expenseIndex]}
            <StatementPostingRow
              data-activity-posting={line.expenseIndex}
              {posting}
              transactionTags={tx?.tags ?? []}
              selected={isExpanded}
              last={index === row.lines.length - 1}
              amount={money(line.pending ? null : line.amount)}
              tone={!line.pending && isNegativeWire(line.amount) ? 'positive' : undefined}
              onpointerenter={() => (highlight = row.date)}
              onpointerleave={() => (highlight = null)}
              onclick={isExpandable
                ? () => {
                    expanded = isExpanded ? null : row;
                  }
                : undefined}
            >
              {@render viewTransaction(line.name)}
            </StatementPostingRow>
          {/each}
        {/if}
        {#if tx && analyzed && isExpanded}
          <BalancedJournalDrawer
            {tx}
            {analyzed}
            colSpan={6}
            knownOwners={ledger.knownOwners}
            ownerEmojis={ledger.ownerEmojis}
          />
        {/if}
      {/each}
    {/snippet}
  </StatementTable>
</div>
