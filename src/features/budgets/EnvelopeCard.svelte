<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { BudgetEnvelopeEvaluationDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { compareExact, isZeroWire, parseExactDecimal, pow10 } from '../../lib/decimal';
  import { autoAllocationNotice, fmt } from './budgetSeries';
  import { formatCadenceLabel } from '../../lib/ledger/budget';

  let {
    env,
    onOpen,
    onStep,
  }: {
    env: BudgetEnvelopeEvaluationDto;
    onOpen: () => void;
    onStep: (direction: number) => void;
  } = $props();

  const spent = $derived(fmt(env.periodActivity, env.currency));
  const assigned = $derived(fmt(env.periodAssigned, env.currency));
  const target = $derived(fmt(env.target, env.currency));
  const available = $derived(fmt(env.available, env.currency));
  const cadence = $derived(formatCadenceLabel(env.cadence, env.periodStart, env.periodEnd));
  const pending = $derived(Object.values(env.pendingCounts).reduce((sum, count) => sum + count, 0));
  const notice = $derived(autoAllocationNotice(env));
  const short = $derived(
    env.available !== null &&
      (compareExact(
        parseExactDecimal(env.periodActivity ?? '0')!,
        parseExactDecimal(env.periodAssigned)!,
      ) > 0 ||
        compareExact(parseExactDecimal(env.scheduledInPeriod)!, parseExactDecimal(env.available)!) >
          0),
  );
  const label = $derived(
    [
      env.name,
      cadence.badge,
      cadence.windowLabel,
      env.currency,
      t('Available {0}', available),
      t('Spent {0}', spent),
      t('Assigned {0}', assigned),
      t('Target {0}', target),
      env.archived && t('Archived'),
      pending && t('{0} pending', pending),
      !isZeroWire(env.carryoverIn) && t('Carry {0}', fmt(env.carryoverIn, env.currency)),
      !isZeroWire(env.scheduledInPeriod) &&
        t('Scheduled {0}', fmt(env.scheduledInPeriod, env.currency)),
      short && t('Funding shortfall'),
      notice && notice.label + ' ' + fmt(notice.amount, env.currency),
    ]
      .filter(Boolean)
      .join(' · '),
  );

  // All three marks use the same zero and maximum. Only the CSS width is rounded.
  const track = $derived.by(() => {
    const values = [env.periodActivity ?? env.confirmedSpent, env.periodAssigned, env.target].map(
      (v) => parseExactDecimal(v)!,
    );
    const scale = Math.max(...values.map((v) => v.scale));
    const amounts = values.map((v) => (v.mantissa > 0n ? v.mantissa * pow10(scale - v.scale) : 0n));
    const max = amounts.reduce((a, b) => (a > b ? a : b));
    const position = (value: bigint) => (max ? Number((value * 10000n) / max) / 100 : 0);
    return {
      spent: position(amounts[0]!),
      assigned: position(amounts[1]!),
      target: position(amounts[2]!),
      empty: max === 0n,
    };
  });
</script>

<button
  type="button"
  class="slip"
  class:archived={env.archived}
  aria-label={label}
  title={label}
  data-testid={`envelope-row-${env.id}`}
  data-envelope-name={env.name}
  data-envelope-id={env.id}
  onclick={onOpen}
  onkeydown={(event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      onStep(event.key === 'ArrowDown' ? 1 : -1);
    }
  }}
