<script lang="ts">
  import { onMount } from 'svelte';
  import type { AccountRootType, TransactionDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { isComposing } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import {
    formatHeroAmount,
    parsePostingAccountDisplay,
  } from '../register/registerLayout';
  import {
    classifyPostingLink,
    formatPostingLinkLabel,
    getBusinessPostings,
  } from './postingActions';

  let {
    modalSeq,
    transaction,
  }: {
    modalSeq?: number;
    transaction: TransactionDto;
  } = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);

  const businessPostings = $derived(getBusinessPostings(transaction));
  const ownerEmojis = $derived(ledger.ownerEmojis);
  const knownOwners = $derived(ledger.knownOwners);
  const hasOwnerColumn = $derived(knownOwners.size > 0);

  function rootBarClass(rootType: AccountRootType): string {
    switch (rootType) {
      case 'expenses':
        return 'bg-warning/85';
      case 'assets':
        return 'bg-accent/85';
      case 'liabilities':
        return 'bg-negative/85';
      case 'income':
        return 'bg-positive/85';
      case 'equity':
        return 'bg-exchange/85';
    }
  }

  onMount(() => {
    dialogEl?.focus({ preventScroll: true });
  });

  function handleWindowKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ledger.closeModal(modalSeq);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeyDown} />

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeModal(modalSeq);
  }}
>
  <div
    bind:this={dialogEl}
    data-testid="posting-actions-modal"
    class="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded border border-border-strong bg-surface shadow-xl outline-none"
    role="dialog"
    aria-modal="true"
    aria-label="Posting Actions"
    tabindex="-1"
  >
    <!-- Header -->
    <div class="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
      <div class="flex min-w-0 items-center gap-2">
        <span class="num shrink-0 rounded-[2px] border border-border bg-surface-subtle px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider text-ink-muted">
          POSTINGS
        </span>
        <span class="num shrink-0 text-[11.5px] font-semibold text-ink-secondary">
          {transaction.date}
        </span>
        {#if transaction.memo}
          <span class="truncate text-[13px] font-semibold text-ink" title={transaction.memo}>
            {transaction.memo}
          </span>
        {/if}
      </div>

      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[3px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
        aria-label="Close modal"
      >
        <Icon name="x" size={14} />
      </button>
    </div>

    <!-- Single-select Posting Rows (no checkboxes, direct inline action buttons) -->
    <div class="flex-1 divide-y divide-border/80 overflow-y-auto bg-surface">
      {#each businessPostings as p, idx (idx)}
        {@const accInfo = parsePostingAccountDisplay(p.account, knownOwners, ownerEmojis)}
        {@const hero = formatHeroAmount(p.amount, p.currency)}
        <div
          data-testid="posting-action-row-{idx}"
          class="flex items-center gap-2.5 px-4 py-2.5 transition-colors hover:bg-surface-subtle/45"
        >
          <span class="h-[22px] w-[2.5px] shrink-0 rounded-full {rootBarClass(accInfo.rootType)}"></span>

          {#if hasOwnerColumn}
            {#if accInfo.ownerEmoji}
              <span class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[13.5px] leading-none">
                {accInfo.ownerEmoji}
              </span>
            {:else if accInfo.ownerFallback}
              <span class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[2px] bg-surface-subtle font-mono text-[9.5px] font-bold text-ink-secondary">
                {accInfo.ownerFallback}
              </span>
            {:else}
              <span class="inline-block h-[18px] w-[18px] shrink-0"></span>
            {/if}
          {/if}

          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <div class="flex min-w-0 items-center gap-1.5">
              <span class="num truncate text-[12px] font-semibold text-ink" title={p.account}>
                {p.account}
              </span>
              {#each p.links ?? [] as link (link)}
                {@const kind = classifyPostingLink(link)}
                <span
                  class="num inline-flex shrink-0 items-center gap-0.5 rounded-[2px] border px-1 py-0.2 text-[9px] font-semibold {kind ===
                  'rf'
                    ? 'border-exchange/35 bg-exchange-soft text-exchange'
                    : kind === 'rep'
                      ? 'border-positive/35 bg-positive-soft text-positive'
                      : 'border-accent/35 bg-accent-soft text-accent'}"
                  title="^{link}"
                >
                  <Icon name={kind === 'rf' ? 'refund' : kind === 'rep' ? 'repeat' : 'link'} size={9} />
                  {formatPostingLinkLabel(link)}
                </span>
              {/each}
            </div>
            {#if p.payee || p.memo || p.tags.length > 0}
              <div class="flex min-w-0 items-center gap-1.5 text-[10.5px] text-ink-muted">
                {#if p.payee}
                  <span class="shrink-0 font-medium text-ink-secondary">@{p.payee}</span>
                {/if}
                {#each p.tags as tag (tag)}
                  <span class="num shrink-0 rounded bg-surface-subtle px-1 text-[9.5px]">#{tag}</span>
                {/each}
                {#if p.memo}
                  <span class="truncate">{p.memo}</span>
                {/if}
              </div>
            {/if}
          </div>

          <!-- Amount -->
          <div
            class="num shrink-0 text-right text-[14px] font-bold {hero.tone === 'positive'
              ? 'text-positive'
              : hero.tone === 'negative'
                ? 'text-negative'
                : 'text-ink-muted'}"
          >
            {hero.sign}{hero.intPart}{hero.fracPart}
            <span class="ml-0.5 text-[9.5px] font-semibold uppercase text-ink-muted">{p.currency}</span>
          </div>

          <!-- Direct Posting Action Buttons -->
          <div class="flex shrink-0 items-center gap-1.5 pl-1">
            <button
              type="button"
              data-testid="posting-refund-btn-{idx}"
              onclick={() => ledger.openRefundTransaction(transaction, idx)}
              class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-exchange/50 hover:bg-exchange-soft hover:text-exchange"
            >
              <Icon name="refund" size={11.5} />
              <span>Refund</span>
            </button>
            <button
              type="button"
              data-testid="posting-installment-btn-{idx}"
              onclick={() => ledger.openInstallmentPlan(transaction, idx)}
              class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
            >
              <Icon name="calendar" size={11.5} />
              <span>Installment</span>
            </button>
            <button
              type="button"
              data-testid="posting-repeat-btn-{idx}"
              onclick={() => ledger.openRepeatTransaction(transaction, idx)}
              class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-positive/50 hover:bg-positive-soft hover:text-positive"
            >
              <Icon name="repeat" size={11.5} />
              <span>Repeat</span>
            </button>
          </div>
        </div>
      {/each}
    </div>
  </div>
</div>
