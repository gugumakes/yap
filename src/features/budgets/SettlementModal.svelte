<script lang="ts">
  import { t, systemLabel } from '../../lib/i18n/index.svelte';
  import { onMount } from 'svelte';
  import type {
    BudgetOverviewDto,
    BudgetPreview,
    ResolutionFilter,
    ResolutionItem,
    ResolutionPart,
    ResolutionRequest,
  } from '../../api/types';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import { todayIso } from '../../lib/date';
  import { isNegativeWire, subWireDecimals, isZeroWire } from '../../lib/decimal';
  import { paymentPending, pricePart, isSettledExpense } from '../../lib/ledger/budgetSettlement';
  import { ledger } from '../../state/ledger.svelte';

  import { fmt, stamp } from './budgetSeries';
  import { isReceiptSplit, remainder, positiveAmount, exchangeRate } from './payment';
  import PaymentSplit from './PaymentSplit.svelte';
  import PaymentFields from './PaymentFields.svelte';
  import PaymentBalance from './PaymentBalance.svelte';

  let {
    overview,
    filter,
    onClose,
  }: {
    overview: BudgetOverviewDto;
    filter: Omit<ResolutionFilter, 'asOfDate'>;
    onClose: () => void;
  } = $props();
  let items = $state.raw<ResolutionItem[]>([]);
  let originals = $state.raw<ResolutionItem[]>([]);
  let memos = $state.raw<Record<number, string>>({});
  function paymentTitle(item: ResolutionItem) {
    return (
      memos[item.transactionId]?.trim() ||
      item.expenses[0]?.account.split(':').at(-1) ||
      '#' + item.transactionId
    );
  }
  let total = $state(0);
  let offset = $state(0);
  let selected = $state.raw<ResolutionItem | null>(null);
  let parts = $state<ResolutionPart[]>([]);
  let effectiveDate = $state(todayIso());
  let error = $state('');
  let loading = $state(true);
  let saving = $state(false);
  let preview = $state.raw<BudgetPreview | null>(null);
  let request = $state.raw<ResolutionRequest | null>(null);
  let generation = 0;
  const envelope = (id: number | null) => overview.envelopes.find((e) => e.id === id);
  const focus = $derived(envelope(filter.envelopeId ?? null));
  const locked = $derived(
    ledger.isMutationsLocked || ledger.budgetSnapshotStale || ledger.budgetLoading || saving,
  );
  let mode = $state<'detail' | 'edit' | 'review'>('detail');
  let tab = $state<'All' | 'Pending' | 'Settled'>('All');
  let counts = $state({ All: 0, Pending: 0, Settled: 0 });
  let advanced = $state(false);
  let list: HTMLDivElement;
  let detail: HTMLElement;
  $effect(() => {
    if (selected && mode && detail) detail.scrollTop = 0;
  });
  const source = $derived(selected?.payments[0]);
  const split = $derived(selected && isReceiptSplit(selected) && !advanced);
  const remaining = $derived(source ? remainder(parts, true, source.index, source.amount) : null);
  const pending = $derived(selected && paymentPending(selected));
  const autoSettled = $derived(
    selected &&
      !pending &&
      !selected.history.length &&
      selected.statuses.some((status) => status === 'direct' || status === 'settled'),
  );
  const canEdit = $derived(selected?.sourceHash && selected.parts.length && !autoSettled);
  const canReview = $derived(
    selected &&
      canEdit &&
      parts.length &&
      !locked &&
      parts.every(
        (p) =>
          (p.paymentIndex === null ? !p.paidAmount : positiveAmount(p.paidAmount)) &&
          (p.expenseIndex === null ? !p.expenseAmount : positiveAmount(p.expenseAmount)) &&
          (p.kind !== 'expense' || (p.envelopeId && positiveAmount(p.targetAmount))) &&
          (p.kind !== 'refund' ||
            (p.originalTransactionId && positiveAmount(p.reversedPaidAmount))) &&
          (!p.targetAmount || positiveAmount(p.targetAmount)),
      ) &&
      [true, false].every((pay) =>
        (pay ? selected!.payments : selected!.expenses).every((l) => {
          const diff = remainder(parts, pay, l.index, l.amount);
          return diff !== null && isZeroWire(diff);
        }),
      ),
  );
  const stampText = $derived.by(() => {
    if (!selected || pending) return '';
    if (selected.statuses.includes('refund')) return t('Refund');
    if (selected.statuses.includes('refunded')) return t('Refunded');
    if (selected.statuses.every((s) => s === 'unbudgeted')) return t('Unbudgeted');
    return autoSettled ? t('Auto-settled') : t('Settled');
  });
  function edit(item: ResolutionItem) {
    if (!canEdit) return;
    mode = 'edit';
    if (isReceiptSplit(item)) {
      const pay = item.payments[0]!;
      for (const p of parts) {
        p.paymentIndex = pay.index;
        p.paidCurrency = pay.currency;
        pricePart(p);
      }
    } else if (
      item.payments.length === 1 &&
      parts.length === 1 &&
      parts[0]!.paymentIndex === null
    ) {
      const p = parts[0]!,
        pay = item.payments[0]!;
      p.paymentIndex = pay.index;
      p.paidCurrency = pay.currency;
      p.paidAmount = pay.amount.replace(/^-/, '');
      pricePart(p);
    }
    if (
      item.parts.some((p) => p.kind === 'refund' || p.kind === 'inflow') &&
      !originals.length &&
      !loadingSources
    )
      void loadSources(item, 0);
  }
  function review() {
    if (mode === 'edit' && canReview) mode = 'review';
  }
  function close() {
    if (saving) return;
    if (selected && mode === 'review') {
      error = '';
      mode = 'edit';
    } else if (selected && mode === 'edit') select(selected, false);
    else onClose();
  }
  let sourceGen = 0;
  let moreSources = $state(false);
  let loadingSources = $state(false);
  async function loadSources(item: ResolutionItem, start: number) {
    const gen = ++sourceGen;
    loadingSources = true;
    try {
      const page = await ledger.budgetPayments({
        asOfDate: overview.asOfDate,
        refundFor: item.transactionId,
        offset: start,
        limit: 100,
      });
      if (gen !== sourceGen) return;
      originals = [...originals, ...page.items];
      moreSources = originals.length < page.total;
    } catch (e) {
      if (gen === sourceGen) error = String(e);
    } finally {
      if (gen === sourceGen) loadingSources = false;
    }
  }
  function select(item: ResolutionItem, openQueue = true) {
    sourceGen++;
    originals = [];
    moreSources = false;
    loadingSources = false;
    selected = item;
    error = '';
    preview = null;
    request = null;
    parts = structuredClone(item.parts);
    effectiveDate = todayIso();
    mode = 'detail';
    advanced =
      !isReceiptSplit(item) &&
      (item.payments.length !== 1 ||
        item.parts.length !== item.expenses.length ||
        item.parts.some((p) => p.kind === 'excluded' || (item.parts.length > 1 && !p.paidAmount)));
    if (openQueue && filter.status && item.sourceHash && !isReceiptSplit(item)) edit(item);
  }
  async function load(start: number) {
    sourceGen++;
    const gen = ++generation;
    loading = true;
    error = '';
    selected = null;
    try {
      const page = await ledger.budgetPayments({
        ...filter,
        pending: tab === 'All' ? undefined : tab === 'Pending',
        asOfDate: overview.asOfDate,
        offset: start,
        limit: 50,
      });
      if (gen !== generation) return;
      offset = start;
      items = page.items;
      memos = page.memos;
      total = page.total;
      counts = {
        All: page.matchedTotal,
        Pending: page.pendingCount,
        Settled: page.matchedTotal - page.pendingCount,
      };
      list.scrollTop = 0;
      if (items[0]) select(items[0]);
    } catch (e) {
      if (gen === generation) error = String(e);
    } finally {
      if (gen === generation) loading = false;
    }
  }
  onMount(() => {
    const previous = document.activeElement;
    void load(0);
    return () => {
      sourceGen++;
      generation++;
      ledger.cancelSettlement();
      if (previous instanceof HTMLElement) previous.focus();
    };
  });
  $effect(() => {
    const item = selected;
    const current = $state.snapshot(parts);
    const date = effectiveDate;
    const snapshot = overview;
    const sources = originals;
    preview = null;
    request = null;
    if (!item || mode !== 'review' || !canReview || !item.sourceHash || saving) return;
    error = '';
    const changes: ResolutionRequest['changes'] = [];
    for (const p of current) {
      p.settled = isSettledExpense(p);
      if (p.kind === 'refund' && !p.originalPartId && p.originalTransactionId) {
        const original = sources.find((i) => i.transactionId === p.originalTransactionId);
        if (original && !changes.some((c) => c.transactionId === original.transactionId))
          changes.push({
            transactionId: original.transactionId,
            sourceHash: original.sourceHash,
            parts: original.parts,
            effectiveDate: original.date,
          });
      }
    }
    changes.push({
      transactionId: item.transactionId,
      sourceHash: item.sourceHash,
      effectiveDate: date,
      parts: current,
    });
    const input = {
      asOfDate: snapshot.asOfDate,
      expectedVersion: snapshot.snapshotVersion,
      changes,
    };
    let active = true;
    const timer = setTimeout(() => {
      void ledger
        .previewSettlement(input)
        .then((result) => {
          if (active) {
            preview = result;
            request = input;
          }
        })
        .catch((e) => {
          if (active) error = String(e);
        });
    }, 100);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  });
  async function submit() {
    if (mode !== 'review' || !request || !preview || locked || !canReview) return;
    saving = true;
    if (await ledger.applySettlement(request)) {
      onClose();
      return;
    }
    saving = false;
  }
