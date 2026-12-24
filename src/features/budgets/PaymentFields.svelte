<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { BudgetOverviewDto, ResolutionItem, ResolutionPart } from '../../api/types';
  import { isNegativeWire, isZeroWire } from '../../lib/decimal';
  import { pricePart, excludedPart } from '../../lib/ledger/budgetSettlement';
  import { exchangeRate, remainder, chooseEnvelope, setPaymentTotal } from './payment';
  import PaymentRateFill from './PaymentRateFill.svelte';
  import { fmt } from './budgetSeries';
  let {
    item,
    overview,
    parts = $bindable(),
    originals,
    loadingSources,
    moreSources,
    loadMore,
    advanced,
  }: {
    item: ResolutionItem;
    overview: BudgetOverviewDto;
    parts: ResolutionPart[];
    originals: ResolutionItem[];
    loadingSources: boolean;
    moreSources: boolean;
    loadMore: () => void;
    advanced: boolean;
  } = $props();
  const envelope = (id: number | null) => overview.envelopes.find((e) => e.id === id);
  function linked(a: ResolutionItem, b: ResolutionItem) {
    const links = new Set(
      [...a.payments, ...a.expenses].flatMap((e) => e.links).filter((l) => l.startsWith('rf-')),
    );
    return [...b.payments, ...b.expenses].some((e) => e.links.some((l) => links.has(l)));
  }
  function choosePayment(p: ResolutionPart, value: string) {
    const leg = item.payments.find((l) => String(l.index) === value);
    if (!leg) return;
    p.paymentIndex = leg.index;
    p.paidCurrency = leg.currency;
    p.paidAmount = leg.amount.replace(/^-/, '');
    pricePart(p);
  }
  function linkRefund(p: ResolutionPart, key: string) {
    if (!key) {
      p.kind = 'inflow';
      p.originalPartId = null;
      p.originalTransactionId = null;
      p.reversedPaidAmount = null;
      p.targetCurrency = null;
      p.envelopeId = null;
      p.targetAmount = null;
      p.valueSource = 'pending';
      return;
    }
    const [id, index] = key.split('/').map(Number);
    const item = originals.find((i) => i.transactionId === id)!;
    const src = item.parts[index!]!;
    p.kind = 'refund';
    p.originalTransactionId = item.transactionId;
    p.originalPartId = src.id;
    p.reversedPaidAmount = src.paidCurrency === p.paidCurrency ? p.paidAmount : null;
    p.targetCurrency = src.targetCurrency;
    p.envelopeId = src.envelopeId;
    p.targetAmount =
      src.targetCurrency === p.expenseCurrency
        ? p.expenseAmount
        : src.targetCurrency === src.paidCurrency
          ? p.reversedPaidAmount
          : null;
    p.valueSource = p.targetAmount ? 'manual' : 'pending';
  }
</script>

