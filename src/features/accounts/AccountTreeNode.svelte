<script lang="ts">
  import type { AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../../lib/decimal';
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

  const rootAccentClass = $derived.by(() => {
    switch (node.rootType) {
      case 'assets':
        return 'text-positive';
      case 'liabilities':
        return 'text-negative';
      case 'equity':
        return 'text-exchange';
      case 'income':
        return 'text-positive';
      case 'expenses':
        return 'text-ink';
    }
  });
</script>

<div>
  <div
    class="group flex items-start justify-between gap-1.5 rounded-[3px] border py-1 pr-2 transition-colors {isSelected
      ? 'border-border bg-surface font-medium text-ink shadow-[inset_2.5px_0_0_0_var(--accent-primary)]'
      : 'border-transparent text-ink hover:bg-surface-hover/80'}"
    style="padding-left: {depth * 13 + 6}px;"
  >
    <div class="flex min-w-0 flex-1 items-center gap-1">
      {#if hasChildren}
        <button
          type="button"
          onclick={() => onToggleExpand(node.name)}
          class="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-surface-subtle hover:text-ink"
          aria-label={isExpanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
        >
          <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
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
        <span
          class="truncate {isCanonicalRoot
            ? 'text-[11.5px] font-semibold uppercase tracking-wider ' + rootAccentClass
            : node.isVirtual
              ? 'text-[12px] font-medium text-ink-secondary'
              : 'text-[12.5px] font-normal text-ink'} {node.isClosed ? 'line-through opacity-55' : ''}"
        >
          {node.segment}
        </span>

        {#if node.latestAssertion}
          {@const a = node.latestAssertion}
          <span
            class="shrink-0"
            title={a.passed
              ? `Balance assertion PASSED (${a.date}): ${a.expected} ${a.currency}`
              : `Balance assertion FAILED (${a.date}): expected ${a.expected} ${a.currency}, actual ${a.actual} ${a.currency} (diff ${a.difference})`}
          >
            {#if a.passed}
              <Icon name="check-circle" size={12} class="text-positive" />
            {:else}
              <Icon name="alert-octagon" size={12} class="text-negative" />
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
          class="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-surface-subtle hover:text-accent group-hover:flex"
          title="Add End-of-Day Balance Assertion for {node.name}"
        >
          <Icon name="scale" size={11} />
        </button>
      {/if}
    </div>

    <!-- Exact multi-currency balances (never mixed or floated!) -->
    <div class="flex shrink-0 flex-col items-end">
      {#if balances.length === 0}
        <span class="num text-[11px] text-ink-muted/60">—</span>
      {:else}
        {#each balances as bal (bal.currency)}
          <span
            class="num text-[11.5px] leading-tight {isCanonicalRoot ? 'font-semibold' : ''} {isNegativeWire(
              bal.amount,
            )
              ? 'text-negative'
              : 'text-ink-secondary'}"
          >
            {formatAmountDisplay(bal.amount, {
              minDecimals: defaultDisplayDecimals(bal.currency),
            })}
            <span class="ml-0.5 text-[10px] text-ink-muted">{bal.currency}</span>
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
