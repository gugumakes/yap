<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { ledger } from '../../state/ledger.svelte';
  import type { CurrencyBudgetPoolDto, IsoDate, UnbudgetedOutflowItemDto } from '../../api/types';
  import DateInput from '../../lib/components/DateInput.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import CashActivity from './CashActivity.svelte';
  import BudgetPlot from './BudgetPlot.svelte';
  import { cashFlowRange, loadCashFlow, stamp, fmt, type CashFlow } from './budgetSeries';
  import { todayIso } from '../../lib/date';
  import { subWireDecimals as sub, isNegativeWire } from '../../lib/decimal';

  let {
    pools,
    onBudgetCount,
    selectedProject,
    selectedCurrency,
    asOfDate,
    loadedAsOfDate = null,
    budgetStartDate = null,
    loading,
    mutationsLocked,
    historyOpen,
    onSelectCurrency,
    onChangeAsOfDate,
    onChangeBudgetStartDate,
    onOpenOnBudgetAccounts,
    onOpenAllocate,
    onToggleHistory,
    onDrillUnbudgeted,
    onCreateEnvelopeForUnbudgeted,
  }: {
    pools: readonly CurrencyBudgetPoolDto[];
    onBudgetCount: number;
    selectedProject: string | null;
    selectedCurrency: string | null;
    asOfDate: IsoDate;
    loadedAsOfDate?: IsoDate | null;
    budgetStartDate?: IsoDate | null;
    loading: boolean;
    mutationsLocked: boolean;
    historyOpen: boolean;
    onSelectCurrency: (currency: string | null) => void;
    onChangeAsOfDate: (date: IsoDate) => void;
    onChangeBudgetStartDate: (date: IsoDate | null) => void;
    onOpenOnBudgetAccounts: () => void;
    onOpenAllocate: (currency?: string) => void;
    onToggleHistory: () => void;
    onDrillUnbudgeted: (item: UnbudgetedOutflowItemDto) => void;
    onCreateEnvelopeForUnbudgeted: (currency: string, item: UnbudgetedOutflowItemDto) => void;
  } = $props();

  let inspectedUnbudgetedCurrency = $state<string | null>(null);
  const today = $derived(todayIso());
  const effectiveAsOfDate = $derived(loadedAsOfDate ?? asOfDate);

  const inspectedPool = $derived(
    inspectedUnbudgetedCurrency
      ? (pools.find((p) => p.currency === inspectedUnbudgetedCurrency) ?? null)
      : null,
  );

  let horizon = $state(90);
  const request = $derived(
    !loading && ledger.budgetOverview ? { snapshot: ledger.budgetOverview, horizon } : null,
  );
  let result = $state.raw<{ request: typeof request; entries: Map<string, CashFlow> } | null>(null);
  const entries = $derived(result?.request === request ? result.entries : null);
  let error = $state('');
  let highlight = $state<string | null>(null);
  let list: HTMLDivElement;
  let settings = $state(false);
  let focused = $state<string | null>(null);
  const { from, to } = $derived(cashFlowRange(effectiveAsOfDate, horizon, budgetStartDate));
  const focus = $derived(pools.find((p) => p.currency === focused));
  $effect(() => {
    const current = request;
    result = null;
    error = '';
    highlight = null;
    if (!current) return;
    const task = new AbortController();
    loadCashFlow(ledger.api, current.snapshot, current.horizon, task.signal)
      .then((rows) => {
        if (!task.signal.aborted) result = { request: current, entries: rows };
      })
      .catch((e) => {
        if (!task.signal.aborted) error = String(e);
      });
    return () => task.abort();
  });
  function jump(code: string) {
    if (focus) {
      expand(code);
      return;
    }
    const node = document.getElementById('flow-' + code);
    if (node) {
      list.scrollTop += node.getBoundingClientRect().top - list.getBoundingClientRect().top;
      node.querySelector('button')?.focus({ preventScroll: true });
    }
  }
  let oldScroll = 0;
  function expand(code: string | null) {
    if (!focus) oldScroll = list.scrollTop;
    focused = code;
    inspectedUnbudgetedCurrency = null;
    highlight = null;
    queueMicrotask(() => {
      if (list) list.scrollTop = code ? 0 : oldScroll;
    });
  }
</script>

