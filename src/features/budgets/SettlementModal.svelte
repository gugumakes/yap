<script lang="ts">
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
  import {
    rateAmount,
    pricePart,
    isSettledExpense,
    excludedPart,
  } from '../../lib/ledger/budgetSettlement';
  import { ledger } from '../../state/ledger.svelte';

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
  const autoSettled = $derived(
    selected &&
      !selected.history.length &&
      !selected.conflict &&
      selected.statuses.includes('settled') &&
      selected.statuses.every((s) => s === 'settled' || s === 'direct' || s === 'unbudgeted') &&
      JSON.stringify(parts) === JSON.stringify(selected.parts),
  );
  const labels = {
    direct: 'Direct',
    unbudgeted: 'Unbudgeted',
    needsSplit: 'Split or link',
    needsValue: 'Price required',
    settled: 'Settled',
    needsReview: 'Review',
    refund: 'Refund',
    refunded: 'Refunded',
  };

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
  function select(item: ResolutionItem) {
    sourceGen++;
    originals = [];
    moreSources = false;
    loadingSources = false;
    if (item.parts.some((p) => p.kind === 'refund' || p.kind === 'inflow'))
      void loadSources(item, 0);
    selected = item;
    error = '';
    preview = null;
    request = null;
    parts = structuredClone(item.parts);
    effectiveDate = todayIso();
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
        asOfDate: overview.asOfDate,
        offset: start,
        limit: 50,
      });
      if (gen !== generation) return;
      offset = start;
      items = page.items;
      total = page.total;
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
  function linked(a: ResolutionItem, b: ResolutionItem) {
    const links = new Set(
      [...a.payments, ...a.expenses].flatMap((e) => e.links).filter((l) => l.startsWith('rf-')),
    );
    return [...b.payments, ...b.expenses].some((e) => e.links.some((l) => links.has(l)));
  }
  function choosePayment(p: ResolutionPart, value: string) {
    const leg = selected?.payments.find((l) => String(l.index) === value);
    if (!leg) return;
    p.paymentIndex = leg.index;
    p.paidCurrency = leg.currency;
    p.paidAmount = leg.amount.replace(/^-/, '');
    pricePart(p);
  }
  function chooseEnvelope(p: ResolutionPart, id: number) {
    p.envelopeId = id || null;
    p.targetCurrency = envelope(id)?.currency ?? null;
    p.kind = id ? 'expense' : 'unbudgeted';
    p.targetAmount = null;
    p.valueSource = 'pending';
    p.settled = false;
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
  function useRate(p: ResolutionPart, value: string) {
    try {
      p.targetAmount = rateAmount(p.paidAmount!, value);
      p.valueSource = 'manual';
      error = '';
    } catch (e) {
      p.targetAmount = null;
      p.valueSource = 'pending';
      error = String(e);
    }
  }
  function remainingPaid(p: ResolutionPart, item: ResolutionItem) {
    try {
      return p.id ? subWireDecimals(p.paidAmount || '0', item.refunded[p.id] ?? '0') : p.paidAmount;
    } catch {
      return 'Invalid';
    }
  }
  function remainder(pay: boolean, index: number, amount: string) {
    try {
      return parts
        .filter((p) => (pay ? p.paymentIndex : p.expenseIndex) === index)
        .reduce(
          (n, p) => subWireDecimals(n, (pay ? p.paidAmount : p.expenseAmount) || '0'),
          amount.replace(/^-/, ''),
        )
        .toString();
    } catch {
      return 'Invalid';
    }
  }
  $effect(() => {
    const item = selected;
    const current = $state.snapshot(parts);
    const date = effectiveDate;
    const snapshot = overview;
    const sources = originals;
    preview = null;
    request = null;
    error = '';
    if (!item || !current.length || !item.sourceHash || saving) return;
    if (autoSettled) return;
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
    if (!request || !preview || locked) return;
    saving = true;
    if (await ledger.applySettlement(request)) {
      onClose();
      return;
    }
    saving = false;
  }
</script>

<ModalShell
  ariaLabel="Budget payments"
  testId="settlement-modal"
  maxWidthClass="max-w-5xl"
  focusDialogOnMount
  onClose={() => {
    if (!saving) onClose();
  }}
  onSubmit={() => void submit()}
>
  <header class="flex items-center justify-between border-b border-border px-5 py-3">
    <h2 class="ink-display text-section">
      {focus?.name ?? 'Budget payments'}
      <span class="num text-note text-ink-muted">{overview.asOfDate}</span>
    </h2>
    <button type="button" disabled={saving} onclick={onClose}>Close ×</button>
  </header>
  <div class="overflow-auto p-4 text-note">
    {#if focus}
      <table class="num mb-4 w-full text-right">
        <thead
          ><tr
            ><th class="text-left">Currency</th><th>True assigned</th><th>True spent</th><th
              >True available</th
            ><th>Unpriced</th></tr
          ></thead
        >
        <tbody
          >{#each focus.trueBalances as b (b.currency)}<tr
              ><td class="text-left">{b.currency}</td><td>{b.assigned}</td><td>{b.spent}</td><td
                >{b.available}</td
              ><td>{b.overflow}</td></tr
            >{/each}</tbody
        >
      </table>
    {/if}
    <div class="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
      <nav class="max-h-[55vh] overflow-y-auto border-r border-border pr-2">
        {#if loading}Loading payments…{:else if !items.length}No matching payments.{/if}
        {#each items as item (item.transactionId)}
          <button
            type="button"
            class="mb-1 block w-full border-l-2 p-2 text-left hover:bg-paper {selected === item
              ? 'border-accent bg-paper'
              : 'border-transparent'}"
            onclick={() => select(item)}
          >
            <span class="num text-ink-muted"
              >{item.date} · {[...new Set(item.statuses)].map((s) => labels[s]).join(' / ')}</span
            >
            <strong class="mt-1 block"
              >{item.expenses.map((e) => e.account).join(', ') || '#' + item.transactionId}</strong
            >
            <span class="num"
              >{item.payments.map((p) => p.amount + ' ' + p.currency).join(' · ')}</span
            >
          </button>
        {/each}
        {#if total > 50}<button disabled={!offset} onclick={() => void load(offset - 50)}
            >← Previous</button
          >
          ·
          <button disabled={offset + 50 >= total} onclick={() => void load(offset + 50)}
            >Next →</button
          >{/if}
      </nav>
      <section class="min-w-0 space-y-3">
        {#if selected}
          {@const item = selected}
          <div class="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              class="font-bold text-accent underline"
              onclick={() => {
                onClose();
                void ledger.openBudgetTransaction(item.transactionId);
              }}>Transaction #{item.transactionId} ↗</button
            >
            {#if autoSettled}
              <span class="text-positive" data-testid="automatic-settlement"
                >Automatically settled on {item.date}</span
              >
            {:else}
              <label
                >Effective <input
                  type="date"
                  min={item.date}
                  max={todayIso()}
                  bind:value={effectiveDate}
                /></label
              >
            {/if}
          </div>
          {#if item.conflict}<p class="text-negative">{item.conflict}</p>{/if}
          <div class="space-y-1 border-y border-dashed border-border py-2">
            {#each [...item.payments, ...item.expenses] as leg (leg.index)}
              {@const diff = remainder(item.payments.includes(leg), leg.index, leg.amount)}
              <div class="flex justify-between gap-2">
                <span>{leg.account}</span><span class="num"
                  >{leg.amount}
                  {leg.currency}
                  {#if diff === 'Invalid' || !isZeroWire(diff)}<strong class="text-negative">
                      · remaining {diff}
                      {#if item.payments.includes(leg) && diff !== 'Invalid' && !isNegativeWire(diff)}
                        <button
                          type="button"
                          class="underline"
                          onclick={() => parts.push(excludedPart(leg, diff))}
                          >Exclude transfer</button
                        >
                      {/if}</strong
                    >{/if}</span
                >
              </div>
            {/each}
          </div>
          {#each parts as p, i (i)}
            {@const expense = item.expenses.find((e) => e.index === p.expenseIndex)}
            {@const refund = p.kind === 'refund' || p.kind === 'inflow'}
            <fieldset class="space-y-2 rounded-[2px] border border-border bg-paper p-3">
              <legend class="font-bold">{expense?.account ?? 'Transfer'} · {i + 1}</legend>
              {#if p.kind === 'excluded'}
                <span class="num">{p.paidAmount} {p.paidCurrency} excluded from spending</span>
              {:else}
                <div class="flex flex-wrap items-end gap-2">
                  <label
                    >Payment<select
                      value={p.paymentIndex ?? ''}
                      onchange={(e) => choosePayment(p, e.currentTarget.value)}
                    >
                      <option value="" disabled>Choose source</option>
                      {#each item.payments as l (l.index)}<option value={l.index}
                          >{l.account} · {l.currency}</option
                        >{/each}
                    </select></label
                  >
                  <label
                    >Paid {p.paidCurrency ?? ''}<input
                      class="num w-24"
                      value={p.paidAmount ?? ''}
                      oninput={(e) => {
                        p.paidAmount = e.currentTarget.value;
                        pricePart(p);
                      }}
                    /></label
                  >
                  <label
                    >Expense {p.expenseCurrency ?? ''}<input
                      class="num w-24"
                      value={p.expenseAmount ?? ''}
                      oninput={(e) => {
                        p.expenseAmount = e.currentTarget.value;
                        pricePart(p);
                      }}
                    /></label
                  >
                </div>
                {#if refund}
                  {#if loadingSources}Loading original payments…{:else if moreSources}
                    <button
                      type="button"
                      class="underline"
                      onclick={() => void loadSources(item, originals.length)}
                      >Load earlier payments</button
                    >
                  {/if}
                  <label
                    >Original payment
                    <select onchange={(e) => linkRefund(p, e.currentTarget.value)}>
                      <option
                        value=""
                        disabled
                        selected={p.kind === 'refund' && !p.originalTransactionId}
                        >Choose payment</option
                      >
                      <option value="" selected={p.kind === 'inflow'}>Independent inflow</option>
                      {#each originals.filter((o) => o.date <= item.date && o.transactionId !== item.transactionId) as o (o.transactionId)}
                        {#each o.parts as src, j (j)}
                          {#if src.kind === 'expense' && src.envelopeId && src.paidAmount && (src.id || o.parts.length === 1)}
                            <option
                              value={o.transactionId + '/' + j}
                              selected={p.originalTransactionId === o.transactionId &&
                                p.originalPartId === src.id}
                              >{linked(item, o) ? 'Linked · ' : ''}{o.date} · {envelope(
                                src.envelopeId,
                              )?.name} · {src.paidAmount}
                              {src.paidCurrency} · #{o.transactionId}/{j + 1}</option
                            >
                          {/if}
                        {/each}
                      {/each}
                    </select>
                  </label>
                  {#if p.originalTransactionId}<label
                      >Reverse original payment<input
                        class="num"
                        bind:value={p.reversedPaidAmount}
                      /></label
                    >{/if}
                {:else}
                  <label
                    >Envelope<select
                      value={p.envelopeId ?? 0}
                      onchange={(e) => chooseEnvelope(p, Number(e.currentTarget.value))}
                    >
                      <option value={0}>Unbudgeted</option>
                      {#each expense?.candidates ?? [] as id (id)}<option value={id}
                          >{envelope(id)?.name} · {envelope(id)?.currency}</option
                        >{/each}
                    </select></label
                  >
                {/if}
                {#if p.targetCurrency}
                  {@const known =
                    !refund && (p.valueSource === 'payment' || p.valueSource === 'expense')}
                  <div class="flex flex-wrap items-end gap-2">
                    <label
                      >Target {p.targetCurrency} · {p.valueSource}
                      <input
                        data-testid="settlement-target-amount"
                        class="num w-32"
                        readonly={known}
                        value={p.targetAmount ?? ''}
                        oninput={(e) => {
                          p.targetAmount = e.currentTarget.value || null;
                          p.valueSource = p.targetAmount ? 'manual' : 'pending';
                        }}
                      />
                    </label>
                    {#if !known && !refund && p.paidCurrency}
                      <label
                        >1 {p.paidCurrency} in {p.targetCurrency}<input
                          class="num w-24"
                          onchange={(e) => useRate(p, e.currentTarget.value)}
                        /></label
                      >
                    {/if}
                    {#if !refund && p.paidCurrency && p.paidCurrency !== p.targetCurrency && p.targetAmount}
                      <span class="pb-1 font-bold">
                        {remainingPaid(p, item)}
                        {p.paidCurrency} · {item.statuses[i] === 'settled'
                          ? 'Settled'
                          : 'Settles on confirmation'}
                      </span>
                    {/if}
                  </div>
                  {#if p.id && item.refunded[p.id] && !isZeroWire(item.refunded[p.id]!)}<p>
                      Refunded {item.refunded[p.id]}
                      {p.paidCurrency}
                    </p>{/if}
                {/if}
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
                    })}>+ Split payment</button
                >
              {/if}
              {#if parts.length > 1}<button
                  type="button"
                  class="ml-3 text-negative"
                  onclick={() => parts.splice(i, 1)}>Remove</button
                >{/if}
            </fieldset>
          {/each}
          {#if item.history.length}
            <details>
              <summary class="cursor-pointer font-bold"
                >Confirmation history · {item.history.length}</summary
              >
              {#each item.history as r (r.id)}
                {#each r.parts as p (p.id)}
                  <p class="num">
                    {r.date} · {p.kind === 'refund'
                      ? 'Refund'
                      : p.settled
                        ? 'Settled'
                        : 'Attributed'} · {p.paidAmount}
                    {p.paidCurrency} → {p.targetAmount ?? 'Pending'}
                    {p.targetCurrency ?? ''}
                  </p>
                {/each}
              {/each}
            </details>
          {/if}
          {#if preview}
            <div
              data-testid="settlement-preview"
              class="space-y-1 border-l-2 border-accent bg-paper p-3"
            >
              <strong>After confirmation · {preview.asOfDate}</strong>
              {#each preview.after.envelopes.filter( (e) => parts.some((p) => p.envelopeId === e.id) ) as e (e.id)}
                {@const old = preview.before.envelopes.find((b) => b.id === e.id)!}
                <p class="num">
                  {e.name} · reserve {old.reserved} → {e.reserved}
                  {e.currency} · available {e.available ?? 'pending'}
                </p>
                {@const release = subWireDecimals(old.reserved, e.reserved)}
                {#if !isNegativeWire(release)}<p>Releases {release} {e.currency}</p>{/if}
              {/each}
              {#each preview.after.pools as pool (pool.currency)}
                <p class="num">
                  Ready {pool.currency} · {preview.before.pools.find(
                    (b) => b.currency === pool.currency,
                  )?.readyToAssign ?? '0'} → {pool.readyToAssign}
                </p>
              {/each}
            </div>
          {/if}
        {/if}
        {#if error}<p data-testid="settlement-error" role="alert" class="text-negative">
            {error}
          </p>{/if}
      </section>
    </div>
  </div>
  {#if !autoSettled}
    <footer class="flex items-center justify-end gap-4 border-t border-border p-3 text-note">
      <button type="button" disabled={saving} onclick={onClose}>Cancel</button>
      <button
        type="button"
        data-testid="settlement-confirm"
        disabled={!preview || !request || locked}
        class="rounded-[2px] bg-ink px-4 py-2 font-bold text-slip disabled:opacity-40"
        onclick={() => void submit()}>Confirm payments</button
      >
    </footer>
  {/if}
</ModalShell>

<style>
  label {
    color: var(--color-ink-secondary);
    font-size: var(--text-note);
  }
  input,
  select {
    display: block;
    max-width: 100%;
    margin-top: 3px;
    padding: 5px 7px;
    background: var(--color-slip);
    border: 1px solid var(--color-border-strong);
    border-radius: 2px;
    color: var(--color-ink);
  }
  th,
  td {
    padding: 4px 8px;
    border-bottom: 1px solid var(--color-border);
  }
</style>
