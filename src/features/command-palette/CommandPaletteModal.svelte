<script lang="ts">
  import { onMount } from 'svelte';
  import type { AccountRootType } from '../../api/types';
  import Icon, { type IconName } from '../../lib/components/Icon.svelte';
  import { rankFuzzyItems, type FuzzyItem } from '../../lib/fuzzy';
  import { rootDotClass } from '../../lib/ledger/account';
  import { isComposing, modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  interface PaletteCommand extends FuzzyItem {
    id: string;
    category: 'Page' | 'Action' | 'Account' | 'Project' | 'Tag' | 'Payee';
    icon: IconName;
    rootType?: AccountRootType;
    shortcut?: string;
    run: () => void;
  }

  const mod = modKeyLabel();

  let query = $state('');
  let activeIdx = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);

  const allCommands = $derived.by<PaletteCommand[]>(() => {
    const cmds: PaletteCommand[] = [
      {
        id: 'nav:dashboard',
        value: 'Go to Dashboard',
        sublabel: 'Overview of net worth, cashflow, and expenses',
        category: 'Page',
        icon: 'chevron-right',
        shortcut: 'G D',
        usageCount: 35,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.navigate('dashboard');
        },
      },
      {
        id: 'nav:transactions',
        value: 'Go to Transactions',
        sublabel: 'Browse day-grouped transaction list',
        category: 'Page',
        icon: 'chevron-right',
        shortcut: 'G T',
        usageCount: 34,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.navigate('transactions');
        },
      },
      {
        id: 'nav:budgets',
        value: 'Go to Budgets',
        sublabel: 'Multi-currency zero-based envelopes and project lifecycle',
        category: 'Page',
        icon: 'chevron-right',
        shortcut: 'G B',
        usageCount: 33,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.navigate('budgets');
        },
      },
      {
        id: 'nav:accounts',
        value: 'Go to Accounts',
        sublabel: 'Chart of accounts grouped by owner',
        category: 'Page',
        icon: 'chevron-right',
        shortcut: 'G A',
        usageCount: 33,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.navigate('accounts');
        },
      },
      {
        id: 'nav:analytics',
        value: 'Go to Analytics',
        sublabel: 'Plotter Sankey, treemap, net worth & activity reports',
        category: 'Page',
        icon: 'chevron-right',
        shortcut: 'G R',
        usageCount: 32,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.navigate('analytics');
        },
      },
      {
        id: 'act:new-tx',
        value: 'New Transaction',
        sublabel: 'Record a transaction',
        category: 'Action',
        icon: 'plus',
        shortcut: `${mod}N`,
        usageCount: 30,
        run: () => ledger.openNewTransaction(),
      },
      {
        id: 'act:new-balance',
        value: 'New End-of-Day Balance Assertion',
        sublabel: 'Verify an account balance at end of day',
        category: 'Action',
        icon: 'scale',
        shortcut: `${mod}B`,
        usageCount: 25,
        run: () => ledger.openNewBalanceAssertion(),
      },
      {
        id: 'act:new-project',
        value: 'New Project',
        sublabel: 'Create a project with dates and optional budget caps',
        category: 'Action',
        icon: 'folder',
        usageCount: 24,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.openNewProjectInBudgets();
        },
      },
      {
        id: 'act:undo',
        value: ledger.summary?.undoLabel ? `Undo: ${ledger.summary.undoLabel}` : 'Undo Last Action',
        sublabel: 'Revert the last change',
        category: 'Action',
        icon: 'undo',
        shortcut: `${mod}Z`,
        usageCount: 15,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.undo();
        },
      },
      {
        id: 'act:redo',
        value: ledger.summary?.redoLabel ? `Redo: ${ledger.summary.redoLabel}` : 'Redo Action',
        sublabel: 'Re-apply undone change',
        category: 'Action',
        icon: 'redo',
        shortcut: `⇧${mod}Z`,
        usageCount: 14,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.redo();
        },
      },
      {
        id: 'act:clear-filters',
        value: 'Clear Global Filters',
        sublabel: 'Reset date range and all active filters',
        category: 'Action',
        icon: 'x',
        usageCount: 18,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.resetFilter();
        },
      },
      {
        id: 'act:filter-pending',
        value: 'Filter: Pending Transactions',
        sublabel: 'Show only pending transactions',
        category: 'Action',
        icon: 'filter',
        usageCount: 12,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.setFilter({ status: 'pending' });
        },
      },
      {
        id: 'act:filter-exchange',
        value: 'Filter: Multi-Currency Exchanges',
        sublabel: 'Show currency exchange transactions',
        category: 'Action',
        icon: 'arrows-exchange',
        usageCount: 12,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.setFilter({ kind: 'exchange' });
        },
      },
      {
        id: 'act:sync-fx',
        value: "Sync Today's FX Rates",
        sublabel: 'Fetch latest exchange rates',
        category: 'Action',
        icon: 'refresh',
        usageCount: 16,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.syncLatestFxRates();
        },
      },
      {
        id: 'act:git-backup',
        value: 'Git Backup & Sync…',
        sublabel: 'Configure Git auto-commit, periodic sync, or resolve divergence',
        category: 'Action',
        icon: 'git-branch',
        usageCount: 11,
        run: () => {
          ledger.closeCommandPalette(false);
          ledger.openGitBackupModal();
        },
      },
      {
        id: 'act:reload',
        value: 'Reload Workspace from Disk',
        sublabel: 'Re-read workspace files',
        category: 'Action',
        icon: 'refresh',
        usageCount: 10,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.reload();
        },
      },
      {
        id: 'act:shortcuts',
        value: 'Keyboard Shortcuts',
        sublabel: 'View all keyboard shortcuts',
        category: 'Action',
        icon: 'keyboard',
        shortcut: '?',
        usageCount: 9,
        run: () => {
          ledger.closeCommandPalette(false);
          ledger.openShortcutsHelp();
        },
      },
      {
        id: 'act:theme',
        value: `Switch to ${ledger.theme === 'dark' ? 'Light' : 'Dark'} Theme`,
        sublabel: 'Toggle color appearance',
        category: 'Action',
        icon: ledger.theme === 'dark' ? 'sun' : 'moon',
        usageCount: 8,
        run: () => {
          ledger.toggleTheme();
          ledger.closeCommandPalette();
        },
      },
    ];

    for (const acc of ledger.filterCatalog.accounts) {
      cmds.push({
        id: `acc:${acc.name}`,
        value: acc.name,
        label: acc.name,
        sublabel: `Filter account · ${acc.rootType}`,
        category: 'Account',
        icon: 'chevron-right',
        rootType: acc.rootType,
        usageCount: acc.usageCount,
        lastUsedDate: acc.lastUsedDate ?? null,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.openAccountView(acc.name);
        },
      });
    }

    for (const proj of ledger.filterCatalog.projects) {
      cmds.push({
        id: `proj:${proj.name}`,
        value: proj.name,
        label: proj.name,
        sublabel: `Filter Project · ${proj.status}`,
        category: 'Project',
        icon: 'folder',
        usageCount: proj.usageCount,
        lastUsedDate: proj.lastUsedDate ?? null,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.setFilter({ project: proj.name });
        },
      });
    }

    for (const tag of ledger.filterCatalog.tags) {
      cmds.push({
        id: `tag:${tag.name}`,
        value: `#${tag.name}`,
        label: `#${tag.name}`,
        sublabel: `Filter tag · ${ledger.filter.tagScope}`,
        category: 'Tag',
        icon: 'tag',
        usageCount: tag.usageCount,
        lastUsedDate: tag.lastUsedDate ?? null,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.setFilter({ tag: tag.name });
        },
      });
    }

    for (const payee of ledger.filterCatalog.payees) {
      cmds.push({
        id: `payee:${payee.name}`,
        value: `@${payee.name}`,
        label: `@${payee.name}`,
        sublabel: 'Filter Posting-level Payee',
        category: 'Payee',
        icon: 'user',
        usageCount: payee.usageCount,
        lastUsedDate: payee.lastUsedDate ?? null,
        run: () => {
          ledger.closeCommandPalette();
          void ledger.setFilter({ payee: payee.name });
        },
      });
    }

    return cmds;
  });

  const ranked = $derived(rankFuzzyItems(allCommands, query, 14));

  $effect(() => {
    if (activeIdx >= ranked.length) {
      activeIdx = Math.max(0, ranked.length - 1);
    }
  });

  onMount(() => {
    inputEl?.focus();
  });

  function handleKeyDown(e: KeyboardEvent) {
    if (isComposing(e)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ledger.closeCommandPalette(true);
      return;
    }
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      if (ranked.length > 0) activeIdx = (activeIdx + 1) % ranked.length;
      return;
    }
    if (e.key === 'ArrowUp' || (e.ctrlKey && e.key.toLowerCase() === 'p')) {
      e.preventDefault();
      if (ranked.length > 0) activeIdx = (activeIdx - 1 + ranked.length) % ranked.length;
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      ranked[activeIdx]?.item.run();
    }
  }
