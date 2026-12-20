<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../../lib/decimal';
  import { rootAccentClass, rootDotClass, rootLabel } from '../../lib/ledger/account';
  import AccountTreeNode from './AccountTreeNode.svelte';

  let {
    node,
    depth = 0,
    selectedPrefix,
    expandedMap,
    showRawSign,
    defaultExpanded = false,
    onToggleExpand,
    onSelectAccount,
    onAssertAccount,
  }: {
    node: AccountTreeNodeDto;
    depth?: number;
    selectedPrefix: string | null;
    expandedMap: Record<string, boolean>;
    showRawSign: boolean;
    defaultExpanded?: boolean;
    onToggleExpand: (name: string) => void;
    onSelectAccount: (name: string) => void;
    onAssertAccount: (name: string) => void;
  } = $props();

  const hasChildren = $derived(node.children.length > 0);
  const isExpanded = $derived(expandedMap[node.name] ?? (defaultExpanded ? true : depth < 2));
  const isCanonicalRoot = $derived(!node.name.includes(':'));
  const isSelected = $derived(selectedPrefix === node.name);
  const balances = $derived(showRawSign ? node.rollupBalances : node.displayRollupBalances);
  const accentClass = $derived(rootAccentClass(node.rootType));
  const dotClass = $derived(isSelected ? 'bg-accent' : rootDotClass(node.rootType));
</script>

<div>
  <div
    class="group flex items-start justify-between gap-1.5 rounded-[1.5px] border py-1 pr-2 {isSelected
      ? 'border-accent/55 bg-accent-soft font-bold text-ink'
      : 'border-transparent text-ink hover:bg-surface-hover/80'}"
    style="padding-left: {depth * 14 + 6}px;"
  >
    <div class="flex min-w-0 flex-1 items-center gap-1.5">
      {#if hasChildren}
        <button
          type="button"
          onclick={() => onToggleExpand(node.name)}
          class="flex h-4 w-4 shrink-0 items-center justify-center rounded-[1.5px] text-ink-muted hover:bg-surface-subtle hover:text-ink"
          aria-label={isExpanded ? t('Collapse {0}', node.name) : t('Expand {0}', node.name)}
        >
          <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={11.5} />
        </button>
      {:else}
        <span class="inline-block h-4 w-4 shrink-0"></span>
      {/if}

      <button
        type="button"
        onclick={() => onSelectAccount(node.name)}
        class="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        title={node.name}
      >
        <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {dotClass}"></span>
        <span
          class="truncate {isCanonicalRoot
            ? 'text-compact font-bold uppercase tracking-[0.06em] ' + accentClass
            : node.isVirtual
              ? 'text-body font-bold text-ink-secondary'
              : 'text-body font-normal text-ink'} {node.isClosed ? 'line-through opacity-55' : ''}"
        >
          {isCanonicalRoot ? rootLabel(node.rootType) : node.segment}
        </span>

        {#if node.latestAssertion}
          {@const a = node.latestAssertion}
          <span
            class="shrink-0"
            title={a.passed
              ? t('Balance assertion PASSED ({0}): {1} {2}', a.date, a.expected, a.currency)
              : t(
                  'Balance assertion FAILED ({0}): expected {1} {2}, actual {3} {4} (diff {5})',
                  a.date,
                  a.expected,
                  a.currency,
                  a.actual,
                  a.currency,
                  a.difference,
                )}
          >
            {#if a.passed}
              <Icon name="check-circle" size={11.5} class="text-positive" />
            {:else}
              <Icon name="alert-octagon" size={11.5} class="text-negative" />
            {/if}
          </span>
        {/if}
      </button>

      {#if !node.isVirtual && !isCanonicalRoot}
        <button
          type="button"
          onclick={(e) => {
            e.stopPropagation();
            onAssertAccount(node.name);
          }}
          class="hidden h-4 w-4 shrink-0 items-center justify-center rounded-[1.5px] text-ink-muted hover:bg-surface-subtle hover:text-accent group-hover:flex"
          aria-label={t('Add End-of-Day Balance Assertion for {0}', node.name)}
          title={t('Add End-of-Day Balance Assertion for {0}', node.name)}
        >
          <Icon name="scale" size={11} />
        </button>
      {/if}
    </div>

    <!-- Exact multi-currency balances -->
    <div class="flex shrink-0 flex-col items-end">
      {#if balances.length === 0}
        <span class="num text-note text-ink-muted/60">--</span>
      {:else}
        {#each balances as bal (bal.currency)}
          <span
            class="num text-body leading-tight {isCanonicalRoot || !node.isVirtual
              ? 'font-bold'
              : ''} {isNegativeWire(bal.amount) ? 'text-negative' : 'text-ink'}"
          >
            {formatAmountDisplay(bal.amount, {
              minDecimals: defaultDisplayDecimals(bal.currency),
            })}
            <span class="ml-0.5 text-caption font-bold uppercase text-ink-muted"
              >{bal.currency}</span
            >
          </span>
        {/each}
      {/if}
    </div>
  </div>

  {#if hasChildren && isExpanded}
    <div>
      {#each node.children as child (child.name)}
        <AccountTreeNode
          node={child}
          depth={depth + 1}
          {selectedPrefix}
          {expandedMap}
          {showRawSign}
          {defaultExpanded}
          {onToggleExpand}
          {onSelectAccount}
          {onAssertAccount}
        />
      {/each}
    </div>
  {/if}
</div>