{#if advanced}
  <div class="mb-3 border-b border-dashed border-border pb-3">
    {#each [...item.payments, ...item.expenses] as leg (leg.index)}
      {@const pay = item.payments.includes(leg)}
      {@const diff = remainder(parts, pay, leg.index, leg.amount)}
      <div class="flex flex-wrap justify-between gap-1">
        <span>{leg.account}</span>
        <span class="num"
          >{fmt(leg.amount, leg.currency)}
          {leg.currency}
          {#if diff === null || !isZeroWire(diff)}
            <strong class="text-negative">
              · {diff === null ? t('Invalid') : t('{0} left', fmt(diff, leg.currency))}</strong
            >
            {#if pay && diff && !isNegativeWire(diff)}
              <button
                type="button"
                class="text-accent"
                onclick={() => parts.push(excludedPart(leg, diff))}>{t('Exclude transfer')}</button
              >
            {/if}
          {/if}
        </span>
      </div>
    {/each}
  </div>
{/if}
{#each parts as p, i (i)}
  {@const expense = item.expenses.find((e) => e.index === p.expenseIndex)}
  {@const refund = p.kind === 'refund' || p.kind === 'inflow'}
  <fieldset class="min-w-0 space-y-2 py-2">
    {#if advanced}
      <legend class="font-bold">{expense?.account ?? t('Transfer')} · {i + 1}</legend>
    {:else if parts.length > 1 && expense}
      <legend class="num font-bold" title={expense.account}
        >{expense.account.split(':').at(-1)} · {fmt(expense.amount, expense.currency)}
        {expense.currency}</legend
      >
    {/if}
    {#if p.kind === 'excluded'}
      <span class="num">{t('{0} {1} excluded from spending', p.paidAmount, p.paidCurrency)}</span>
    {:else}
      {#if advanced}
        <div class="grid grid-cols-[minmax(0,1.5fr)_1fr_1fr] gap-2">
          <label
            >{t('Payment')}<select
              value={p.paymentIndex ?? ''}
              onchange={(e) => choosePayment(p, e.currentTarget.value)}
            >
              <option value="" disabled>{t('Choose source')}</option>
              {#each item.payments as l (l.index)}<option value={l.index}
                  >{l.account} · {l.currency}</option
                >{/each}
            </select></label
          >
          <label
            >{t('Paid {0}', p.paidCurrency ?? '')}<input
              inputmode="decimal"
              value={p.paidAmount ?? ''}
              oninput={(e) => {
                p.paidAmount = e.currentTarget.value || null;
                pricePart(p);
              }}
            /></label
          >
          <label
            >{t('Expense {0}', p.expenseCurrency ?? '')}<input
              inputmode="decimal"
              value={p.expenseAmount ?? ''}
              oninput={(e) => {
                p.expenseAmount = e.currentTarget.value || null;
                pricePart(p);
              }}
            /></label
          >
        </div>
      {/if}
      <div class="flex flex-wrap items-start gap-x-5 gap-y-2">
        {#if refund}
          {#if loadingSources}{t('Loading original payments…')}{:else if moreSources}
            <button type="button" class="underline" onclick={() => loadMore()}
              >{t('Load earlier payments')}</button
            >
          {/if}
          <label
            >{t('Original payment')}
            <select onchange={(e) => linkRefund(p, e.currentTarget.value)}>
              <option value="" disabled selected={p.kind === 'refund' && !p.originalTransactionId}
                >{t('Choose payment')}</option
              >
              <option value="" selected={p.kind === 'inflow'}>{t('Independent inflow')}</option>
              {#each originals.filter((o) => o.date <= item.date && o.transactionId !== item.transactionId) as o (o.transactionId)}
                {#each o.parts as src, j (j)}
                  {#if src.kind === 'expense' && src.envelopeId && src.paidAmount && (src.id || o.parts.length === 1)}
                    <option
                      value={o.transactionId + '/' + j}
                      selected={p.originalTransactionId === o.transactionId &&
                        p.originalPartId === src.id}
                      >{linked(item, o) ? t('Linked · ') : ''}{o.date} · {envelope(src.envelopeId)
                        ?.name} · {src.paidAmount}
                      {src.paidCurrency} · #{o.transactionId}/{j + 1}</option
                    >
                  {/if}
                {/each}
              {/each}
            </select>
          </label>
          {#if p.originalTransactionId}<label
              >{t('Reverse original payment')}<input
                class="num"
                bind:value={p.reversedPaidAmount}
              /></label
            >{/if}
        {:else}
          <label
            >{t('Envelope')}<select
              value={p.envelopeId ?? 0}
              onchange={(e) => chooseEnvelope(p, envelope(Number(e.currentTarget.value)))}
            >
              <option value={0}>{t('Unbudgeted')}</option>
              {#each expense?.candidates ?? [] as id (id)}<option value={id}
                  >{envelope(id)?.name} · {envelope(id)?.currency}</option
                >{/each}
            </select></label
          >
        {/if}
        {#if p.targetCurrency && (refund || (p.targetCurrency !== p.paidCurrency && p.targetCurrency !== p.expenseCurrency))}
          {@const rate = exchangeRate(p)}
          <div class="total">
            <label
              >{t('Total ({0})', p.targetCurrency)}
              <input
                class="num font-bold"
                data-testid="settlement-target-amount"
                inputmode="decimal"
                placeholder="—"
                value={p.targetAmount ?? ''}
                oninput={(e) => setPaymentTotal(p, e.currentTarget.value)}
              />
            </label>
            {#if !refund}<PaymentRateFill part={p} />{/if}
            {#if rate && !refund}<output class="num mt-1 block text-right text-note text-ink-muted"
                >1 {p.paidCurrency} = {rate} {p.targetCurrency}</output
              >{/if}
          </div>
        {:else if p.targetCurrency && p.targetAmount && (parts.length === 1 || p.targetCurrency !== p.expenseCurrency)}
          <div class="total text-ink-muted">
            {t('Amount ({0})', p.targetCurrency)}<strong class="num mt-1 block py-2 text-ink"
              >{fmt(p.targetAmount, p.targetCurrency)}</strong
            >
          </div>
        {/if}
      </div>
      {#if advanced}
        <button
          type="button"
          class="font-bold text-accent"
          onclick={() =>
            parts.push({
              ...p,
              id: null,
              paidAmount: null,
              expenseAmount: null,
              targetAmount: null,
              settled: false,
            })}>{t('+ Add portion')}</button
        >
      {/if}
    {/if}
    {#if advanced && parts.length > 1}<button
        type="button"
        class="ml-3 text-negative"
        onclick={() => parts.splice(i, 1)}>{t('Remove')}</button
      >{/if}
  </fieldset>
{/each}

<style>
  label,
  .total {
    flex: 1 1 50%;
    min-width: 0;
    color: var(--text-muted);
    font-size: var(--text-note);
    overflow-wrap: anywhere;
  }
  .total {
    flex-basis: 38%;
  }
  select,
  input {
    display: block;
    margin-top: 4px;
    width: 100%;
    min-width: 0;
    padding: 7px 10px;
    border: 1px solid var(--border-strong);
    background: var(--bg-slip);
    border-radius: 1.5px;
    color: var(--text-primary);
    font-size: var(--text-compact);
  }
  fieldset + fieldset {
    margin-top: 12px;
    border-top: 1px dashed var(--border-default);
  }
</style>
