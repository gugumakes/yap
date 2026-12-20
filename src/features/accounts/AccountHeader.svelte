<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { AccountRootType, AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { rootDotClass, type PostingAccountDisplay } from '../../lib/ledger/account';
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
  class="accounting-double-rule flex flex-wrap items-center justify-between gap-3 bg-paper px-4 py-2.5"
>
  <div class="flex min-w-0 flex-col gap-0.5">
    <div class="flex flex-wrap items-center gap-1 font-mono text-note text-ink-muted">
      <button
        type="button"
        onclick={() => void ledger.setFilter({ accountPrefix: null })}
        class="inline-flex items-center gap-0.5 rounded-[1.5px] px-1 py-0.5 text-note font-bold text-ink-secondary hover:bg-surface-hover hover:text-ink"
        title={t('Clear account filter and show all accounts')}
      >
        <Icon name="chevron-left" size={11} />
        <span>{t('Accounts')}</span>
      </button>
      {#each breadcrumbSegments as seg, idx (idx)}
        {@const ancestorPath = segments.slice(0, idx + 1).join(':')}
        <span class="opacity-45">/</span>
        <button
          type="button"
          onclick={() => void ledger.openAccountView(ancestorPath)}
          class="rounded-[1.5px] px-0.5 hover:bg-surface-hover hover:text-ink"
        >
          {seg}
        </button>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(rootType)}"></span>
      {#if selfAccountInfo?.ownerEmoji}
        <span
          class="select-none text-amount leading-none"
          title="{selfAccountInfo.owner} · {accountName}"
        >
          {selfAccountInfo.ownerEmoji}
        </span>
      {/if}
      <h1
        class="ink-display truncate text-title leading-[1.15] tracking-[0.01em] text-ink"
        title={accountName}
      >
        {leafSegment}
      </h1>
      <span
        class="num rounded-[1.5px] border border-dashed px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] {isFlow
          ? 'border-warning/55 bg-warning-soft text-warning'
          : 'border-accent/55 bg-accent-soft text-accent'}"
      >
        {t(rootType)} · {isFlow ? t('FLOW') : t('STOCK')}
      </span>
      {#if accountNode?.openDate}
        <span
          class="num rounded-[1.5px] border border-border bg-slip px-1.5 py-[1px] text-caption text-ink-secondary"
        >
          {t('open {0}', accountNode.openDate)}
        </span>
      {/if}
      {#if accountNode?.isClosed}
        <span
          class="num rounded-[1.5px] border border-dashed border-negative/55 bg-negative-soft px-1.5 py-[1px] text-caption font-bold uppercase text-negative"
        >
          {t('closed {0}', accountNode.closeDate ?? '')}
        </span>
      {/if}
      {#if accountNode && accountNode.allowedCurrencies.length > 0}
        <span
          class="num rounded-[1.5px] border border-border bg-slip px-1.5 py-[1px] text-caption text-ink-secondary"
        >
          {accountNode.allowedCurrencies.join(' · ')}
        </span>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap items-center gap-1.5">
    <div
      class="inline-flex h-[26px] overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
      role="group"
      aria-label={t('Account time range')}
    >
      {#each [{ key: '30d', label: t('30D') }, { key: '90d', label: t('90D') }, { key: 'ytd', label: t('YTD') }, { key: 'all', label: t('ALL') }] as opt (opt.key)}
        <button
          type="button"
          onclick={() => onSelectRangePreset(opt.key as '30d' | '90d' | 'ytd' | 'all')}
          aria-pressed={activeRangePreset === opt.key}
          class="num border-r border-border px-2 last:border-r-0 {activeRangePreset === opt.key
            ? 'bg-ink font-bold text-slip'
            : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
        >
          {opt.label}
        </button>
      {/each}
    </div>

    <button
      type="button"
      onclick={() => (showRawSign = !showRawSign)}
      class="h-[26px] rounded-[1.5px] border px-2 text-note font-bold {showRawSign
        ? 'border-dashed border-exchange/55 bg-exchange-soft text-exchange'
        : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
      title={t('Toggle Display Sign vs Raw Double-Entry Sign')}
    >
      {showRawSign ? t('Raw ±') : t('Display ±')}
    </button>

    {#if !isFlow && !accountNode?.isVirtual}
      <button
        type="button"
        disabled={ledger.isMutationsLocked}
        onclick={() => ledger.openNewBalanceAssertion(accountName)}
        class="inline-flex h-[26px] items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 text-note font-bold text-ink hover:border-border-strong disabled:opacity-40"
        title={t('Add End-of-Day Balance Assertion for {0}', accountName)}
      >
        <Icon name="scale" size={11.5} />
        <span>{t('Assert EOD')}</span>
      </button>
    {/if}

    <button
      type="button"
      disabled={ledger.isMutationsLocked}
      onclick={() => ledger.openNewTransaction(ledger.getSelectedRowDate(), accountName)}
      class="inline-flex h-[26px] items-center gap-1 rounded-[3px] border border-ink bg-ink px-2.5 text-note font-bold text-slip hover:opacity-90 disabled:opacity-40"
      title={t('Record new entry for {0}', accountName)}
    >
      <Icon name="plus" size={12} />
      <span>{isFlow ? t('Record Flow') : t('Record Entry')}</span>
    </button>
  </div>
</header>
