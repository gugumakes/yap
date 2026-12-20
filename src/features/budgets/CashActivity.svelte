<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { BudgetCashFlowRequest } from '../../api/types';
  import { ledger } from '../../state/ledger.svelte';
  import {
    fmt,
    stamp,
    loadCashActivity,
    type CashActivityPage,
    type Movement,
  } from './budgetSeries';

  let {
    currency,
    asOfDate,
    expectedVersion,
    horizon,
    activity,
    highlight = $bindable(null),
  }: BudgetCashFlowRequest & {
    currency: string;
    activity: Movement[];
    highlight?: string | null;
  } = $props();

  const names = $derived([t('Inflow'), t('Assigned'), t('Outflow')]);
  const colors = ['var(--semantic-positive)', 'var(--accent-primary)', 'var(--spent-ink)'];
  const limit = 100;
  let page = $state.raw({ offset: 0 });
  let data = $state.raw<CashActivityPage | null>(null);
  let total = $state(0);
  let error = $state('');
  let start: HTMLDivElement;

  $effect(() => {
    const task = new AbortController();
    const input = { currency, asOfDate, expectedVersion, horizon, offset: page.offset, limit };
    data = null;
    error = '';
    loadCashActivity(ledger.api, input, activity, task.signal)
      .then((result) => {
        if (!task.signal.aborted) {
          data = result;
          total = result.total;
        }
      })
      .catch((e) => {
        if (!task.signal.aborted) error = String(e);
      });
    return () => task.abort();
  });

  function go(offset: number) {
    start.scrollIntoView({ block: 'start' });
    highlight = null;
    page = { offset };
  }
</script>

<div bind:this={start}>
  {#if total > limit}
    <nav aria-label={t('Cash activity pages')}>
      <button disabled={page.offset === 0} onclick={() => go(page.offset - limit)}
        >{t('Previous')}</button
      >
      <span aria-live="polite"
        >{t('{0}–{1} of {2}', page.offset + 1, Math.min(page.offset + limit, total), total)}</span
      >
      <button disabled={page.offset + limit >= total} onclick={() => go(page.offset + limit)}
        >{t('Next')}</button
      >
    </nav>
  {/if}
  {#if error}
    <p role="alert">{error}</p>
    <button onclick={() => go(page.offset)}>{t('Retry')}</button>
  {:else if data}
    {#each data.rows as row, i}
      {@const future = row.date > asOfDate}
      {#if i === 0 || data.rows[i - 1]!.date > asOfDate !== future}
        <h3>{future ? t('Upcoming') : t('Posted')}</h3>
      {/if}
      <div
        class="move"
        role="group"
        onpointerenter={() => (highlight = row.date)}
        onpointerleave={() => (highlight = null)}
      >
        <span>{stamp(row.date)}</span><span>{row.name}</span>
        <span style:color={colors[row.series]}
          >{fmt(row.amount, currency)}<br />{names[row.series]}</span
        >
      </div>
    {:else}
      <p>{t('No activity in this range.')}</p>
    {/each}
  {:else}
    <p role="status">{t('Loading activity…')}</p>
  {/if}
</div>

<style>
  nav {
    position: sticky;
    top: 0;
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    background: var(--bg-slip);
    border-bottom: 1px solid var(--border-default);
    font-size: 12px;
    padding: 6px 0;
  }
  button {
    color: var(--accent-primary);
    font-weight: bold;
    padding: 4px 0;
  }
  button:disabled {
    color: var(--text-muted);
  }
  button:enabled:hover {
    text-decoration: underline;
  }
  p[role='alert'] {
    color: var(--semantic-negative);
  }
  h3 {
    font-weight: bold;
    margin: 12px 0 4px;
  }
  .move {
    display: grid;
    grid-template-columns: 55px 1fr auto;
    gap: 8px;
    border-top: 1px dashed var(--border-default);
    padding: 8px 0;
    overflow-wrap: anywhere;
  }
  .move:hover {
    background: var(--bg-paper);
  }
  .move span:last-child {
    text-align: right;
  }
</style>
