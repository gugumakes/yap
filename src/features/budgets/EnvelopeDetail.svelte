<script lang="ts">
  import type { BudgetEnvelopeEvaluationDto, BudgetOverviewDto } from '../../api/types';
  import { ledger } from '../../state/ledger.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { formatCadenceLabel } from '../../lib/ledger/budget';
  import { nudgeIsoDate, todayIso } from '../../lib/date';
  import {
    addWireDecimals as add,
    subWireDecimals as sub,
    negWireDecimal as neg,
    isZeroWire,
    isNegativeWire,
    parseExactDecimal,
    isPositiveExact,
    formatExactDecimal,
  } from '../../lib/decimal';
  import {
    buildSeries,
    byDate,
    loadEnvelopeSeries,
    fmt,
    stamp,
    positive,
    maxAmount,
    type Movement,
    type Point,
  } from './budgetSeries';
  import BudgetPlot from './BudgetPlot.svelte';

  let {
    env,
    overview,
    mutationsLocked,
    canPrevious,
    canNext,
    onPrevious,
    onNext,
    onBack,
    onEdit,
    onAllocate,
    onResolve,
    onHistory,
    onArchive,
    onDelete,
    onDrillActivity,
  }: {
    env: BudgetEnvelopeEvaluationDto;
    overview: BudgetOverviewDto;
    mutationsLocked: boolean;
    canPrevious: boolean;
    canNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
    onBack: () => void;
    onEdit: () => void;
    onAllocate: (amount?: string) => void;
    onResolve: () => void;
    onHistory: () => void;
    onArchive: () => void;
    onDelete: () => void;
    onDrillActivity: () => void;
  } = $props();
  const asOf = $derived(overview.asOfDate);
  const currency = $derived(env.currency);
  const money = (amount: string | null) => fmt(amount, currency);
  const pool = $derived(overview.pools.find((p) => p.currency === currency));
  const cadence = $derived(formatCadenceLabel(env.cadence, env.periodStart, env.periodEnd));
  const total = $derived(env.cadence.kind === 'total');
  const actualDate = $derived(asOf === todayIso() ? 'Available today' : 'Available');
  const tabs = ['Upcoming', 'Activity', 'Allocations', 'Targets'] as const;
  let tab = $state<number | null>(null);
  let range = $state(0);
  let activity = $state.raw<Movement[]>([]);
  let highlight = $state<string | null>(null);
  let busy = $state(true);
  let error = $state('');
  let estimates = $state<Movement[]>([]);
  let included = $state(true);
  let draft = $state<Movement | null>(null);
  let invalid = $state('');
  let nextId = 0;
  $effect(() => {
    const task = new AbortController();
    const snapshot = overview;
    const selected = env;
    busy = true;
    error = '';
    activity = [];
    loadEnvelopeSeries(ledger.api, snapshot, selected, task.signal)
      .then((data) => {
        if (task.signal.aborted) return;
        activity = data;
        busy = false;
      })
      .catch((e) => {
        if (!task.signal.aborted) {
          error = String(e);
          busy = false;
        }
      });
    return () => task.abort();
  });
  function editExpected(row?: Movement) {
    invalid = '';
    draft = row
      ? { ...row }
      : { date: nudgeIsoDate(asOf, 1), name: '', amount: '', series: 0, estimate: ++nextId };
  }
  function saveExpected(e: SubmitEvent) {
    e.preventDefault();
    if (!draft) return;
    const parsed = parseExactDecimal(draft.amount);
    if (
      !draft.name.trim() ||
      !parsed ||
      !isPositiveExact(parsed) ||
      !draft.date ||
      draft.date <= asOf ||
      (env.periodEnd && draft.date > env.periodEnd) ||
      (env.periodStart && draft.date < env.periodStart)
    ) {
      invalid = 'Enter a name, a future date in this period and a positive amount.';
      return;
    }
    estimates = [
      ...estimates.filter((t) => t.estimate !== draft!.estimate),
      { ...draft, amount: formatExactDecimal(parsed) },
    ];
    draft = null;
    included = true;
  }
  const events = $derived([...activity, ...(included ? estimates : [])].sort(byDate));
  const start = $derived(
    [env.periodStart ?? events[0]?.date ?? nudgeIsoDate(asOf, -90), asOf].sort()[0]!,
  );
  const end = $derived(
    [
      env.periodEnd ?? [events.at(-1)?.date ?? asOf, nudgeIsoDate(asOf, 90)].sort()[1]!,
      asOf,
    ].sort()[1]!,
  );
  const from = $derived(range ? [start, nudgeIsoDate(asOf, -range)].sort()[1]! : start);
  const to = $derived(range ? [end, nudgeIsoDate(asOf, range)].sort()[0]! : end);
  const incoming = $derived(!total ? positive(env.carryoverIn) : '0');
  const deficit = $derived(!total ? positive(neg(env.carryoverIn)) : '0');
  const opening = $derived<[string, string, string]>([deficit, incoming, env.target]);
  const days = $derived(buildSeries(events, start, asOf, end, opening));
  const points = $derived(range ? buildSeries(events, from, asOf, to, opening) : days);
  const dayMap = $derived(new Map(days.map((d) => [d.date, d])));
  const upcoming = $derived(events.filter((e) => e.date > asOf && e.series === 0));
  const activeTab = $derived(tab ?? (upcoming.length ? 0 : 1));
  const rows = $derived(
    activeTab === 0
      ? upcoming
      : events
          .filter((e) => e.series === activeTab - 1 && (activeTab === 2 || e.date <= asOf))
          .reverse(),
  );
  const known = $derived(env.available !== null);
  const completeSchedule = $derived(
    isZeroWire(
      sub(
        upcoming.reduce((sum, e) => (e.estimate ? sum : add(sum, e.amount)), '0'),
        env.scheduledInPeriod,
      ),
    ),
  );
  const forecast = $derived(!busy && !error && known && completeSchedule);
  // Total envelopes may have a narrower display window than their lifetime balance.
  const adjustment = $derived(
    total
      ? sub(
          sub(env.cumulativeAssigned, env.periodAssigned),
          sub(env.cumulativeActivity ?? '0', env.confirmedSpent),
        )
      : '0',
  );
  const balance = (p: Point) => add(sub(p.values[1], p.values[0]), adjustment);
  function allowance(p: Point) {
    const net = balance(p);
    if (total || isZeroWire(p.values[2])) return positive(net);
    const cap = sub(p.values[2], p.values[0]);
    return positive(isNegativeWire(sub(net, cap)) ? net : cap);
  }
  const outlook = $derived.by(() => {
    let need = '0',
      first: Point | null = null;
    for (const d of days) {
      if (d.date < asOf) continue;
      const gap = neg(balance(d));
      if (isNegativeWire(gap) || isZeroWire(gap)) continue;
      first ??= d;
      need = maxAmount(need, gap);
    }
    return { need, first };
  });
  const expected = $derived(estimates.reduce((sum, e) => add(sum, e.amount), '0'));
  const targetGap = $derived(
    positive(sub(env.target, total ? env.cumulativeAssigned : env.periodAssigned)),
  );
  const last = $derived(days.at(-1)!);
  const canChange = $derived(!mutationsLocked && !env.archived);
  const headings = [
    ['Due date', 'Payment', 'Amount', 'Day-end balance', 'Total to add'],
    ['Date', 'Purchase / refund', 'Amount', 'Spent to date', 'Available'],
    ['Date', 'Allocation', 'Amount', 'Assigned to date', 'Available'],
    ['Period', 'Rule', 'Target', 'Assigned', 'To target'],
  ];
