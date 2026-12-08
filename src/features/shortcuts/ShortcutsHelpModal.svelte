<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  const mod = modKeyLabel();

  interface ShortcutRow {
    keys: string[];
    label: string;
  }

  interface ShortcutGroup {
    title: string;
    items: ShortcutRow[];
  }

  const groups: ShortcutGroup[] = [
    {
      title: 'Global & Navigation',
      items: [
        { keys: ['G', 'D'], label: 'Go to Dashboard' },
        { keys: ['G', 'T'], label: 'Go to Transactions' },
        { keys: ['G', 'A'], label: 'Go to Accounts' },
        { keys: ['/'], label: 'Focus Global Filter' },
        { keys: [`${mod}K`], label: 'Command Palette / Quick Jump' },
        { keys: [`${mod}N`], label: 'New Transaction' },
        { keys: [`${mod}B`], label: 'New Balance Assertion' },
        { keys: [`${mod}Z`], label: 'Undo' },
        { keys: [`⇧${mod}Z`], label: 'Redo' },
        { keys: ['?'], label: 'Toggle Keyboard Shortcuts' },
      ],
    },
    {
      title: 'Register & Filters',
      items: [
        { keys: ['J', 'K'], label: 'Move selection down / up' },
        { keys: ['←', '→', '↑', '↓'], label: 'Navigate cards' },
        { keys: ['A', `${mod}N`], label: 'New transaction (selected date)' },
        { keys: ['Enter', 'E'], label: 'Edit selected transaction' },
        { keys: ['D'], label: 'Duplicate selected transaction' },
        { keys: ['R'], label: 'Refund / Installment / Repeat' },
        { keys: ['Esc'], label: 'Clear global filters' },
        { keys: ['Esc×2'], label: 'Close account view / reset account search' },
      ],
    },
    {
      title: 'Transaction Form',
      items: [
        { keys: ['↑', '↓'], label: 'Move across rows (same column)' },
        { keys: ['Tab', '⇧Tab'], label: 'Move across fields' },
        { keys: ['Esc'], label: 'Leave active field' },
        { keys: ['Esc×2'], label: 'Close modal' },
        { keys: ['T'], label: 'Jump to date (outside input)' },
        { keys: ['P'], label: 'Jump to first empty posting field' },
        { keys: ['A'], label: 'Add posting row (outside input)' },
        { keys: ['[', ']'], label: 'Adjust date ±1 day' },
        { keys: ['b', 'w'], label: 'Adjust date ±1 week' },
        { keys: [',', '.'], label: 'Adjust date ±1 month' },
        { keys: ['=', 'Tab'], label: 'Auto-balance posting amount' },
        { keys: [`${mod}D`], label: 'Duplicate current posting row' },
        { keys: [`${mod}⌫`], label: 'Delete empty posting row' },
        { keys: [`${mod}.`], label: 'Toggle Cleared / Pending' },
        { keys: [`⇧${mod}↵`], label: 'Save & New' },
        { keys: [`${mod}↵`], label: 'Save & Close' },
      ],
    },
    {
      title: 'Balance Assertion',
      items: [
        { keys: ['T'], label: 'Set statement date to today' },
        { keys: ['[', ']'], label: 'Adjust statement date ±1 day' },
        { keys: [`${mod}↵`], label: 'Save Balance Assertion' },
        { keys: ['Esc'], label: 'Close modal' },
      ],
    },
  ];

  let dialogEl = $state<HTMLDivElement | null>(null);

  onMount(() => {
    dialogEl?.focus({ preventScroll: true });
  });
</script>

<div
  class="fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeShortcutsHelp(true);
  }}
>
  <div
    bind:this={dialogEl}
    class="flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border-strong bg-surface shadow-2xl outline-none"
    role="dialog"
    aria-modal="true"
    aria-label="Keyboard Shortcuts"
    data-testid="shortcuts-help-modal"
    tabindex="-1"
  >
    <div class="flex items-center justify-between border-b border-border px-5 py-3">
      <div class="flex items-center gap-2">
        <Icon name="keyboard" size={16} class="text-accent" />
        <h2 class="text-[14px] font-semibold text-ink">Keyboard Shortcuts</h2>
      </div>
      <button
        type="button"
        onclick={() => ledger.closeShortcutsHelp(true)}
        class="rounded-md p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
        aria-label="Close keyboard shortcuts"
      >
        <Icon name="x" size={15} />
      </button>
    </div>

    <div class="grid flex-1 grid-cols-1 gap-4 overflow-y-auto px-5 py-4 sm:grid-cols-2">
      {#each groups as group (group.title)}
        <section class="rounded-lg border border-border/80 bg-canvas/55 p-3">
          <h3 class="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            {group.title}
          </h3>
          <div class="space-y-1.5">
            {#each group.items as item (item.label)}
              <div class="flex items-center justify-between gap-3 text-[12px]">
                <span class="text-ink-secondary">{item.label}</span>
                <span class="inline-flex shrink-0 items-center gap-1">
                  {#each item.keys as k (k)}
                    <span class="kbd">{k}</span>
                  {/each}
                </span>
              </div>
            {/each}
          </div>
        </section>
      {/each}
    </div>
  </div>
</div>
