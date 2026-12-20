<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { CurrencyAmount, TransactionDto } from '../../api/types';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
  } from '../../lib/decimal';
  import { parsePostingAccountDisplay, rootDotClass } from '../../lib/ledger/account';
  import { formatCompactCurrencyList } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';
  import type { AnalyzedAccountTx, AnalyzedPosting } from './accountAnalysis';

  let {
    tx,
    analyzed,
    colSpan,
    knownOwners,
    ownerEmojis,
  }: {
    tx: TransactionDto;
    analyzed: AnalyzedAccountTx;
    colSpan: number;
    knownOwners: ReadonlySet<string>;
    ownerEmojis: Readonly<Record<string, string>>;
  } = $props();
</script>

{#snippet poolSideCard(
  title: string,
  totals: CurrencyAmount[],
  legs: AnalyzedPosting[],
  kind: 'source' | 'allocation',
)}
  {@const isAllocation = kind === 'allocation'}
  {@const showCoBadge =
    analyzed.topology === 'pool-m-n' &&
    analyzed.selfPostings.some((s) =>
      isAllocation ? s.exactAmount.mantissa > 0n : s.exactAmount.mantissa < 0n,
    )}
  <div class="rounded-[2px] border border-border bg-slip p-2">
    <div
      class="mb-1 flex items-center justify-between border-b border-dashed border-border pb-1 font-mono text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
    >
      <span>{title}</span>
      <span>{formatCompactCurrencyList(totals, { showPlus: isAllocation })}</span>
    </div>
    <div class="space-y-0.5">
      {#each legs as leg, lIdx (lIdx)}
        {@const lInfo = parsePostingAccountDisplay(leg.posting.account, knownOwners, ownerEmojis)}
        <div
          class="flex items-center justify-between gap-2 rounded-[1.5px] border px-1.5 py-1 text-note {leg.isSelf
            ? 'border-accent/55 bg-accent-soft'
            : 'border-transparent'}"
        >
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(lInfo.rootType)}"
            ></span>
            {#if lInfo.ownerEmoji}
              <span class="shrink-0 text-body leading-none">{lInfo.ownerEmoji}</span>
            {/if}
            <button
              type="button"
              onclick={() => void ledger.openAccountView(leg.posting.account)}
              class="truncate text-left hover:text-accent {leg.isSelf
                ? 'font-bold text-ink'
                : 'text-ink-secondary'}"
              title={leg.posting.account}
            >
              {leg.posting.account}
            </button>
            {#if leg.isSelf}
              <span
                class="num shrink-0 rounded-[1.5px] border border-dashed border-accent/60 bg-slip px-1 text-caption font-bold text-accent"
              >
                {t('THIS')}
              </span>
            {:else if showCoBadge}
              <span
                class="num shrink-0 rounded-[1.5px] border border-dashed border-border-strong bg-paper px-1 text-caption font-bold text-ink-muted"
              >
                {isAllocation ? t('CO-LEG') : t('CO-PAYER')}
              </span>
            {/if}
            {#if leg.posting.payee}
              <span class="truncate text-caption text-ink-muted">@{leg.posting.payee}</span>
            {/if}
            {#if isAllocation && leg.posting.memo}
              <span class="truncate text-caption text-ink-muted">· {leg.posting.memo}</span>
            {/if}
          </div>
          <span class="num shrink-0 font-bold {isAllocation ? 'text-positive' : 'text-negative'}">
            {formatAmountDisplay(formatExactDecimal(leg.exactAmount), {
              showPlus: isAllocation,
              minDecimals: defaultDisplayDecimals(leg.posting.currency),
            })}
            <span class="ml-0.5 text-caption text-ink-muted">{leg.posting.currency}</span>
          </span>
        </div>
      {/each}
    </div>
  </div>
{/snippet}

<tr class="bg-paper" data-testid="balanced-journal-drawer">
  <td colspan={colSpan} class="px-4 py-2">
    <div
      class="rounded-[2px] border border-dashed border-exchange/65 bg-exchange-soft/45 px-3 py-2.5"
    >
      <div
        class="mb-2 flex items-center justify-between border-b border-dashed border-exchange/40 pb-1 font-mono text-caption text-exchange"
      >
        <span class="font-bold">
          {t('COMPLETE BALANCED JOURNAL · tx #{0}', tx.id)}
          {#if analyzed.topology === 'pool-m-n'}
            {t('(Unattributed M:N Pool)')}
          {:else if analyzed.topology === 'fx-exchange'}
            {t('(Multi-Currency Exchange)')}
          {/if}
        </span>
        <span class="font-bold text-positive">
          {analyzed.isBalancedSingleCurrency ? 'Σ = 0.00 ✓' : t('Balanced ✓')}
        </span>
      </div>

      <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {@render poolSideCard(
          t('Sources (− Outflow)'),
          analyzed.sourceTotalsByCurrency,
          analyzed.sources,
          'source',
        )}
        {@render poolSideCard(
          t('Allocations (+ Inflow)'),
          analyzed.allocationTotalsByCurrency,
          analyzed.allocations,
          'allocation',
        )}
      </div>
    </div>
  </td>
</tr>