</script>

{#snippet pair(label: string, value: string | null, emphasis = false)}
  <div class="pair">
    <span>{label}</span><b
      class:positive={emphasis && value !== null && !isNegativeWire(value)}
      class:negative={value !== null && isNegativeWire(value)}>{money(value)}</b
    >
  </div>
{/snippet}
<article data-testid="envelope-detail">
  <header>
    <button
      class="plain accent back"
      onclick={onBack}
      data-testid="envelope-back"
      title="Back to envelopes (Esc)"><Icon name="chevron-left" />{env.project ?? 'General'}</button
    >
    <span>/</span>
    <h1>{env.name}</h1>
    <span class="meta">{currency} · {cadence.badge} · {cadence.windowLabel}</span>
    <div class="actions">
      <button
        class="plain"
        aria-label="Previous envelope"
        disabled={!canPrevious}
        onclick={onPrevious}><Icon name="chevron-left" /></button
      >
      <button class="plain" aria-label="Next envelope" disabled={!canNext} onclick={onNext}
        ><Icon name="chevron-right" /></button
      >
      <button data-testid={'envelope-edit-' + env.id} disabled={mutationsLocked} onclick={onEdit}
        ><Icon name="edit" />Edit</button
      >
      {#if !env.archived}<button
          class="primary"
          data-testid={'envelope-allocate-' + env.id}
          disabled={mutationsLocked}
          onclick={() => onAllocate()}><Icon name="arrows-exchange" />Allocate</button
        >{/if}
    </div>
  </header>
  <div class="scroll">
    <div class="sheet">
      <section class="analysis">
        <div class="metrics">
          <div class="spent">
            <span>Spent</span><button
              class="plain"
              data-testid={'envelope-activity-' + env.id}
              title="View period transactions"
              disabled={!env.periodActivityTxIds.length}
              onclick={onDrillActivity}>{money(env.periodActivity)}</button
            >
            {#if !known}<small>{money(env.confirmedSpent)} confirmed</small>{/if}
            {#if total && env.cumulativeActivity !== null && !isZeroWire(sub(env.cumulativeActivity, env.confirmedSpent))}<small
                data-testid={'envelope-lifetime-activity-' + env.id}
                >lifetime {money(env.cumulativeActivity)}</small
              >{/if}
          </div>
          <div class="assigned">
            <span>Assigned</span><strong>{money(env.periodAssigned)}</strong>
            {#if total && !isZeroWire(sub(env.cumulativeAssigned, env.periodAssigned))}<small
                >lifetime {money(env.cumulativeAssigned)}</small
              >{/if}
          </div>
          <div class="target"><span>Target</span><strong>{money(env.target)}</strong></div>
          <div>
            <span>{actualDate}</span><strong
              class:positive={known}
              data-testid={'envelope-available-' + env.id}>{money(env.available)}</strong
            >
          </div>
        </div>
        <div class="plotbar">
          <h2>Cumulative totals</h2>
          {#if !known}<span>Known amounts only</span>{/if}
          <span class="key">Projected</span>
          {#if outlook.first && forecast}<span class="hatch">Shortfall</span>{/if}
          <label
            >Range <select aria-label="Chart period" bind:value={range}>
              <option value={0}>Full period</option><option value={90}>± 90 days</option><option
                value={30}>± 30 days</option
              >
            </select></label
          >
        </div>
        {#if error}<p role="alert">{error}</p>{:else if busy}<p>Loading activity…</p>{:else}
          <BudgetPlot {points} {asOf} {currency} bind:highlight />
        {/if}
      </section>
      <section class="outlook">
        <h2>Funding outlook</h2>
        {@render pair(actualDate, env.available)}
        {@render pair('Scheduled', neg(env.scheduledInPeriod))}
        {#if estimates.length}<label class="pair"
            ><span><input type="checkbox" bind:checked={included} /> Expected</span><b
              class:off={!included}>{money(neg(expected))}</b
            ></label
          >{/if}
        <div class="sum">
          {@render pair('After payments', forecast ? allowance(last) : null, true)}
        </div>
        <div class="due">
          {#if !forecast}{busy ? 'Loading…' : 'Review payments to complete this forecast.'}
          {:else if outlook.first}
            {outlook.first.date === asOf
              ? 'Current shortfall'
              : 'First shortfall · ' + stamp(outlook.first.date, true)}
            {@const gap = neg(balance(outlook.first))}
            <strong class="negative">{money(gap)} {currency}</strong>
            {#if canChange}<button onclick={() => onAllocate(gap)}
                >Allocate {money(gap)}<Icon name="arrows-exchange" /></button
              >{/if}
          {:else if upcoming.length}<span class="positive">All planned payments covered.</span>
          {:else}No planned payments.{/if}
        </div>
        {@render pair('To cover all payments', forecast ? outlook.need : null)}
        {@render pair('To reach target', targetGap)}
        {@render pair('Ready to assign · ' + currency, pool?.readyToAssign ?? null)}
      </section>
      <section class="records">
        <div class="tabs">
          {#each tabs as name, i}<button
              class="plain"
              aria-pressed={activeTab === i}
              onclick={() => (tab = i)}>{name}</button
            >{/each}
          {#if activeTab === 0 && end > asOf && !env.archived}<button
              class="add"
              onclick={() => editExpected()}><Icon name="plus" size={13} />Expected expense</button
            >{/if}
        </div>
        {#if draft && activeTab === 0}
          <form onsubmit={saveExpected}>
            <label>Payment<input bind:value={draft.name} required /></label>
            <label
              >Due date<input
                type="date"
                min={nudgeIsoDate(asOf, 1)}
                max={env.periodEnd ?? undefined}
                bind:value={draft.date}
                required
              /></label
            >
            <label
              >Amount · {currency}<input
                inputmode="decimal"
                bind:value={draft.amount}
                required
              /></label
            >
            <button type="submit" class="primary">Preview</button>
            <button type="button" onclick={() => (draft = null)}>Cancel</button>
            {#if estimates.some((t) => t.estimate === draft?.estimate)}<button
                type="button"
                onclick={() => {
                  estimates = estimates.filter((t) => t.estimate !== draft?.estimate);
                  draft = null;
                }}>Remove</button
              >{/if}
            <small>Preview only. Cleared when you leave this envelope.</small>
            {#if invalid}<p role="alert">{invalid}</p>{/if}
          </form>
        {/if}
        {#if activeTab === 2}<button class="plain accent" onclick={onHistory}
            >Manage allocations <Icon name="chevron-right" size={13} /></button
          >{/if}
        <div class="scroller">
          {#if activeTab === 3 || rows.length}
            <table>
              <thead
                ><tr
                  >{#each headings[activeTab]! as heading}<th>{heading}</th>{/each}</tr
                ></thead
              >
              <tbody>
                {#if activeTab === 3}
                  <tr
                    ><td>{cadence.windowLabel}</td><td>{cadence.badge}</td><td
                      >{money(env.target)}</td
                    ><td>{money(total ? env.cumulativeAssigned : env.periodAssigned)}</td><td
                      >{money(targetGap)}</td
                    ></tr
                  >
                {:else}
                  {#each rows as row}
                    {@const point = dayMap.get(row.date)!}
                    {@const gap = positive(neg(balance(point)))}
                    <tr
                      class:urgent={forecast && activeTab === 0 && outlook.first?.date === row.date}
                      class:planned={activeTab === 2 && row.date > asOf}
                      onpointerenter={() => (highlight = row.date)}
                      onpointerleave={() => (highlight = null)}
                    >
                      <td>{stamp(row.date, true)}</td>
                      <td>
                        {#if row.estimate}<button
                            class="plain accent"
                            onclick={() => editExpected(row)}
                            >{row.name} · Expected <Icon name="edit" size={12} /></button
                          >
                        {:else if row.transactionId && activeTab === 1}<button
                            class="plain"
                            onclick={() => void ledger.openBudgetTransaction(row.transactionId!)}
                            >{row.name}</button
                          >
                        {:else}{row.name}{/if}
                      </td>
                      <td>{money(row.amount)}</td>
                      <td
                        >{money(
                          activeTab === 0
                            ? known
                              ? balance(point)
                              : null
                            : point.values[activeTab === 1 ? 0 : 1],
                        )}</td
                      >
                      <td>
                        {#if activeTab !== 0}{money(known ? allowance(point) : null)}
                        {:else if known && !isZeroWire(gap)}<button
                            class="plain accent"
                            disabled={!canChange}
                            onclick={() => onAllocate(gap)}>{money(gap)}</button
                          >
                        {:else}—{/if}
                      </td>
                    </tr>
                  {/each}
                {/if}
              </tbody>
            </table>
          {:else if !busy && !error}<p>
              No {['upcoming payments', 'recorded spending', 'allocations'][activeTab]} this period.
            </p>{/if}
        </div>
      </section>
      <section class="rules">
        <h2>Envelope details</h2>
        {@render pair('Reserved · ' + currency, env.reserved)}
        {#if !total}{@render pair('Carry-in', env.carryoverIn)}{/if}
        <button class="plain accent" data-testid={'envelope-payments-' + env.id} onclick={onResolve}
          >{env.isComplete ? 'Payments & balances' : 'Review pending payments'}
          <Icon name="chevron-right" size={13} /></button
        >
        <button class="plain accent" data-testid={'envelope-history-' + env.id} onclick={onHistory}
          >Allocation history <Icon name="chevron-right" size={13} /></button
        >
        <hr />
        <b
          >{env.categories.length
            ? env.categories.length + (env.categories.length === 1 ? ' category' : ' categories')
            : env.matchAllOutflows
              ? 'All outflows'
              : 'Savings'}</b
        >
        {#each env.categories as path}<div class="path">{path}</div>{/each}
        <div class="manage">
          <button
            class="plain"
            data-testid={'envelope-archive-' + env.id}
            disabled={mutationsLocked}
            onclick={onArchive}>{env.archived ? 'Restore' : 'Archive'} envelope</button
          >
          {#if isZeroWire(env.cumulativeAssigned)}<button
              class="plain negative"
              data-testid={'envelope-delete-' + env.id}
              disabled={mutationsLocked}
              onclick={onDelete}>Delete envelope</button
            >{/if}
        </div>
      </section>
    </div>
  </div>
</article>

<style>
  article {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    background: var(--bg-slip);
    font: 13px/1.45 var(--font-ink-mono);
    color: var(--text-primary);
    --pad: clamp(20px, 2.6vw, 52px);
  }
  header,
  .actions,
  .tabs,
  .plotbar,
  button,
  .pair,
  .manage,
  form {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  button,
  select,
  input:not([type='checkbox']) {
    padding: 6px 12px;
    border-radius: 2px;
    border: 1px solid var(--border-default);
    background: var(--bg-slip);
    font-size: 13px;
    line-height: 1.35;
  }
  button {
    gap: 6px;
    font-weight: bold;
  }
  button:hover:not(:disabled) {
    border-color: var(--text-primary);
  }
  button:disabled {
    opacity: 0.45;
  }
  .primary {
    color: var(--bg-slip);
    background: var(--text-primary);
    border-color: var(--text-primary);
  }
  .plain {
    padding: 3px 0;
    border: 0;
    background: none;
    text-align: left;
  }
  .plain:hover:not(:disabled) {
    text-decoration: underline;
  }
  .positive,
  .spent {
    color: var(--semantic-positive);
  }
  .negative,
  [role='alert'] {
    color: var(--semantic-negative);
  }
  .accent,
  .assigned {
    color: var(--accent-primary);
  }
  header {
    padding: 13px var(--pad);
    gap: 14px;
    background: var(--bg-paper);
    border-bottom: 3px double var(--border-strong);
  }
  h1 {
    font-size: 22px;
    line-height: 1.25;
    font-weight: bold;
    overflow-wrap: anywhere;
  }
  .meta,
  small,
  .plotbar span,
  label,
  .manage {
    font-size: 12px;
    color: var(--text-muted);
  }
  .actions {
    margin-left: auto;
    gap: 12px;
  }
  .actions .plain {
    padding: 5px;
  }
  .scroll {
    overflow: auto;
    flex: 1;
  }
  .sheet {
    min-height: 100%;
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(310px, 26vw, 430px);
    grid-template-rows: auto 1fr;
    background: linear-gradient(
      to right,
      transparent 14px,
      var(--paper-margin) 14px 15px,
      transparent 15px
    );
  }
  section {
    min-width: 0;
    padding: 20px var(--pad);
  }
  .analysis {
    padding-bottom: 10px;
  }
  .rules,
  .outlook {
    padding: 22px clamp(18px, 2vw, 34px);
    background: var(--bg-paper);
    border-left: 3px double var(--border-strong);
  }
  .rules,
  .records {
    border-top: 3px double var(--border-strong);
  }
  h2 {
    font: 19px/1.4 var(--font-ink-display);
    letter-spacing: -0.035em;
  }
  .metrics {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 12px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--border-default);
  }
  .metrics div {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .metrics div:last-child {
    text-align: right;
  }
  .metrics span {
    color: var(--text-muted);
  }
  .metrics span:before,
  .key:before,
  .hatch:before {
    content: '';
    display: inline-block;
    width: 22px;
    vertical-align: middle;
    border-top: 3px solid var(--semantic-positive);
    margin-right: 8px;
  }
  .assigned span:before {
    border-color: var(--accent-primary);
  }
  .target span:before {
    border-top: 2px dashed var(--text-muted);
  }
  .metrics div:last-child span:before {
    display: none;
  }
  .target {
    color: var(--text-secondary);
  }
  .metrics strong,
  .metrics button {
    display: block;
    color: inherit;
    font-size: clamp(19px, 1.8vw, 28px);
    line-height: 1.25;
    font-weight: bold;
    padding: 0;
    margin-top: 6px;
    opacity: 1;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .metrics strong.positive {
    color: var(--semantic-positive);
  }
  .plotbar {
    margin: 15px 0 6px;
    gap: 16px;
  }
  .plotbar h2 {
    margin-right: auto;
  }
  select {
    padding: 4px 7px;
  }
  .key:before {
    border-top: 2px dashed var(--semantic-positive);
  }
  .hatch:before {
    height: 10px;
    border: 0;
    background: repeating-linear-gradient(
      135deg,
      transparent 0 3px,
      var(--semantic-negative) 4px 5px
    );
  }
  .pair {
    justify-content: space-between;
    padding: 5px 0;
    color: var(--text-secondary);
    font-size: 13px;
  }
  .pair b {
    overflow-wrap: anywhere;
    color: var(--text-primary);
  }
  .pair .negative {
    color: var(--semantic-negative);
  }
  .pair .positive {
    color: var(--semantic-positive);
  }
  .off {
    text-decoration: line-through;
  }
  .outlook h2,
  .rules h2 {
    margin-bottom: 9px;
  }
  .sum {
    border-top: 1px solid var(--border-strong);
    margin-top: 6px;
    padding-top: 3px;
    font-weight: bold;
  }
  .due {
    border-block: 1px dashed var(--border-strong);
    margin: 12px 0 16px;
    padding: 14px 0;
  }
  .due strong {
    display: block;
    font-size: 20px;
    margin: 5px 0;
  }
  .records {
    padding-top: 2px;
  }
  .tabs {
    border-bottom: 1px solid var(--border-strong);
    gap: clamp(12px, 2vw, 32px);
  }
  .tabs .plain {
    font-size: 14px;
    color: var(--text-muted);
    padding: 14px 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    margin-bottom: -1px;
  }
  .tabs [aria-pressed='true'] {
    color: var(--accent-primary);
    border-color: currentColor;
  }
  .tabs .add {
    margin-left: auto;
    font-size: 12px;
    padding: 4px 8px;
  }
  .scroller {
    overflow: auto;
  }
  table {
    width: 100%;
    text-align: right;
    font-size: 13px;
  }
  th,
  td {
    padding: 10px 6px;
    border-bottom: 1px dashed var(--border-default);
    white-space: nowrap;
  }
  th {
    color: var(--text-muted);
    font-size: 12px;
    border-bottom-style: solid;
  }
  td:first-child,
  th:first-child,
  td:nth-child(2),
  th:nth-child(2) {
    text-align: left;
    padding-left: 0;
  }
  td:nth-child(2) {
    white-space: normal;
    overflow-wrap: anywhere;
    min-width: 125px;
    max-width: 290px;
  }
  td button {
    font-weight: normal;
    overflow-wrap: anywhere;
  }
  tr.planned {
    color: var(--text-muted);
    font-style: italic;
  }
  tr.urgent {
    background: var(--semantic-negative-soft);
  }
  tbody tr:hover {
    background: var(--bg-paper);
  }
  .rules .plain {
    margin-top: 7px;
  }
  hr {
    border: 0;
    border-top: 1px dashed var(--border-strong);
    margin: 14px 0;
  }
  .path {
    margin-top: 8px;
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .path:before {
    content: '';
    display: inline-block;
    background: var(--semantic-warning);
    width: 5px;
    height: 5px;
    margin-right: 8px;
  }
  .manage {
    margin-top: 17px;
  }
  p {
    padding: 18px 0;
    color: var(--text-muted);
  }
  form {
    padding-block: 12px;
    align-items: end;
  }
  form label input {
    display: block;
    width: 145px;
  }
  form small {
    width: 100%;
  }
  @media (max-width: 970px) {
    .sheet {
      grid-template-columns: minmax(0, 1fr) 270px;
    }
    .tabs {
      gap: 10px;
    }
    .metrics {
      grid-template-columns: 1fr 1fr;
    }
    .metrics div:last-child {
      text-align: left;
    }
    .sheet {
      background: none;
    }
  }
  @media (max-width: 760px) {
    .sheet {
      display: block;
    }
    .rules,
    .outlook {
      border-left: 0;
      border-top: 3px double var(--border-strong);
    }
    header {
      gap: 5px 12px;
      padding-block: 8px;
    }
    .meta {
      display: none;
    }
    .actions {
      gap: 4px;
    }
    .actions button {
      padding: 4px 7px;
    }
    .tabs {
      gap: 6px 12px;
    }
    .tabs .add {
      margin: 5px 0;
    }
    h1 {
      font-size: 18px;
    }
    .plotbar {
      gap: 7px;
    }
  }
</style>