<div class="cash-flow" data-testid="currency-pool-strip">
  <header>
    <div class="row">
      {#if focus}
        <button class="link" onclick={() => expand(null)}
          ><Icon name="chevron-left" size={14} />{t('All currencies')}</button
        >
      {:else}
        <h2>{t('Cash flow')}</h2>
      {/if}
      <label
        >{t('Range')}
        <select aria-label={t('Cash flow range')} bind:value={horizon}>
          {#each [30, 90, 180] as days}<option value={days}>{t('± {0} days', days)}</option>{/each}
        </select></label
      >
    </div>
    <div class="links">
      {#each pools as p}
        <button class="link" class:chosen={p === focus} onclick={() => jump(p.currency)}
          >{p.currency}</button
        >
      {/each}
      <small>{t('Future')}</small>
    </div>
  </header>
  <div bind:this={list} class="currencies">
    {#if budgetStartDate !== null && effectiveAsOfDate < budgetStartDate}
      <div
        data-testid="budget-before-start-notice"
        class="mt-2.5 flex items-center gap-2 rounded-[2px] border border-dashed border-border-strong bg-surface-subtle px-3 py-1.5 text-note text-ink-secondary"
      >
        <Icon name="calendar" size={12.5} class="shrink-0 text-ink-muted" />
        <span>
          {t('Viewing balances as of')} <strong class="num text-ink">{effectiveAsOfDate}</strong>
          {t('— budget tracking begins on')}
          <strong class="num text-ink">{budgetStartDate}</strong>{t(
            '. Earlier transactions remain settled in starting cash balances.',
          )}
        </span>
      </div>
    {/if}

    {#if error}<p role="alert">{error}</p>{/if}
    {#if selectedCurrency}<button
        class="link reset"
        data-testid="pool-filter-all"
        onclick={() => onSelectCurrency(null)}>{t('Clear {0} filter ×', selectedCurrency)}</button
      >{/if}
    {#each focus ? [focus] : pools as pool (pool.currency)}
      {@const c = pool.currency}
      {@const flow = entries?.get(c)}
      <section id={'flow-' + c} data-testid={'pool-card-' + c}>
        <button
          class="row heading"
          onclick={() => expand(focus ? null : c)}
          title={focus ? t('All currencies') : t('View {0} cash flow and reserves', c)}
        >
          <span>{c}<Icon name={focus ? 'chevron-down' : 'chevron-right'} size={13} /></span>
          <span
            >{t('Ready to assign')}
            <b data-testid={'pool-ready-' + c} class:negative={isNegativeWire(pool.readyToAssign)}
              >{fmt(pool.readyToAssign, c)}</b
            ></span
          >
        </button>
        {#if flow}
          {#if focus}
            <BudgetPlot
              points={flow.points}
              opening={flow.opening}
              currency={c}
              asOf={effectiveAsOfDate}
              compact
              bind:highlight
            />
          {:else}
            <BudgetPlot
              points={flow.points}
              opening={flow.opening}
              currency={c}
              asOf={effectiveAsOfDate}
              compact
            />
          {/if}
        {:else if !entries && !error}<p>{t('Loading cash flow…')}</p>{/if}
        {#if pool.unbudgetedItems.length}
          <button
            class="row unbudgeted"
            data-testid={'pool-unbudgeted-btn-' + c}
            aria-expanded={inspectedPool === pool}
            onclick={() => (inspectedUnbudgetedCurrency = inspectedPool === pool ? null : c)}
          >
            {t('Unbudgeted Outflow ({0})', pool.unbudgetedItems.length)}
            <b>{fmt(pool.unbudgetedOutflowTotal, c)}</b>
          </button>
          <!-- Unbudgeted Outflow Inspector Panel -->
          {#if inspectedPool === pool}
            <div
              data-testid="unbudgeted-outflow-inspector"
              class="mt-3 rounded-[2px] border border-dashed border-warning/70 bg-slip p-3"
            >
              <div
                class="flex items-center justify-between gap-2 border-b border-dashed border-border pb-2"
              >
                <div class="flex items-center gap-2">
                  <Icon name="alert-triangle" size={13} class="text-warning" />
                  <span class="text-compact font-bold text-ink">
                    {t(
                      'Unbudgeted {0} Outflows (already reflected in Cash Pool)',
                      inspectedPool.currency,
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onclick={() => (inspectedUnbudgetedCurrency = null)}
                  class="rounded-[1.5px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
                  aria-label={t('Close unbudgeted breakdown')}
                >
                  <Icon name="x" size={13} />
                </button>
              </div>

              <div class="mt-2 divide-y divide-dashed divide-border">
                {#each inspectedPool.unbudgetedItems as item (`${item.project ?? ''}::${item.account}`)}
                  <div
                    class="flex flex-wrap items-center justify-between gap-2 py-1.5 text-compact"
                  >
                    <div class="flex min-w-0 items-center gap-2">
                      <span class="num font-bold text-ink">{item.account}</span>
                      <span
                        class="rounded-[1.5px] border border-border bg-paper px-1.5 py-[0.5px] text-caption font-bold text-ink-muted"
                      >
                        {item.project ?? t('General')}
                      </span>
                      <span class="num text-note text-ink-muted">
                        {item.txCount}
                        {item.txCount === 1 ? t('tx') : t('txs')}
                      </span>
                    </div>

                    <div class="flex items-center gap-2">
                      <span class="num font-bold text-warning">
                        {fmt(item.amount, inspectedPool.currency)}
                        {inspectedPool.currency}
                      </span>
                      <button
                        type="button"
                        onclick={() => onDrillUnbudgeted(item)}
                        class="rounded-[1.5px] border border-border bg-paper px-2 py-0.5 text-caption font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
                      >
                        {t('View Txs')}
                      </button>
                      <button
                        type="button"
                        disabled={mutationsLocked}
                        onclick={() => onCreateEnvelopeForUnbudgeted(inspectedPool.currency, item)}
                        class="rounded-[1.5px] border border-ink bg-ink px-2 py-0.5 text-caption font-bold text-slip hover:opacity-90 disabled:opacity-40"
                      >
                        {t('+ Envelope')}
                      </button>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/if}
        {#if focus && flow && request}
          {@const now = flow.points.find((p) => p.date === effectiveAsOfDate)!.values}
          {@const last = flow.points.at(-1)!.values}
          <div class="details">
            <div class="row">
              {t('Opening · {0}', stamp(from))} <b>{fmt(flow.opening, c)}</b>
            </div>
            <div class="row">{t('On-budget balance')} <b>{fmt(pool.cashPool, c)}</b></div>
            <div class="row">
              {t('Reserved')} <b data-testid={'pool-reserved-' + c}>{fmt(pool.reservedTotal, c)}</b>
            </div>
            <div class="row">{t('Ready to assign')} <b>{fmt(pool.readyToAssign, c)}</b></div>
            <hr />
            <div class="row">{t('Future inflow')} <b>{fmt(sub(last[0], now[0]), c)}</b></div>
            <div class="row">{t('Scheduled outflow')} <b>{fmt(sub(last[2], now[2]), c)}</b></div>
            <div class="row">
              {t('Balance · {0}', stamp(to))}
              <b>{fmt(sub(last[0], last[2]), c)}</b>
            </div>
            <button
              class="link"
              data-testid={'pool-focus-' + c}
              onclick={() => onSelectCurrency(selectedCurrency === c ? null : c)}
              >{selectedCurrency === c ? t('Clear filter') : t('Show {0} envelopes', c)}</button
            >
          </div>
          <div class="row">
            <h2>{t('Activity')}</h2>
            {stamp(from)} – {stamp(to)}
          </div>
          {#key flow}
            <CashActivity
              currency={c}
              asOfDate={request.snapshot.asOfDate}
              expectedVersion={request.snapshot.snapshotVersion}
              horizon={request.horizon}
              activity={flow.activity}
              bind:highlight
            />
          {/key}
        {/if}
      </section>
    {/each}
  </div>
  <div class="settings" hidden={!settings} role="group" aria-label={t('Budget settings')}>
    <div class="row">
      <b>{t('{0} · Settings', selectedProject ?? t('General'))}</b><button
        aria-label={t('Close settings')}
        onclick={() => (settings = false)}><Icon name="x" /></button
      >
    </div>
    <div
      class="inline-flex h-[27px] items-center gap-1 rounded-[2px] border border-border bg-slip px-2"
    >
      <span class="num text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
        {t('As of')}
      </span>
      <DateInput
        value={asOfDate}
        clearable={false}
        ariaLabel={t('Budget evaluation date')}
        onChange={(next) => {
          if (next) onChangeAsOfDate(next);
        }}
      />
      {#if asOfDate !== today}
        <button
          type="button"
          data-testid="budget-date-today-btn"
          onclick={() => onChangeAsOfDate(today)}
          class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-caption font-bold uppercase text-ink-secondary hover:text-ink"
        >
          {t('Today')}
        </button>
      {/if}
    </div>

    <div
      data-testid="budget-start-control"
      class="inline-flex h-[27px] items-center gap-1 rounded-[2px] border border-border bg-slip px-2"
    >
      <span class="num text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
        {t('Start')}
      </span>
      <DateInput
        value={budgetStartDate}
        placeholder={t('All history')}
        clearable={true}
        showClearButton={false}
        autoFillTodayOnFocus={false}
        disabled={mutationsLocked}
        ariaLabel={t('Budget start date')}
        onChange={(next) => {
          if (!mutationsLocked) onChangeBudgetStartDate(next);
        }}
      />
      {#if budgetStartDate !== today}
        <button
          type="button"
          disabled={mutationsLocked}
          data-testid="budget-start-today-btn"
          onclick={() => onChangeBudgetStartDate(today)}
          class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-caption font-bold uppercase text-ink-secondary hover:text-ink disabled:opacity-40"
        >
          {t('Today')}
        </button>
      {/if}
      {#if budgetStartDate !== null}
        <button
          type="button"
          disabled={mutationsLocked}
          data-testid="budget-start-clear-btn"
          onclick={() => onChangeBudgetStartDate(null)}
          class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-caption font-bold uppercase text-ink-muted hover:border-border-strong hover:text-ink disabled:opacity-40"
        >
          {t('Clear')}
        </button>
      {/if}
    </div>

    <button
      type="button"
      data-testid="open-on-budget-accounts-btn"
      onclick={onOpenOnBudgetAccounts}
      class="inline-flex h-[27px] items-center gap-1.5 rounded-[2px] border border-border bg-slip px-2.5 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      <Icon name="scale" size={12} />
      <span>{t('On-Budget Accounts ({0})', onBudgetCount)}</span>
    </button>
  </div>
  <footer class="row">
    <button
      class="action"
      data-testid="toggle-allocation-history-btn"
      aria-pressed={historyOpen}
      onclick={onToggleHistory}><Icon name="calendar" size={14} />{t('History')}</button
    >
    <button
      class="action date"
      aria-label={t('Budget settings')}
      aria-expanded={settings}
      title={t('Budget date, start and accounts')}
      data-testid="pool-strip-loaded-asof"
      onclick={() => (settings = !settings)}
      >{loading ? '…' : effectiveAsOfDate}<Icon name="chevron-down" size={12} /></button
    >
    <button
      class="action boxed"
      data-testid="open-allocate-btn"
      disabled={mutationsLocked}
      onclick={() => onOpenAllocate(focus?.currency ?? selectedCurrency ?? undefined)}
      ><Icon name="arrows-exchange" size={14} />{t('Allocate')}</button
    >
  </footer>
</div>

<style>
  .cash-flow {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
    background: var(--bg-slip);
    font: 13px/1.4 var(--font-ink-mono);
    color: var(--text-primary);
    --pad: clamp(14px, 1.4vw, 24px);
    container-type: inline-size;
  }
  header,
  footer,
  .settings {
    background: var(--bg-paper);
    padding: 11px var(--pad);
  }
  header {
    border-bottom: 3px double var(--border-strong);
  }
  .row,
  .links,
  .action,
  .link,
  .heading span {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .row {
    justify-content: space-between;
  }
  h2,
  .heading span:first-child {
    font: 20px/1.4 var(--font-ink-display);
    letter-spacing: -0.04em;
  }
  label,
  .heading span + span,
  .date {
    color: var(--text-muted);
    font-size: 12px;
  }
  select,
  .boxed {
    border: 1px solid var(--border-default);
    border-radius: 2px;
    background: var(--bg-slip);
    padding: 5px 9px;
  }
  select {
    margin-left: 3px;
    color: var(--text-primary);
  }
  .links {
    margin-top: 8px;
    gap: 15px;
    flex-wrap: wrap;
  }
  .link {
    color: var(--accent-primary);
    font-weight: bold;
  }
  .link:hover,
  .chosen,
  .action:hover,
  .heading:hover span:first-child {
    text-decoration: underline;
  }
  .reset {
    margin: 8px var(--pad);
  }
  small {
    margin-left: auto;
    color: var(--text-muted);
    font-size: 11px;
  }
  small::before {
    content: '';
    display: inline-block;
    width: 19px;
    border-top: 2px dashed;
    vertical-align: middle;
    margin-right: 6px;
  }
  .currencies {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  section {
    padding: 15px var(--pad) 12px;
    border-bottom: 1px solid var(--border-strong);
  }
  .heading,
  .unbudgeted {
    width: 100%;
    flex-wrap: wrap;
  }
  .heading b {
    color: var(--semantic-positive);
    font-size: 16px;
    overflow-wrap: anywhere;
  }
  .heading .negative,
  p[role='alert'] {
    color: var(--semantic-negative);
  }
  .unbudgeted {
    color: var(--semantic-warning);
    font-size: 12px;
    margin-top: 5px;
  }
  .unbudgeted:hover {
    text-decoration: underline;
  }
  .details {
    margin: 15px 0;
    border-block: 1px solid var(--border-default);
    padding: 12px 0;
    line-height: 2;
  }
  hr {
    color: var(--border-default);
    margin: 7px 0;
  }
  .settings:not([hidden]) {
    display: grid;
    gap: 8px;
    border-top: 1px solid var(--border-strong);
  }
  footer {
    border-top: 3px double var(--border-strong);
    padding-block: 9px;
    flex-wrap: wrap;
  }
  .action {
    font-size: 12px;
    font-weight: bold;
  }
  @container (max-width:345px) {
    footer {
      padding: 8px;
      gap: 3px;
    }
    .action {
      gap: 2px;
    }
    .boxed {
      padding: 5px;
    }
    .date {
      font-size: 11px;
    }
  }
</style>
