<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { BudgetOverviewDto, ResolutionItem, ResolutionPart } from '../../api/types';
  import { sumWireDecimals, subWireDecimals } from '../../lib/decimal';
  import { fmt } from './budgetSeries';
  import {
    proportionalShares,
    setShare,
    chooseEnvelope,
    exchangeRate,
    setPaymentTotal,
  } from './payment';
  import PaymentRateFill from './PaymentRateFill.svelte';
  let {
    item,
    overview,
    parts = $bindable(),
    editing,
    remaining,
  }: {
    item: ResolutionItem;
    overview: BudgetOverviewDto;
    parts: ResolutionPart[];
    editing: boolean;
    remaining: string | null;
  } = $props();
  const envelope = (id: number | null) => overview.envelopes.find((e) => e.id === id);
  const source = $derived(item.payments[0]!);
  const paid = $derived(source.amount.replace(/^-/, ''));
  const currency = $derived(
    item.expenses.every((e) => e.currency === item.expenses[0]?.currency)
      ? item.expenses[0]?.currency
      : null,
  );
  const suggestion = $derived(proportionalShares(item));
  const filled = $derived(parts.every((p) => !!p.paidAmount));
  const assigned = $derived(remaining === null ? null : subWireDecimals(paid, remaining));
  function fill() {
    const clear = filled;
    parts.forEach((p, i) => setShare(p, clear ? null : (suggestion?.[i] ?? null)));
  }
</script>

<table class="num w-full table-fixed text-right" aria-label={t('Payment breakdown')}>
  <thead class="text-note text-ink-muted">
    <tr
      ><th class="w-[40%] text-left">{t('Envelope')}</th><th
        >{t('Expense{0}', currency ? ' (' + currency + ')' : '')}</th
      ><th>{t('Share ({0})', source.currency)}</th></tr
    >
  </thead>
  <tbody>
    {#each parts as p, i (i)}
      {@const leg = item.expenses.find((e) => e.index === p.expenseIndex)}
      {@const name = envelope(p.envelopeId)?.name ?? leg?.account.split(':').at(-1)}
      <tr>
        <th scope="row" class="text-left" title={leg?.account}>
          {#if editing && leg && leg.candidates.length > 1}
            <select
              class="w-full"
              aria-label={t('Envelope for {0}', leg.account)}
              value={p.envelopeId ?? (p.kind === 'unbudgeted' ? 0 : '')}
              onchange={(e) => chooseEnvelope(p, envelope(Number(e.currentTarget.value)))}
            >
              <option value="" disabled>{t('Choose envelope')}</option>
              <option value={0}>{t('Unbudgeted')}</option>
              {#each leg.candidates as id (id)}
                <option value={id}>{envelope(id)?.name} · {envelope(id)?.currency}</option>
              {/each}
            </select>
          {:else}
            <span class="mr-2 inline-block size-[5px] rounded-[1px] bg-warning align-middle"
            ></span>{name}
            {#if p.kind === 'unbudgeted'}<small class="block text-ink-muted"
                >{t('Unbudgeted')}</small
              >{/if}
          {/if}
        </th>
        <td>{fmt(p.expenseAmount, p.expenseCurrency!)}{currency ? '' : ' ' + p.expenseCurrency}</td>
        <td>
          {#if editing}
            <input
              class="num w-full text-right font-bold"
              aria-label={t('{0} share ({1})', name, source.currency)}
              inputmode="decimal"
              placeholder="—"
              value={p.paidAmount ?? ''}
              oninput={(e) => setShare(p, e.currentTarget.value.trim() || null)}
            />
          {:else}
            <strong>{p.paidAmount ? fmt(p.paidAmount, source.currency) : '—'}</strong>
          {/if}
        </td>
      </tr>
      {#if p.targetCurrency && p.targetCurrency !== source.currency && p.targetCurrency !== p.expenseCurrency}
        {@const rate = exchangeRate(p)}
        <tr class="text-note text-ink-muted">
          <td colspan="2">
            {#if rate}1 {source.currency} = {rate} {p.targetCurrency} ·
            {/if}{t('Total ({0})', p.targetCurrency)}
            {#if editing}<PaymentRateFill part={p} />{/if}
          </td>
          <td>
            {#if editing}
              <input
                class="w-full text-right"
                aria-label={name + ' total (' + p.targetCurrency + ')'}
                inputmode="decimal"
                placeholder="—"
                value={p.targetAmount ?? ''}
                oninput={(e) => setPaymentTotal(p, e.currentTarget.value)}
              />
            {:else}{p.targetAmount ? fmt(p.targetAmount, p.targetCurrency) : '—'}{/if}
          </td>
        </tr>
      {/if}
    {/each}
  </tbody>
  <tfoot>
    <tr>
      <th class="text-left">
        {#if editing && (suggestion || filled)}
          <button type="button" class="text-accent hover:underline" onclick={fill}
            >{filled ? t('Clear split') : t('Split by cost')}</button
          >
        {:else}
          {t('Total')}
        {/if}
      </th>
      <td>{currency ? fmt(sumWireDecimals(item.expenses.map((e) => e.amount)), currency) : ''}</td>
      <td>{assigned === null || (!editing && !filled) ? '—' : fmt(assigned, source.currency)}</td>
    </tr>
  </tfoot>
</table>

<style>
  th,
  td {
    padding: 7px 0 7px 12px;
    overflow-wrap: anywhere;
  }
  th:first-child {
    padding-left: 0;
  }
  thead {
    border-bottom: 1px solid var(--border-default);
  }
  tfoot {
    border-top: 3px double var(--border-default);
    font-weight: bold;
  }
  select,
  td input {
    padding: 6px 10px;
    background: var(--bg-slip);
    border: 1px solid var(--border-strong);
    border-radius: 1.5px;
  }
</style>
