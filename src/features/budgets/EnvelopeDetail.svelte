<script module lang="ts">
  import type { PeriodScope } from './envelopePeriods';
  import type { Movement } from './budgetSeries';

  // Keep only the active envelope's controls while visiting its transactions.
  let tab = $state<number | null>(null);
  let range = $state(0);
  let selectedDate = $state<string | null>(null);
  let scope = $state<PeriodScope>('period');
  let targetPage = $state<number | null>(null);
  let estimates = $state<Movement[]>([]);
  let included = $state(true);
  let nextId = 0;
</script>

<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
    divRoundHalfToEven,
    defaultDisplayDecimals,
  } from '../../lib/decimal';
  import EnvelopeActivity from './EnvelopeActivity.svelte';
  import {
    buildSeries,
    byDate,
    loadEnvelopeSeries,
    autoAllocationNotice,
    projectedAllocations,
    fmt,
    stamp,
    positive,
    maxAmount,
    type Point,
  } from './budgetSeries';
  import { envelopeHorizon, envelopePeriods, periodLabel } from './envelopePeriods';
  import PeriodPicker from './PeriodPicker.svelte';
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
    onDrillActivity: (selection: BudgetEnvelopeEvaluationDto) => void;
  } = $props();
  const asOf = $derived(overview.asOfDate);
  const currency = $derived(env.currency);
  const money = (amount: string | null) => fmt(amount, currency);
  const pool = $derived(overview.pools.find((p) => p.currency === currency));
  const cadence = $derived(formatCadenceLabel(env.cadence, env.periodStart, env.periodEnd));
  const total = $derived(env.cadence.kind === 'total');
  const actualDate = $derived(asOf === todayIso() ? t('Available today') : t('Available'));
  const tabs = $derived([t('Upcoming'), t('Activity'), t('Allocations'), t('Targets')] as const);
  function changeView(view: PeriodScope, date: string | null = selectedDate) {
    scope = view;
    selectedDate = date;
    highlight = null;
    draft = null;
    range = 0;
    targetPage = null;
    if (tab === 0 && view === 'history') tab = 1;
  }
  let activity = $state.raw<Movement[]>([]);
  let highlight = $state<string | null>(null);
  let loadingActivity = $state(true);
  let activityError = $state('');
  let loadingProjection = $state(false);
  let projectionError = $state('');
  let projection = $state.raw<Movement[]>([]);
  const busy = $derived(loadingActivity || loadingProjection);
  const error = $derived(activityError || projectionError);
  // Loading placeholders can clamp the initial scroll until the full list is rendered.
  let viewport: HTMLDivElement;
  let pendingTop = ledger.restoredScrollTop('detail');
  let draft = $state<Movement | null>(null);
  let invalid = $state('');
  if (!ledger.restoring) {
    tab = null;
    changeView('period', null);
    estimates = [];
    included = true;
    nextId = 0;
  }
  $effect(() => {
    const task = new AbortController();
    const snapshot = overview;
    const selected = env;
    if (beforeBudget && selected.cadence.kind !== 'total') return;
    loadingActivity = true;
    activityError = '';
    activity = [];
    loadEnvelopeSeries(
      ledger.api,
      snapshot,
      selected,
      task.signal,
      selected.cadence.kind !== 'total',
    )
      .then((data) => {
        if (task.signal.aborted) return;
        activity = data;
        loadingActivity = false;
      })
      .catch((e) => {
        if (!task.signal.aborted) {
          activityError = String(e);
          loadingActivity = false;
        }
      });
    return () => task.abort();
  });
  function editExpected(row?: Movement) {
    invalid = '';
    draft = row
      ? { ...row }
      : { date: earliestDue, name: '', amount: '', series: 0, estimate: ++nextId };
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
      draft.date < earliestDue ||
      (!timeline && env.periodStart && draft.date < env.periodStart) ||
      (timeline ? draft.date > end : env.periodEnd && draft.date > env.periodEnd)
    ) {
      invalid = t('Enter a name, a future date in this period and a positive amount.');
      return;
    }
    estimates = [
      ...estimates.filter((t) => t.estimate !== draft!.estimate),
      { ...draft, amount: formatExactDecimal(parsed) },
    ];
    draft = null;
    included = true;
  }
  const beforeBudget = $derived(
    overview.budgetStartDate !== null && overview.budgetStartDate > asOf,
  );
  const projectEnd = $derived(
    overview.projects.find((p) => p.name === env.project)?.endDate ?? null,
  );
  const horizon = $derived(
    !env.autoAllocateRules?.length ||
      env.cadence.kind === 'total' ||
      beforeBudget ||
      scope === 'history'
      ? null
      : envelopeHorizon(env.cadence, asOf, selectedDate ?? asOf, activity.at(-1)?.date, projectEnd)
          .end,
  );
  $effect(() => {
    projection = [];
    projectionError = '';
    loadingProjection = false;
    if (loadingActivity || activityError || !horizon || horizon <= asOf) return;
    let current = true;
    loadingProjection = true;
    void projectedAllocations(ledger.api, overview, env.id, horizon)
      .then((rows) => {
        if (current) projection = rows;
      })
      .catch((err) => {
        if (current) projectionError = String(err);
      })
      .finally(() => {
        if (current) loadingProjection = false;
      });
    return () => {
      current = false;
    };
  });
  $effect(() => {
    if (!pendingTop || busy) return;
    viewport.scrollTop = pendingTop;
    pendingTop = 0;
  });
  const allEvents = $derived(
    [...activity, ...projection, ...(included ? estimates : [])].sort(byDate),
  );
  const notice = $derived(autoAllocationNotice(env));
  const timeline = $derived(
    env.cadence.kind === 'total' || beforeBudget
      ? null
      : envelopePeriods(
          env.cadence,
          env.target,
          asOf,
          overview.budgetStartDate,
          allEvents,
          selectedDate ?? asOf,
          scope,
          projectEnd,
        ),
  );
  const aggregate = $derived(!!timeline && scope !== 'period');
  const isCurrent = $derived(!timeline || (!aggregate && timeline.current === timeline.period.k));
  const events = $derived(timeline?.rows ?? allEvents);
  const start = $derived(
    timeline?.from ??
      [env.periodStart ?? events[0]?.date ?? nudgeIsoDate(asOf, -90), asOf].sort()[0]!,
  );
  const end = $derived(
    timeline?.to ??
      [
        env.periodEnd ?? [events.at(-1)?.date ?? asOf, nudgeIsoDate(asOf, 90)].sort()[1]!,
        asOf,
      ].sort()[1]!,
  );
  const future = $derived(start > asOf);
  const past = $derived(end < asOf);
  const earliestDue = $derived(future ? start : nudgeIsoDate(asOf, 1));
  const from = $derived(range ? [start, nudgeIsoDate(asOf, -range)].sort()[1]! : start);
  const to = $derived(range ? [end, nudgeIsoDate(asOf, range)].sort()[0]! : end);
  const opening = $derived<[string, string, string]>(['0', '0', env.target]);
  const days = $derived(timeline?.days ?? buildSeries(events, start, asOf, end, opening));
  const points = $derived(range && !timeline ? buildSeries(events, from, asOf, to, opening) : days);
  const carry = $derived(isCurrent ? env.carryoverIn : (timeline?.carry ?? '0'));
  const targetSize = 12;
  const targetStart = $derived(
    timeline
      ? Math.max(
          timeline.first,
          Math.min(
            timeline.last - targetSize + 1,
            targetPage ?? (aggregate ? timeline.current : timeline.period.k) - 3,
          ),
        )
      : 0,
  );
  const targets = $derived(
    timeline
      ? Array.from({ length: Math.min(targetSize, timeline.last - targetStart + 1) }, (_, i) =>
          timeline!.summary(targetStart + i),
        )
      : [],
  );
  const dayMap = $derived(new Map(days.map((d) => [d.date, d])));
  const upcoming = $derived(events.filter((e) => e.date > asOf && e.series === 0));
  const activeTab = $derived(tab ?? (future || upcoming.length ? 0 : 1));
  const rows = $derived(
    activeTab === 0
      ? upcoming
      : events
          .filter((e) => e.series === activeTab - 1 && (activeTab === 2 || e.date <= asOf))
          .reverse(),
  );
  const known = $derived(
    env.available !== null && !allEvents.some((e) => e.pending && e.date <= end),
  );
  const scheduled = $derived(
    upcoming.reduce((sum, e) => (e.estimate ? sum : add(sum, e.amount)), '0'),
  );
  const completeSchedule = $derived(
    !isCurrent || isZeroWire(sub(scheduled, env.scheduledInPeriod)),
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
    if (total || aggregate || isZeroWire(p.values[2])) return positive(net);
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
  const visibleEstimates = $derived(
    estimates.filter((e) => !timeline || (e.date >= start && e.date <= end)),
  );
  const expected = $derived(visibleEstimates.reduce((sum, e) => add(sum, e.amount), '0'));
  const targetGap = $derived(
    positive(sub(env.target, total ? env.cumulativeAssigned : env.periodAssigned)),
  );
  const last = $derived(days.at(-1)!);
  function average(value: string, count: number) {
    const parsed = parseExactDecimal(value)!;
    const scale = defaultDisplayDecimals(currency);
    return formatExactDecimal({
      mantissa: divRoundHalfToEven(
        parsed.mantissa * 10n ** BigInt(scale),
        BigInt(count) * 10n ** BigInt(parsed.scale),
      ),
      scale,
    });
  }
  const displayedSpent = $derived(isCurrent ? env.periodActivity : known ? last.values[0] : null);
  const displayedAssigned = $derived(isCurrent ? env.periodAssigned : last.values[1]);
  const displayedTarget = $derived(timeline?.target ?? env.target);
  const remaining = $derived(
    isCurrent ? env.available : !known ? null : aggregate ? balance(last) : allowance(last),
  );
  const periodIds = $derived(
    isCurrent
      ? env.periodActivityTxIds
      : [
          ...new Set(
            events.flatMap((e) =>
              e.series === 0 && e.transactionId && e.date <= asOf ? [e.transactionId] : [],
            ),
          ),
        ],
  );
  function drill() {
    onDrillActivity(
      isCurrent
        ? env
        : { ...env, periodStart: start, periodEnd: end, periodActivityTxIds: periodIds },
    );
  }
  const canChange = $derived(!mutationsLocked && !env.archived);
  const headings = $derived(
    activeTab === 0
      ? [t('Due date'), t('Payment'), t('Amount'), t('Day-end balance'), t('Total to add')]
      : activeTab === 2
        ? [t('Date'), t('Allocation'), t('Amount'), t('Assigned to date'), t('Available')]
        : [t('Period'), t('Rule'), t('Target'), t('Assigned'), t('To target')],
  );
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
      title={t('Back to envelopes (Esc)')}
      ><Icon name="chevron-left" />{env.project ?? t('General')}</button
    >
    <span>/</span>
    <h1>{env.name}</h1>
    <span class="meta"
      >{currency} · {cadence.badge}{#if total}
        · {cadence.windowLabel}{/if}</span
    >
    <div class="actions">
      <button
        class="plain"
        aria-label={t('Previous envelope')}
        disabled={!canPrevious}
        onclick={onPrevious}><Icon name="chevron-left" /></button
      >
      <button class="plain" aria-label={t('Next envelope')} disabled={!canNext} onclick={onNext}
        ><Icon name="chevron-right" /></button
      >
      <button data-testid={'envelope-edit-' + env.id} disabled={mutationsLocked} onclick={onEdit}
        ><Icon name="edit" />{t('Edit')}</button
      >
      {#if !env.archived}<button
          class="primary"
          data-testid={'envelope-allocate-' + env.id}
          disabled={mutationsLocked || beforeBudget}
          onclick={() => onAllocate()}
          ><Icon name="arrows-exchange" />{isCurrent
            ? t('Allocate')
            : t('Allocate · {0}', stamp(asOf))}</button
        >{/if}
    </div>
  </header>
  <div class="scroll" data-back-scroll="detail" bind:this={viewport}>
    {#if beforeBudget && !total}
      <p class="before-start">
        {t('Budget tracking begins {0}.', stamp(overview.budgetStartDate!, true))}
      </p>
    {:else}
      <div class="sheet">
        <section class="analysis">
          {#if timeline}
            <PeriodPicker {timeline} {scope} {changeView} {isCurrent} />
          {/if}
          <div class="metrics">
            <div class="spent">
              <span>{future || (aggregate && end > asOf) ? t('Projected spend') : t('Spent')}</span
              ><button
                class="plain"
                data-testid={'envelope-activity-' + env.id}
                title={t('View period transactions')}
                disabled={!periodIds.length}
                onclick={drill}>{money(displayedSpent)}</button
              >
              {#if !known}<small
                  >{t(
                    '{0} confirmed',
                    money(isCurrent ? env.confirmedSpent : last.values[0]),
                  )}</small
                >
              {:else if !total && isNegativeWire(carry)}<small
                  >{t('Carry-in {0}', money(neg(carry)))}</small
                >{/if}
              {#if total && env.cumulativeActivity !== null && !isZeroWire(sub(env.cumulativeActivity, env.confirmedSpent))}<small
                  data-testid={'envelope-lifetime-activity-' + env.id}
                  >{t('lifetime {0}', money(env.cumulativeActivity))}</small
                >{/if}
            </div>
            <div class="assigned">
              <span
                >{future || (aggregate && end > asOf) ? t('Planned funding') : t('Assigned')}</span
              ><strong>{money(displayedAssigned)}</strong>
              {#if !total && !isNegativeWire(carry) && !isZeroWire(carry)}<small
                  >{t('Carry-in {0}', money(carry))}</small
                >{/if}
              {#if total && !isZeroWire(sub(env.cumulativeAssigned, env.periodAssigned))}<small
                  >{t('lifetime {0}', money(env.cumulativeAssigned))}</small
                >{/if}
            </div>
            <div class="target">
              <span>{aggregate ? t('Total target') : t('Target')}</span><strong
                >{money(displayedTarget)}</strong
              >
            </div>
            <div>
              <span
                >{isCurrent
                  ? actualDate
                  : aggregate
                    ? t('Net balance')
                    : future
                      ? t('Projected left')
                      : t('Available at end')}</span
              ><strong
                class:positive={known && remaining !== null && !isNegativeWire(remaining)}
                class:negative={remaining !== null && isNegativeWire(remaining)}
                data-testid={'envelope-available-' + env.id}>{money(remaining)}</strong
              >
            </div>
          </div>
          <div class="plotbar">
            <h2>
              {aggregate
                ? timeline!.count + (timeline!.count === 1 ? t(' period') : t(' periods'))
                : t('Cumulative totals')}
            </h2>
            {#if !known}<span>{t('Known amounts only')}</span>{/if}
            {#if end > asOf}<span class="key">{t('Projected')}</span>{/if}
            {#if outlook.first && forecast}<span class="hatch">{t('Shortfall')}</span>{/if}
            {#if total}<label
                >{t('Range')}
                <select aria-label={t('Chart period')} bind:value={range}>
                  <option value={0}>{t('Full period')}</option><option value={90}
                    >{t('± 90 days')}</option
                  ><option value={30}>{t('± 30 days')}</option>
                </select></label
              >{/if}
          </div>
          {#if error}<p role="alert">{error}</p>{:else if busy}<p>
              {t('Loading activity…')}
            </p>{:else}
            <BudgetPlot {points} {asOf} {currency} bind:highlight />
          {/if}
        </section>
        <section class="outlook">
          {#if !isCurrent && timeline}
            {#if aggregate}
              <h2>{t('Per period')}</h2>
              {@render pair(
                t('Average spending'),
                known ? average(last.values[0], timeline.count) : null,
              )}
              {@render pair(t('Average funding'), average(last.values[1], timeline.count))}
              {@render pair(t('Target'), env.target)}
              <div class="sum">
                {@render pair(
                  t('Target less spending'),
                  known ? sub(displayedTarget, last.values[0]) : null,
                  true,
                )}
              </div>
            {:else}
              <h2>{past ? t('Period close') : t('Period forecast')}</h2>
              {@render pair(t('Carry-in'), known ? carry : null)}
              {@render pair(t('Net allocations'), timeline.period.net)}
              {@render pair(
                t('Spending'),
                timeline.period.used === null ? null : neg(timeline.period.used),
              )}
              <div class="sum">
                {@render pair(
                  end > asOf ? t('Projected balance') : t('Closing balance'),
                  known ? balance(last) : null,
                  true,
                )}
              </div>
            {/if}
            {#if end > asOf}
              <div class="due">
                {@render pair(t('Scheduled'), neg(scheduled))}
                {#if visibleEstimates.length}<label class="pair"
                    ><span><input type="checkbox" bind:checked={included} /> {t('Expected')}</span
                    ><b class:off={!included}>{money(neg(expected))}</b></label
                  >{/if}
                {@render pair(t('To cover payments'), forecast ? outlook.need : null)}
              </div>
            {/if}
            {#if !aggregate}{@render pair(t('To reach target'), timeline.period.gap)}{/if}
            {@render pair(t('Ready · {0}', stamp(asOf)), pool?.readyToAssign ?? null)}
          {:else}
            <h2>{t('Funding outlook')}</h2>
            {#if notice}
              <div class="due text-warning" data-testid="envelope-funding-notice">
                {notice.label}
                <strong>{money(notice.amount)} {currency}</strong>
                {#if canChange && !isNegativeWire(notice.amount)}
                  <button onclick={() => onAllocate(notice.amount)}
                    >{t('Allocate {0}', money(notice.amount))}<Icon
                      name="arrows-exchange"
                    /></button
                  >
                {/if}
              </div>
            {/if}
            {@render pair(actualDate, env.available)}
            {@render pair(t('Scheduled'), neg(env.scheduledInPeriod))}
            {#if visibleEstimates.length}<label class="pair"
                ><span><input type="checkbox" bind:checked={included} /> {t('Expected')}</span><b
                  class:off={!included}>{money(neg(expected))}</b
                ></label
              >{/if}
            <div class="sum">
              {@render pair(t('After payments'), forecast ? allowance(last) : null, true)}
            </div>
            <div class="due">
              {#if !forecast}{busy
                  ? t('Loading…')
                  : t('Review payments to complete this forecast.')}
              {:else if outlook.first}
                {outlook.first.date === asOf
                  ? t('Current shortfall')
                  : t('First shortfall · {0}', stamp(outlook.first.date, true))}
                {@const gap = neg(balance(outlook.first))}
                <strong class="negative">{money(gap)} {currency}</strong>
                {#if canChange}<button onclick={() => onAllocate(gap)}
                    >{t('Allocate {0}', money(gap))}<Icon name="arrows-exchange" /></button
                  >{/if}
              {:else if upcoming.length}<span class="positive"
                  >{t('All planned payments covered.')}</span
                >
              {:else}{t('No planned payments.')}{/if}
            </div>
            {@render pair(t('To cover all payments'), forecast ? outlook.need : null)}
            {@render pair(t('To reach target'), targetGap)}
            {@render pair(t('Ready to assign · {0}', currency), pool?.readyToAssign ?? null)}
          {/if}
        </section>
        <section class="records" data-testid="envelope-records">
          <div class="tabs">
            {#each tabs as name, i}<button
                class="plain"
                aria-pressed={activeTab === i}
                onclick={() => (tab = i)}>{name}</button
              >{/each}
            {#if activeTab === 0 && end > asOf && !env.archived}<button
                class="add"
                onclick={() => editExpected()}
                ><Icon name="plus" size={13} />{t('Expected expense')}</button
              >{/if}
          </div>
          {#if draft && activeTab === 0}
            <form onsubmit={saveExpected}>
              <label>{t('Payment')}<input bind:value={draft.name} required /></label>
              <label
                >{t('Due date')}<input
                  type="date"
                  min={earliestDue}
                  max={timeline ? end : (env.periodEnd ?? undefined)}
                  bind:value={draft.date}
                  required
                /></label
              >
              <label
                >{t('Amount · {0}', currency)}<input
                  inputmode="decimal"
                  bind:value={draft.amount}
                  required
                /></label
              >
              <button type="submit" class="primary">{t('Preview')}</button>
              <button type="button" onclick={() => (draft = null)}>{t('Cancel')}</button>
              {#if estimates.some((t) => t.estimate === draft?.estimate)}<button
                  type="button"
                  onclick={() => {
                    estimates = estimates.filter((t) => t.estimate !== draft?.estimate);
                    draft = null;
                  }}>{t('Remove')}</button
                >{/if}
              <small>{t('Preview only. Cleared when you leave this envelope.')}</small>
              {#if invalid}<p role="alert">{invalid}</p>{/if}
            </form>
          {/if}
          {#if activeTab === 2}<button class="plain accent" onclick={onHistory}
              >{env.autoAllocateRules?.length
                ? t('Manage manual allocations')
                : t('Manage allocations')}
              <Icon name="chevron-right" size={13} /></button
            >{/if}
          {#if activeTab === 3 && timeline}
            <div class="scroller">
              <table class="periods">
                <thead
                  ><tr
                    ><th>{t('Period')}</th><th>{t('Spent')}</th><th>{t('Net assigned')}</th><th
                      title={t('Current target applied to each period')}>{t('Current target')}</th
                    ><th>{t('To target')}</th></tr
                  ></thead
                >
                <tbody>
                  {#each targets as row (row.k)}
                    <tr
                      class:chosen={!aggregate && row.k === timeline.period.k}
                      class:planned={row.start > asOf || (scope === 'all' && row.end > asOf)}
                      title={row.start > asOf || (scope === 'all' && row.end > asOf)
                        ? t('Includes projections')
                        : undefined}
                    >
                      <td
                        ><button
                          class="plain accent"
                          onclick={() => changeView('period', row.start)}
                          >{periodLabel(row.start, row.end)}</button
                        ></td
                      >
                      <td>{money(row.used)}</td><td>{money(row.net)}</td><td>{money(env.target)}</td
                      ><td>{money(row.gap)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if timeline.last - timeline.first + 1 > targetSize}
              <div class="pages">
                <button
                  disabled={targetStart === timeline.first}
                  onclick={() => (targetPage = targetStart - targetSize)}>{t('Earlier')}</button
                >
                <button
                  disabled={targetStart + targets.length > timeline.last}
                  onclick={() => (targetPage = targetStart + targetSize)}>{t('Later')}</button
                >
              </div>
            {/if}
          {:else if activeTab === 1}
            {#if rows.length}
              <EnvelopeActivity
                project={env.project}
                {rows}
                {dayMap}
                {known}
                {allowance}
                {currency}
                expectedVersion={overview.snapshotVersion}
                bind:highlight
              />
            {:else if !busy && !error}
              <p>{t('No {0} this period.', t('recorded spending'))}</p>
            {/if}
          {:else}
            <div class="scroller">
              {#if activeTab === 3 || rows.length}
                <table>
                  <thead
                    ><tr
                      >{#each headings as heading}<th>{heading}</th>{/each}</tr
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
                          class:urgent={forecast &&
                            activeTab === 0 &&
                            outlook.first?.date === row.date}
                          class:planned={activeTab === 2 && row.date > asOf}
                          onpointerenter={() => (highlight = row.date)}
                          onpointerleave={() => (highlight = null)}
                        >
                          <td>{stamp(row.date, true)}</td>
                          <td>
                            {#if row.estimate}<button
                                class="plain accent"
                                onclick={() => editExpected(row)}
                                >{t('{0} · Expected', row.name)}
                                <Icon name="edit" size={12} /></button
                              >
                            {:else}{row.name}{/if}
                          </td>
                          <td>{money(row.pending ? null : row.amount)}</td>
                          <td
                            >{money(
                              activeTab === 0 ? (known ? balance(point) : null) : point.values[1],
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
                  {t(
                    'No {0} this period.',
                    activeTab === 0 ? t('upcoming payments') : t('allocations'),
                  )}
                </p>{/if}
            </div>
          {/if}
        </section>
        <section class="rules">
          <h2>{t('Envelope details')}</h2>
          {@render pair(
            isCurrent ? t('Reserved · {0}', currency) : t('Reserved · {0}', stamp(asOf)),
            env.reserved,
          )}
          {#if !total && isCurrent}{@render pair(t('Carry-in'), env.carryoverIn)}{/if}
          <button
            class="plain accent"
            data-testid={'envelope-payments-' + env.id}
            onclick={onResolve}
            >{env.isComplete ? t('Payments & balances') : t('Review pending payments')}
            <Icon name="chevron-right" size={13} /></button
          >
          <button
            class="plain accent"
            data-testid={'envelope-history-' + env.id}
            onclick={onHistory}
            >{t('Allocation history')} <Icon name="chevron-right" size={13} /></button
          >
          <hr />
          <b
            >{env.categories.length
              ? env.categories.length +
                (env.categories.length === 1 ? t(' category') : t(' categories'))
              : env.matchAllOutflows
                ? t('All outflows')
                : t('Savings')}</b
          >
          {#each env.categories as path}<div class="path">{path}</div>{/each}
          <div class="manage">
            <button
              class="plain"
              data-testid={'envelope-archive-' + env.id}
              disabled={mutationsLocked}
              onclick={onArchive}
              >{t('{0} envelope', env.archived ? t('Restore') : t('Archive'))}</button
            >
            {#if isZeroWire(env.cumulativeAssigned)}<button
                class="plain negative"
                data-testid={'envelope-delete-' + env.id}
                disabled={mutationsLocked}
                onclick={onDelete}>{t('Delete envelope')}</button
              >{/if}
          </div>
        </section>
      </div>
    {/if}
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
  .before-start {
    padding: var(--pad);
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
  .periods td:nth-child(2),
  .periods th:nth-child(2) {
    text-align: right;
    min-width: 0;
  }
  .periods .chosen {
    background: var(--bg-paper);
    box-shadow: inset 3px 0 var(--accent-primary);
  }
  .periods td:first-child {
    padding-left: 10px;
  }
  .periods .planned td:first-child button::after {
    content: '';
    width: 15px;
    border-top: 2px dashed var(--text-muted);
  }
  .periods .chosen button {
    font-weight: bold;
  }
  .pages {
    display: flex;
    justify-content: space-between;
    padding: 10px 0;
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
  :where(.scroller) table {
    width: 100%;
    text-align: right;
    font-size: 13px;
  }
  :where(.scroller) :is(th, td) {
    padding: 10px 6px;
    border-bottom: 1px dashed var(--border-default);
    white-space: nowrap;
  }
  :where(.scroller) th {
    color: var(--text-muted);
    font-size: 12px;
    border-bottom-style: solid;
  }
  :where(.scroller) :is(td, th):is(:first-child, :nth-child(2)) {
    text-align: left;
    padding-left: 0;
  }
  :where(.scroller) td:nth-child(2) {
    white-space: normal;
    overflow-wrap: anywhere;
    min-width: 125px;
    max-width: 290px;
  }
  :where(.scroller) td button {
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
  :where(.scroller) tbody tr:hover {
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
