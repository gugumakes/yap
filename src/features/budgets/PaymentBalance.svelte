<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type {
    BudgetEnvelopeEvaluationDto,
    BudgetOverviewDto,
    ResolutionItem,
  } from '../../api/types';
  import { computeReadOnlyRatio, isNegativeWire, isZeroWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import { fmt } from './budgetSeries';
  import { paymentBalance } from './payment';
  let {
    overview,
    env,
    item,
  }: { overview: BudgetOverviewDto; env: BudgetEnvelopeEvaluationDto; item: ResolutionItem } =
    $props();
  let amount = $state<{ before: string; after: string } | null>(null);
  let loading = $state(true);
  $effect(() => {
    const controller = new AbortController();
    loading = true;
    amount = null;
    paymentBalance(ledger.api, overview, env, item, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) amount = result;
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });
</script>

<div class="flex flex-wrap items-baseline justify-between gap-2" data-testid="payment-balance">
  <strong title={t('Envelope balance')}>{env.name}</strong>
  {#if amount}
    <span class="num text-ink-muted"
      >{fmt(amount.before, env.currency)} <span class="mx-2">→</span>
      <span
        class="ink-display text-amount text-ink"
        class:text-negative={isNegativeWire(amount.after)}
        >{fmt(amount.after, env.currency)} {env.currency}</span
      >
    </span>
  {:else}
    <span class="text-ink-muted">{loading ? '…' : t('Balance pending')}</span>
  {/if}
</div>
{#if amount && !isZeroWire(amount.before) && !isNegativeWire(amount.before)}
  {@const steps = isNegativeWire(amount.after)
    ? 0
    : Math.round(Number(computeReadOnlyRatio(amount.before, amount.after, 6)) * 20)}
  <div class="mt-4 flex gap-[3px]" aria-hidden="true">
    {#each Array(20) as _, i}
      <span class="h-2.5 flex-1 {i < steps ? 'bg-ink' : 'bg-surface-subtle'}"></span>
    {/each}
  </div>
{/if}