</script>

<ModalShell
  ariaLabel={t('All payments')}
  testId="settlement-modal"
  maxWidthClass="max-w-[872px]"
  focusDialogOnMount
  onClose={close}
  onSubmit={() => (mode === 'edit' ? review() : void submit())}
>
  <header class="flex items-center justify-between border-b border-border px-5 py-3">
    <h2 class="ink-display text-title">
      {t('All payments{0}', focus ? ' · ' + focus.name : '')}
      {#if filter.status}<span class="text-note text-ink-muted">
          · {filter.status === 'needsValue'
            ? t('Price')
            : filter.status === 'needsSplit'
              ? t('Split or link')
              : t('Review')}</span
        >{/if}
    </h2>
    <button
      type="button"
      aria-label={t('Close payments')}
      class="px-1 text-amount text-ink-secondary"
      disabled={saving}
      onclick={onClose}>×</button
    >
  </header>
  <div class="sheet grid min-h-0 grid-cols-[35%_minmax(0,1fr)] text-compact">
    <nav class="flex min-h-0 flex-col border-r border-border bg-paper" aria-label={t('Payments')}>
      {#if !filter.status}
        <div class="flex flex-wrap justify-between gap-1 p-3 text-note">
          {#each ['All', 'Pending', 'Settled'] as name}
            {@const key = name as keyof typeof counts}
            <button
              type="button"
              class="rounded-[1.5px] px-1.5 py-1.5 {key === tab
                ? 'bg-ink font-bold text-slip'
                : 'text-ink-secondary hover:bg-surface-hover'}"
              aria-pressed={key === tab}
              disabled={saving}
              onclick={() => {
                if (tab !== key) {
                  tab = key;
                  void load(0);
                }
              }}>{t(key)} {counts[key]}</button
            >
          {/each}
        </div>
      {/if}
      <div class="min-h-0 flex-1 overflow-y-auto" bind:this={list}>
        {#if loading}<p class="p-4 text-ink-muted">{t('Loading payments…')}</p>
        {:else if !items.length}<p class="p-4 text-ink-muted">{t('No matching payments.')}</p>
        {:else}
          {#each items as item (item.transactionId)}
            {@const pay = item.payments[0]}
            {@const active = selected === item}
            <button
              type="button"
              class="row {active
                ? 'bg-surface-selected font-bold text-accent'
                : 'hover:bg-surface-hover'}"
              title={paymentTitle(item)}
              disabled={saving}
              aria-current={active}
              onclick={() => {
                if (!active) select(item);
              }}
            >
              <span class="flex items-center gap-1 text-note font-normal text-ink-muted">
                {#if paymentPending(item)}<span class="size-[5px] rounded-[1px] bg-warning"
                    ><span class="sr-only">{t('Pending')}</span></span
                  >{:else}<span class="size-[5px]"></span>{/if}
                {stamp(item.date)}
              </span>
              <span class="truncate text-left">{paymentTitle(item)}</span>
              <strong class="num text-right"
                >{#if pay}{fmt(pay.amount.replace(/^-/, ''), pay.currency)}
                  {pay.currency}{#if item.payments.length > 1}
                    +{item.payments.length - 1}{/if}{:else}—{/if}</strong
              >
            </button>
          {/each}
        {/if}
      </div>
      {#if total > 50}
        <div class="flex justify-between border-t border-border px-3 py-2 text-note">
          <button disabled={!offset || saving || loading} onclick={() => void load(offset - 50)}
            >{t('← Prev')}</button
          >
          <span>{offset + 1}–{Math.min(offset + 50, total)} / {total}</span>
          <button
            disabled={offset + 50 >= total || saving || loading}
            onclick={() => void load(offset + 50)}>{t('Next →')}</button
          >
        </div>
      {/if}
    </nav>
    <section
      class="flex min-h-0 flex-col overflow-auto scroll-pb-20 px-8"
      aria-label={t('Payment details')}
      bind:this={detail}
    >
      {#if selected}
        {@const item = selected}
        {@const first = parts[0]}
        {@const env = envelope(first?.envelopeId ?? null)}
        {@const simple =
          parts.length === 1 &&
          first &&
          env &&
          (first.kind === 'expense' || first.kind === 'refund')}
        {@const refund = first?.kind === 'refund' || first?.kind === 'inflow'}
        <div class="border-b border-dashed border-border py-5">
          <div class="flex items-baseline justify-between gap-4">
            <h3 class="ink-display min-w-0 text-title">{paymentTitle(item)}</h3>
            <time class="shrink-0 text-note text-ink-muted" datetime={item.date}
              >{stamp(item.date, true)}</time
            >
          </div>
          {#each item.payments as pay (pay.index)}
            <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span class="num"
                ><span class="ink-display text-hero leading-none"
                  >{!isNegativeWire(pay.amount) ? '+' : ''}{fmt(
                    pay.amount.replace(/^-/, ''),
                    pay.currency,
                  )}</span
                > <strong class="text-note text-ink-muted">{pay.currency}</strong></span
              >
              <strong class="flex items-center gap-2 text-ink-secondary" title={pay.account}
                ><span
                  class="size-[5px] rounded-[1px] {pay.account.startsWith('Liabilities:')
                    ? 'bg-negative'
                    : 'bg-accent'}"
                ></span>{pay.account.split(':').at(-1) === pay.currency
                  ? pay.account.split(':').slice(-2).join(' · ')
                  : pay.account.split(':').at(-1)}</strong
              >
            </div>
          {/each}
        </div>
        <div class="my-auto py-4">
          {#if item.conflict}<p class="mb-2 text-negative">{systemLabel(item.conflict)}</p>{/if}
          {#if mode === 'detail' && !split}
            {#each item.expenses as leg (leg.index)}
              <div
                class="flex items-baseline justify-between gap-3 py-1"
                data-testid="payment-expense"
              >
                <span class="text-ink-secondary">{leg.account}</span>
                <strong class="num shrink-0">{fmt(leg.amount, leg.currency)} {leg.currency}</strong>
              </div>
            {/each}
          {/if}
          {#if split}
            <PaymentSplit {item} {overview} bind:parts editing={mode === 'edit'} {remaining} />
          {:else if mode === 'edit'}
            <PaymentFields
              {item}
              {overview}
              bind:parts
              {originals}
              {loadingSources}
              {moreSources}
              {advanced}
              loadMore={() => void loadSources(item, originals.length)}
            />
          {:else if mode === 'detail' && !pending && simple && env}
            <div class="mt-5">
              <PaymentBalance {overview} {item} {env} />
            </div>
          {:else}
            {#each parts as p, i (i)}
              {@const leg = item.expenses.find((e) => e.index === p.expenseIndex)}
              {@const rate = exchangeRate(p)}
              {@const amountOnReceipt =
                mode === 'detail' &&
                p.targetCurrency === leg?.currency &&
                p.targetAmount === p.expenseAmount}
              {#if mode !== 'detail' || p.kind === 'excluded' || p.envelopeId}
                <div class="flex flex-wrap items-baseline justify-between gap-2 py-1">
                  <strong
                    >{envelope(p.envelopeId)?.name ??
                      (p.kind === 'excluded'
                        ? t('Transfer')
                        : (leg?.account.split(':').at(-1) ?? t('Unbudgeted')))}</strong
                  >
                  {#if !amountOnReceipt}
                    <span class="num"
                      >{#if p.kind === 'excluded'}{p.paidAmount} {p.paidCurrency}
                      {:else if p.targetCurrency}{p.targetAmount
                          ? fmt(p.targetAmount, p.targetCurrency)
                          : '—'}
                        {p.targetCurrency}
                      {:else if leg}{fmt(p.expenseAmount, leg.currency)} {leg.currency}{/if}</span
                    >
                  {/if}
                </div>
                {#if rate && p.paidCurrency !== p.targetCurrency}<p
                    class="text-right text-note text-ink-muted"
                  >
                    1 {p.paidCurrency} = {rate}
                    {p.targetCurrency}
                  </p>{/if}
              {/if}
            {/each}
          {/if}
          {#if mode === 'review'}
            <label class="mt-3 flex items-center justify-between gap-2 text-note text-ink-muted"
              >{t('Effective')}
              <input
                type="date"
                min={item.history.at(-1)?.date ?? item.date}
                max={todayIso()}
                bind:value={effectiveDate}
                disabled={saving}
              />
            </label>
            {#if preview}
              <div
                data-testid="settlement-preview"
                class="num mt-3 space-y-1 border-t border-dashed border-border pt-3 text-note"
              >
                {#each preview.after.envelopes.filter( (e) => parts.some((p) => p.envelopeId === e.id) ) as e (e.id)}
                  {@const old = preview.before.envelopes.find((b) => b.id === e.id)}
                  {#if old && old.available !== e.available}
                    <div class="flex flex-wrap justify-between">
                      <span>{t('{0} · Available', e.name)}</span><strong
                        >{fmt(old.available, e.currency)} → {fmt(e.available, e.currency)}
                        {e.currency}</strong
                      >
                    </div>
                  {/if}
                {/each}
                {#each preview.after.pools as pool (pool.currency)}
                  {@const old =
                    preview.before.pools.find((b) => b.currency === pool.currency)?.readyToAssign ??
                    '0'}
                  {#if !isZeroWire(subWireDecimals(old, pool.readyToAssign))}
                    <div class="flex flex-wrap justify-between">
                      <span>{t('Ready {0}', pool.currency)}</span><span
                        >{fmt(old, pool.currency)} → {fmt(pool.readyToAssign, pool.currency)}</span
                      >
                    </div>
                  {/if}
                {/each}
              </div>
            {/if}
          {/if}
        </div>
        {#if mode === 'detail' && (item.history.length || focus || Object.values(item.refunded).some((a) => !isZeroWire(a)))}
          <div class="space-y-2 pb-3 text-note">
            {#each item.history as record (record.id)}
              {@const currentSplit = split && !item.conflict && record === item.history.at(-1)}
              <div class="border-t border-border pt-2">
                <strong>{t('Confirmed {0}', stamp(record.date, true))}</strong>
                {#if !currentSplit}
                  {#each record.parts as p (p.id)}
                    <div class="flex flex-wrap justify-between gap-2">
                      <span>{envelope(p.envelopeId)?.name ?? t(p.kind)}</span>
                      <span class="num"
                        >{p.paidAmount}
                        {p.paidCurrency ?? ''}
                        {#if p.targetCurrency && p.targetCurrency !== p.paidCurrency}
                          → {p.targetAmount ?? t('Pending')} {p.targetCurrency}{/if}</span
                      >
                    </div>
                  {/each}
                {/if}
              </div>
            {/each}
            {#each parts as p, i (i)}
              {#if p.id && item.refunded[p.id] && !isZeroWire(item.refunded[p.id]!)}
                <p>{t('Refunded {0} {1}', item.refunded[p.id], p.paidCurrency)}</p>
              {/if}
            {/each}
            {#if focus}
              <table class="num w-full text-right">
                <thead
                  ><tr
                    ><th class="text-left">{focus.name}</th><th>{t('Assigned')}</th><th
                      >{t('Spent')}</th
                    ><th>{t('Available')}</th><th>{t('Unpriced')}</th></tr
                  ></thead
                >
                <tbody
                  >{#each focus.trueBalances as b (b.currency)}
                    <tr
                      ><th class="text-left">{b.currency}</th><td>{b.assigned}</td><td>{b.spent}</td
                      ><td>{b.available}</td><td>{b.overflow}</td></tr
                    >
                  {/each}</tbody
                >
              </table>
            {/if}
          </div>
        {/if}
        {#if error}<p class="pb-2 text-negative" data-testid="settlement-error" role="alert">
            {error}
          </p>{/if}
        <footer
          class="sticky bottom-0 flex flex-wrap items-center justify-end gap-3 border-t border-border bg-slip py-4 font-bold"
        >
          {#if mode === 'edit'}
            {#if split && source}
              <span
                class="num mr-auto text-note"
                aria-live="polite"
                class:text-negative={remaining === null || isNegativeWire(remaining)}
                class:text-positive={remaining !== null && isZeroWire(remaining)}
              >
                {#if remaining === null || parts.some((p) => p.paidAmount && !positiveAmount(p.paidAmount))}{t(
                    'Enter positive shares',
                  )}
                {:else}{fmt(remaining.replace(/^-/, ''), source.currency)}
                  {source.currency}
                  {isNegativeWire(remaining) ? t('over') : t('left')}{/if}
              </span>
            {/if}
            {#if !advanced && item.statuses.includes('needsSplit') && !refund && item.expenses.some((e) => e.currency !== source?.currency) && (!split || (parts.every( (p) => positiveAmount(p.paidAmount) ) && positiveAmount(remaining)))}
              <button
                type="button"
                class="text-note text-accent hover:underline"
                onclick={() => (advanced = true)}>{t('Adjust sources')}</button
              >
            {/if}
            <button type="button" class="secondary" onclick={close}>{t('Cancel')}</button>
            <button
              type="button"
              class="primary"
              data-testid="settlement-review"
              disabled={!canReview}
              onclick={review}>{t('Review')}</button
            >
          {:else if mode === 'review'}
            <button class="mr-auto text-accent" disabled={saving} onclick={close}
              >{split ? t('Edit split') : t('Edit')}</button
            >
            <button
              class="primary"
              data-testid="settlement-confirm"
              disabled={!preview || !request || locked || !canReview}
              onclick={() => void submit()}>{t('Confirm')}</button
            >
          {:else}
            {#if stampText}
              <span
                class="mr-auto rounded-[1.5px] border border-dashed border-positive bg-positive-soft px-2 py-1 text-stamp uppercase tracking-[0.06em] text-positive"
                data-testid={autoSettled ? 'automatic-settlement' : undefined}>{stampText}</span
              >
            {/if}
            {#if item.sourceHash}
              <button
                class="text-accent hover:underline"
                title={t('Transaction #') + item.transactionId}
                onclick={() => {
                  onClose();
                  void ledger.openBudgetTransaction(item.transactionId);
                }}>{t('View transaction →')}</button
              >
            {/if}
            {#if canEdit}
              <button
                class={pending ? 'primary ml-auto' : 'text-accent hover:underline'}
                onclick={() => edit(item)}
              >
                {split
                  ? pending
                    ? t('Split payment')
                    : t('Edit split')
                  : refund
                    ? t('Link refund')
                    : item.statuses.includes('needsValue')
                      ? t('Set total')
                      : t('Edit allocation')}
              </button>
            {/if}
          {/if}
        </footer>
      {:else if error}
        <p class="py-4 text-negative" role="alert">{error}</p>
      {/if}
    </section>
  </div>
</ModalShell>

<style>
  .sheet {
    height: min(398px, calc(90vh - 60px));
  }
  .row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) minmax(0, max-content);
    width: 100%;
    align-items: center;
    gap: 8px;
    min-height: 48px;
    padding: 6px 14px 6px 9px;
    position: relative;
  }
  .row::after {
    content: '';
    position: absolute;
    bottom: 0;
    left: 20px;
    right: 20px;
    border-bottom: 1px solid var(--border-default);
  }
  .row strong {
    max-width: 120px;
    overflow-wrap: anywhere;
  }
  section {
    overflow-wrap: anywhere;
  }
  .primary,
  .secondary {
    min-width: 100px;
    padding: 7px 16px;
    border-radius: 3px;
    border: 1px solid var(--border-default);
  }
  .primary {
    min-width: 120px;
    color: var(--bg-slip);
    background: var(--text-primary);
    border-color: var(--text-primary);
  }
  button:disabled {
    opacity: 0.42;
    cursor: default;
  }
  .primary:hover:not(:disabled) {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
  }
  .secondary:hover {
    background: var(--bg-surface-hover);
  }
  @media (max-width: 760px) {
    .sheet {
      grid-template-columns: 1fr;
      grid-template-rows: minmax(95px, 28%) 1fr;
      height: calc(90vh - 60px);
    }
    section {
      padding-inline: 16px;
    }
    nav {
      border-bottom: 1px solid var(--border-default);
    }
    .row {
      min-height: 36px;
    }
  }
</style>