>
  <span class="top">
    <strong>{env.name}</strong>
    {#if !env.archived && (pending || short || notice)}
      <Icon name="alert-triangle" size={14} class={pending ? 'text-warning' : 'text-negative'} />
    {/if}
    <span class="balance">
      <small>{env.currency}</small>
      <b
        class:positive={env.available !== null && !isZeroWire(env.available)}
        class:pending={env.available === null}>{available}</b
      >
    </span>
  </span>
  <span class="track" class:unused={track.empty} aria-hidden="true">
    <i class="assigned" style:width={track.assigned + '%'}></i>
    <i class="spent" style:width={track.spent + '%'}></i>
    {#if track.spent > track.assigned}
      <i
        class="gap"
        style:left={track.assigned + '%'}
        style:width={track.spent - track.assigned + '%'}
      ></i>
    {/if}
    {#if track.assigned > 0 && track.assigned < 100}
      <i class="stop" style:left={track.assigned + '%'}></i>
    {/if}
    {#if track.target > 0}
      <i class="target" style:left={track.target + '%'}></i>
    {/if}
  </span>
  <span class="values">
    <span title={t('Spent · {0} {1}', spent, env.currency)}>{spent}</span>
    <span title={t('Assigned · {0} {1}', assigned, env.currency)}>{assigned}</span>
    <span title={t('Target · {0} {1}', target, env.currency)}>{target}</span>
  </span>
  {#if notice && !env.archived}
    <span class="mt-1 text-note font-bold text-warning"
      >{notice.label} · {fmt(notice.amount, env.currency)}</span
    >
  {/if}
</button>

<style>
  .slip {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    min-width: 0;
    padding: 12px 14px 10px;
    color: var(--text-primary);
    text-align: left;
    overflow-wrap: anywhere;
    background: var(--bg-slip);
    border: 1px solid var(--border-default);
    border-top-color: var(--border-strong);
    border-radius: 1px;
    box-shadow: 0 1px 2px #1c19160a;
    cursor: pointer;
  }
  .archived {
    background: var(--bg-surface-subtle);
  }
  .archived strong {
    text-decoration: line-through;
  }
  .slip:is(:hover, :focus-visible) {
    border-color: var(--border-strong);
    border-top-color: var(--accent-primary);
  }
  .slip:is(:hover, :focus-visible) strong {
    color: var(--accent-primary);
  }
  @media (hover: hover) and (prefers-reduced-motion: no-preference) {
    .slip {
      transition:
        translate 0.14s,
        box-shadow 0.14s,
        border-color 0.14s;
    }
    .slip:hover {
      translate: 0 -2px;
      box-shadow: 0 3px 6px #1c191614;
    }
    .slip:active {
      translate: 0;
    }
  }
  .top,
  .balance {
    display: flex;
    align-items: center;
    gap: 6px;
    line-height: 1.2;
  }
  .top {
    margin-bottom: 12px;
  }
  strong {
    min-width: 0;
    font-size: var(--card-title, 15px);
  }
  .balance {
    align-items: baseline;
    gap: 5px;
    margin-left: auto;
    max-width: 64%;
    min-width: 0;
    flex: none;
  }
  small {
    font-size: 11px;
    color: var(--text-muted);
  }
  b {
    font-size: var(--card-amount, 19px);
    letter-spacing: -0.04em;
    min-width: 0;
    color: var(--text-muted);
  }
  .positive {
    color: var(--semantic-positive);
  }
  .pending {
    color: var(--semantic-warning);
    font-size: 14px;
  }
  .track {
    height: 7px;
    position: relative;
    display: block;
    margin-top: auto;
    background: var(--bar-open);
  }
  .unused {
    opacity: 0.5;
  }
  .track i {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
  }
  .assigned {
    background: var(--bar-assigned);
  }
  .spent {
    background: var(--bar-spent);
  }
  .gap {
    background: repeating-linear-gradient(
      -45deg,
      var(--semantic-negative) 0 3px,
      var(--semantic-negative-soft) 3px 5px
    );
  }
  .track .target {
    width: 2px;
    transform: translateX(-100%);
    background: var(--bar-marker);
    top: -3px;
    bottom: -3px;
    box-shadow: -1px 0 var(--bg-slip);
  }
  .stop {
    width: 1px;
    background: var(--bg-slip);
    transform: translateX(-1px);
  }
  .values {
    display: flex;
    gap: 4px;
    justify-content: space-between;
    margin-top: 7px;
    font-size: var(--card-values, 13px);
    line-height: 1.3;
    letter-spacing: -0.02em;
    color: var(--spent-ink);
  }
  .values > span {
    min-width: 0;
    flex: 1 1 auto;
  }
  .values > span:nth-child(2) {
    text-align: center;
    color: var(--accent-primary);
  }
  .values > span:last-child {
    text-align: right;
    color: var(--text-secondary);
  }
  @media (min-width: 1390px) and (max-width: 1669px) {
    .slip {
      padding-inline: var(--card-inset, 14px);
    }
    strong {
      letter-spacing: var(--card-tracking, normal);
    }
  }
  @media (max-width: 1350px) {
    .slip {
      padding: 10px 11px 9px;
      --card-title: 14px;
      --card-amount: 17px;
      --card-values: 12px;
    }
  }
  @media (min-width: 741px) and (max-width: 960px) {
    .slip {
      --card-title: 13px;
      --card-values: 11.5px;
    }
    .balance,
    .top {
      gap: 4px;
    }
  }
  @media (max-width: 740px) {
    .slip {
      padding: 12px 14px;
      --card-values: 12.5px;
      --card-amount: 18px;
    }
  }
</style>