</script>

<div
  class="fixed inset-0 z-60 flex items-start justify-center bg-black/40 pt-[12vh]"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeCommandPalette(true);
  }}
>
  <div
    class="w-full max-w-xl overflow-hidden rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-2xl"
    onkeydown={handleKeyDown}
    role="dialog"
    aria-modal="true"
    aria-label="Command Palette"
    tabindex="-1"
  >
    <div
      class="flex items-center gap-2.5 border-b border-dashed border-border bg-paper px-3.5 py-2.5"
    >
      <Icon name="command" size={15} class="text-ink-muted" />
      <input
        bind:this={inputEl}
        type="text"
        bind:value={query}
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        writingsuggestions="false"
        placeholder="Jump to account, filter project/tag/payee, or run command..."
        class="w-full bg-transparent text-[13px] text-ink placeholder:text-ink-muted focus:outline-none"
      />
      <span
        class="num inline-flex min-w-5 items-center justify-center rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-[10px] font-bold leading-[1.2] text-ink-secondary"
      >
        ESC
      </span>
    </div>

    <div class="max-h-96 overflow-y-auto p-1.5">
      {#if ranked.length === 0}
        <div class="py-8 text-center text-[12px] text-ink-muted">No matching commands</div>
      {:else}
        {#each ranked as entry, idx (entry.item.id)}
          {@const cmd = entry.item}
          <button
            type="button"
            onclick={() => cmd.run()}
            onmouseenter={() => (activeIdx = idx)}
            class="flex w-full items-center justify-between gap-3 rounded-[1.5px] px-2.5 py-1.5 text-left {idx ===
            activeIdx
              ? 'bg-accent-soft font-bold text-accent'
              : 'text-ink hover:bg-surface-hover'}"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              {#if cmd.rootType}
                <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(cmd.rootType)}"
                ></span>
              {:else}
                <Icon
                  name={cmd.icon}
                  size={13.5}
                  class={idx === activeIdx ? 'text-accent' : 'text-ink-muted'}
                />
              {/if}
              <div class="min-w-0">
                <div class="truncate text-[12px]">
                  {cmd.label ?? cmd.value}
                </div>
                {#if cmd.sublabel}
                  <div class="truncate text-[10.5px] font-normal text-ink-muted">
                    {cmd.sublabel}
                  </div>
                {/if}
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <span
                class="rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-[9.5px] font-bold uppercase tracking-[0.04em] text-ink-muted"
              >
                {cmd.category}
              </span>
              {#if cmd.shortcut}
                <span
                  class="num inline-flex min-w-5 items-center justify-center rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-[10px] font-bold leading-[1.2] text-ink-secondary"
                >
                  {cmd.shortcut}
                </span>
              {/if}
            </div>
          </button>
        {/each}
      {/if}
    </div>
  </div>
</div>
