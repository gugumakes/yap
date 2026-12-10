<script lang="ts">
  import type { AccountRootType, AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import type { PostingAccountDisplay } from '../../lib/ledger/account';
  import { ledger } from '../../state/ledger.svelte';

  export type RangePreset = '30d' | '90d' | 'ytd' | 'all' | 'custom';

  let {
    accountName,
    accountNode,
    rootType,
    isFlow,
    selfAccountInfo,
    activeRangePreset,
    showRawSign = $bindable(false),
    onSelectRangePreset,
  }: {
    accountName: string;
    accountNode: AccountTreeNodeDto | null;
    rootType: AccountRootType;
    isFlow: boolean;
    selfAccountInfo: PostingAccountDisplay | null;
    activeRangePreset: RangePreset;
    showRawSign: boolean;
    onSelectRangePreset: (preset: '30d' | '90d' | 'ytd' | 'all') => void;
  } = $props();

  const segments = $derived(accountName ? accountName.split(':') : []);
  const breadcrumbSegments = $derived(segments.slice(0, -1));
  const leafSegment = $derived(segments[segments.length - 1] ?? accountName);
</script>

<header
  class="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-canvas/70 px-4 py-2.5"
>
  <div class="flex min-w-0 flex-col gap-0.5">
    <div class="flex flex-wrap items-center gap-1 font-mono text-[10.5px] text-ink-muted">
      <button
        type="button"
        onclick={() => void ledger.setFilter({ accountPrefix: null })}
        class="inline-flex items-center gap-0.5 rounded-[2px] px-1 py-0.5 font-sans text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink"
        title="Clear account filter and show all accounts"
      >
        <Icon name="chevron-left" size={11} />
        <span>Accounts</span>
      </button>
      {#each breadcrumbSegments as seg, idx (idx)}
        {@const ancestorPath = segments.slice(0, idx + 1).join(':')}
        <span class="opacity-45">/</span>
        <button
          type="button"
          onclick={() => void ledger.openAccountView(ancestorPath)}
          class="rounded-[2px] px-0.5 hover:bg-surface-hover hover:text-ink"
        >
          {seg}
        </button>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if selfAccountInfo?.ownerEmoji}
        <span
          class="select-none text-[16px] leading-none"
          title="{selfAccountInfo.owner} · {accountName}"
        >
          {selfAccountInfo.ownerEmoji}
        </span>
      {/if}
      <h1 class="truncate text-[16px] font-bold tracking-tight text-ink" title={accountName}>
        {leafSegment}
      </h1>
      <span
        class="num rounded-[2px] border px-1.5 py-0.2 text-[9.5px] font-bold uppercase tracking-wider {isFlow
          ? 'border-warning/35 bg-warning-soft text-warning'
          : 'border-accent/35 bg-accent-soft text-accent'}"
      >
        {rootType} · {isFlow ? 'FLOW' : 'STOCK'}
      </span>
      {#if accountNode?.openDate}
        <span
          class="num rounded-[2px] border border-border bg-surface-subtle/60 px-1.5 py-0.2 text-[9.5px] text-ink-secondary"
        >
          open {accountNode.openDate}
        </span>
      {/if}
      {#if accountNode?.isClosed}
        <span
          class="num rounded-[2px] border border-negative/35 bg-negative-soft px-1.5 py-0.2 text-[9.5px] font-semibold uppercase text-negative"
        >
          closed {accountNode.closeDate ?? ''}
        </span>
      {/if}
      {#if accountNode && accountNode.allowedCurrencies.length > 0}
        <span
          class="num rounded-[2px] border border-border bg-surface-subtle/60 px-1.5 py-0.2 text-[9.5px] text-ink-secondary"
        >
          {accountNode.allowedCurrencies.join(' · ')}
        </span>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap items-center gap-1.5">
    <div
      class="inline-flex overflow-hidden rounded-[3px] border border-border bg-surface text-[10.5px]"
      role="group"
      aria-label="Account time range"
    >
      {#each [{ key: '30d', label: '30D' }, { key: '90d', label: '90D' }, { key: 'ytd', label: 'YTD' }, { key: 'all', label: 'ALL' }] as opt (opt.key)}
        <button
          type="button"
          onclick={() => onSelectRangePreset(opt.key as '30d' | '90d' | 'ytd' | 'all')}
          aria-pressed={activeRangePreset === opt.key}
          class="num border-r border-border px-2 py-1 transition-colors last:border-r-0 {activeRangePreset ===
          opt.key
            ? 'bg-ink font-semibold text-surface'
            : 'text-ink-muted hover:bg-surface-hover hover:text-ink'}"
        >
          {opt.label}
        </button>
      {/each}
    </div>

    <button
      type="button"
      onclick={() => (showRawSign = !showRawSign)}
      class="rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
      title="Toggle Display Sign vs Raw Double-Entry Sign"
    >
      {showRawSign ? 'Raw ±' : 'Display ±'}
    </button>

    {#if !isFlow && !accountNode?.isVirtual}
      <button
        type="button"
        disabled={ledger.isMutationsLocked}
        onclick={() => ledger.openNewBalanceAssertion(accountName)}
        class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:border-border-strong disabled:opacity-40"
        title="Add End-of-Day Balance Assertion for {accountName}"
      >
        <Icon name="scale" size={12} />
        <span>Assert EOD</span>
      </button>
    {/if}

    <button
      type="button"
      disabled={ledger.isMutationsLocked}
      onclick={() => ledger.openNewTransaction(ledger.getSelectedRowDate(), accountName)}
      class="inline-flex items-center gap-1 rounded-[3px] bg-ink px-2.5 py-1 text-[11px] font-semibold text-surface hover:opacity-90 disabled:opacity-40"
      title="Record new entry for {accountName}"
    >
      <Icon name="plus" size={12} />
      <span>{isFlow ? 'Record Flow' : 'Record Entry'}</span>
    </button>
  </div>
</header>
