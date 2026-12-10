<script lang="ts">
  import type { CurrencyAmount, TransactionDto } from '../../api/types';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
  } from '../../lib/decimal';
  import { parsePostingAccountDisplay } from '../../lib/ledger/account';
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
  <div class="rounded-[3px] border border-border bg-surface p-2">
    <div
      class="mb-1 flex items-center justify-between border-b border-border pb-1 font-mono text-[9.5px] font-semibold uppercase tracking-wider text-ink-muted"
    >
      <span>{title}</span>
      <span>{formatCompactCurrencyList(totals, { showPlus: isAllocation })}</span>
    </div>
    <div class="space-y-0.5">
      {#each legs as leg, lIdx (lIdx)}
        {@const lInfo = parsePostingAccountDisplay(leg.posting.account, knownOwners, ownerEmojis)}
        <div
          class="flex items-center justify-between gap-2 rounded-[2px] px-1.5 py-1 text-[11px] {leg.isSelf
            ? 'bg-accent-soft/60 shadow-[inset_2px_0_0_0_var(--accent-primary)]'
            : ''}"
        >
          <div class="flex min-w-0 items-center gap-1.5">
            {#if lInfo.ownerEmoji}
              <span class="shrink-0 text-[12px] leading-none">{lInfo.ownerEmoji}</span>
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
                class="num shrink-0 rounded-[2px] border border-accent/45 px-1 text-[8.5px] font-bold text-accent"
              >
                THIS
              </span>
            {:else if showCoBadge}
              <span
                class="num shrink-0 rounded-[2px] border border-border px-1 text-[8.5px] font-semibold text-ink-muted"
              >
                {isAllocation ? 'CO-LEG' : 'CO-PAYER'}
              </span>
            {/if}
            {#if leg.posting.payee}
              <span class="truncate text-[10px] text-ink-muted">@{leg.posting.payee}</span>
            {/if}
            {#if isAllocation && leg.posting.memo}
              <span class="truncate text-[10px] text-ink-muted">· {leg.posting.memo}</span>
            {/if}
          </div>
          <span class="num shrink-0 font-bold {isAllocation ? 'text-positive' : 'text-negative'}">
            {formatAmountDisplay(formatExactDecimal(leg.exactAmount), {
              showPlus: isAllocation,
              minDecimals: defaultDisplayDecimals(leg.posting.currency),
            })}
            <span class="ml-0.5 text-[9px] text-ink-muted">{leg.posting.currency}</span>
          </span>
        </div>
      {/each}
    </div>
  </div>
{/snippet}

<tr class="bg-surface-subtle/50" data-testid="balanced-journal-drawer">
  <td colspan={colSpan} class="p-0">
    <div class="border-l-[2.5px] border-accent px-4 py-2.5">
      <div
        class="mb-2 flex items-center justify-between border-b border-dashed border-border-strong pb-1 font-mono text-[10px] text-ink-muted"
      >
        <span>
          COMPLETE BALANCED JOURNAL · tx #{tx.id}
          {#if analyzed.topology === 'pool-m-n'}
            (Unattributed M:N Pool)
          {:else if analyzed.topology === 'fx-exchange'}
            (Multi-Currency Exchange)
          {/if}
        </span>
        <span class="font-bold text-positive">
          {analyzed.isBalancedSingleCurrency ? 'Σ = 0.00 ✓' : 'Balanced ✓'}
        </span>
      </div>

      <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {@render poolSideCard(
          'Sources (− Outflow)',
          analyzed.sourceTotalsByCurrency,
          analyzed.sources,
          'source',
        )}
        {@render poolSideCard(
          'Allocations (+ Inflow)',
          analyzed.allocationTotalsByCurrency,
          analyzed.allocations,
          'allocation',
        )}
      </div>
    </div>
  </td>
</tr>
