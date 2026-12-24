<script lang="ts">
  import type { ResolutionPart } from '../../api/types';
  import { todayIso } from '../../lib/date';
  import { t } from '../../lib/i18n/index.svelte';
  import { ledger } from '../../state/ledger.svelte';
  import { fmt } from './budgetSeries';
  import { convertedTotal, paymentRates, positiveAmount, setPaymentTotal } from './payment';

  let { part }: { part: ResolutionPart } = $props();
  const rates = $derived(
    part.kind === 'expense' && part.paidCurrency && part.targetCurrency
      ? paymentRates(
          ledger.api,
          ledger.overview,
          part.paidCurrency,
          part.targetCurrency,
          todayIso(),
        ).catch(() => null)
      : null,
  );
</script>

{#if rates && part.targetCurrency && part.paidAmount && positiveAmount(part.paidAmount)}
  {#await rates then quote}
    {@const amount =
      quote && convertedTotal(part.paidAmount, quote.fromRate, quote.toRate, part.targetCurrency)}
    <div class="mt-1 flex flex-wrap items-baseline justify-end gap-x-2 text-note text-ink-muted">
      {#if quote && amount}
        <button
          type="button"
          class="flex flex-wrap justify-end gap-x-2 text-accent hover:underline"
          data-testid="settlement-fill-rate"
          onclick={() => setPaymentTotal(part, amount)}
        >
          {t('Use current rate')}
          {#if part.targetAmount !== amount}
            <span class="num">{fmt(amount, part.targetCurrency)} {part.targetCurrency}</span>
          {/if}
        </button>
        <span class:text-warning={quote.stale}>
          {quote.stale ? t('Stale FX quote') + ' · ' : ''}{quote.date}
        </span>
      {:else if !part.targetAmount}
        {t('No estimate available. Enter the total manually.')}
      {/if}
    </div>
  {/await}
{/if}
