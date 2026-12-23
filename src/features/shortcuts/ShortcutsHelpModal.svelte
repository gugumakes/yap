<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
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

  const groups: ShortcutGroup[] = $derived([
    {
      title: t('Global & Navigation'),
      items: [
        { keys: [`${mod}←`], label: t('Return to previous view') },
        { keys: ['G', 'D'], label: t('Go to Dashboard') },
        { keys: ['G', 'T'], label: t('Go to Transactions') },
        { keys: ['G', 'B'], label: t('Go to Budgets') },
        { keys: ['G', 'A'], label: t('Go to Accounts') },
        { keys: ['G', 'R'], label: t('Go to Analytics') },
        { keys: ['/'], label: t('Focus Global Filter') },
        { keys: [`${mod}K`], label: t('Command Palette / Quick Jump') },
        { keys: [`${mod}N`], label: t('New Transaction') },
        { keys: [`${mod}B`], label: t('New Balance Assertion') },
        { keys: [`${mod}Z`], label: t('Undo') },
        { keys: [`⇧${mod}Z`], label: t('Redo') },
        { keys: ['?'], label: t('Toggle Keyboard Shortcuts') },
      ],
    },
    {
      title: t('Register & Filters'),
      items: [
        { keys: ['J', 'K'], label: t('Move selection down / up') },
        { keys: ['←', '→'], label: t('Jump across day columns') },
        { keys: ['A', `${mod}N`], label: t('New transaction (selected date)') },
        { keys: ['Enter', 'E'], label: t('Edit selected transaction') },
        { keys: ['C'], label: t('Mark selected pending transaction as cleared') },
        { keys: ['D'], label: t('Duplicate selected transaction') },
        { keys: ['R'], label: t('Refund / Installment / Repeat') },
        { keys: ['Esc'], label: t('Clear global filters') },
        { keys: ['Esc×2'], label: t('Close account view / reset account search') },
      ],
    },
    {
      title: t('Transaction Form'),
      items: [
        { keys: ['↑', '↓'], label: t('Move across rows (same column)') },
        { keys: ['Tab', '⇧Tab'], label: t('Move across fields') },
        { keys: ['Esc'], label: t('Leave active field') },
        { keys: ['Esc×2'], label: t('Close printer') },
        { keys: ['T'], label: t('Jump to date (outside input)') },
        { keys: ['P'], label: t('Jump to first empty posting field') },
        { keys: ['A'], label: t('Add posting row (outside input)') },
        { keys: ['[', ']'], label: t('Adjust date ±1 day') },
        { keys: ['b', 'w'], label: t('Adjust date ±1 week') },
        { keys: [',', '.'], label: t('Adjust date ±1 month') },
        { keys: ['=', 'Tab'], label: t('Auto-balance posting amount') },
        { keys: [`${mod}D`], label: t('Duplicate current posting row') },
        { keys: [`${mod}⌫`], label: t('Delete empty posting row') },
        { keys: [`${mod}.`], label: t('Toggle Cleared / Pending') },
        { keys: [`⇧${mod}↵`], label: t('Save & New (0ms feed)') },
        { keys: [`${mod}↵`], label: t('Tear off & paste') },
      ],
    },
    {
      title: t('Balance Assertion'),
      items: [
        { keys: ['T'], label: t('Set statement date to today') },
        { keys: ['[', ']'], label: t('Adjust statement date ±1 day') },
        { keys: [`${mod}↵`], label: t('Save Balance Assertion') },
        { keys: ['Esc'], label: t('Close modal') },
      ],
    },
  ]);
</script>

<ModalShell
  ariaLabel={t('Keyboard Shortcuts')}
  testId="shortcuts-help-modal"
  maxWidthClass="max-w-2xl"
  zIndexClass="z-[65]"
  backdropClass="items-center justify-center p-4"
  dialogClass="flex max-h-[84vh] flex-col rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-2xl outline-none"
  closeOnEscape={false}
  focusDialogOnMount={true}
  onClose={() => ledger.closeShortcutsHelp(true)}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-5 py-3"
  >
    <div class="flex items-center gap-2">
      <Icon name="keyboard" size={15} class="text-accent" />
      <h2 class="ink-display text-amount text-ink">{t('Keyboard Shortcuts')}</h2>
    </div>
    <button
      type="button"
      onclick={() => ledger.closeShortcutsHelp(true)}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
      aria-label={t('Close keyboard shortcuts')}
    >
      <Icon name="x" size={15} />
    </button>
  </div>

  <div class="grid flex-1 grid-cols-1 gap-3.5 overflow-y-auto bg-slip px-5 py-4 sm:grid-cols-2">
    {#each groups as group (group.title)}
      <section class="rounded-[2px] border border-dashed border-border-strong bg-paper p-3">
        <h3 class="mb-2 text-caption font-bold uppercase tracking-[0.08em] text-ink-muted">
          {group.title}
        </h3>
        <div class="space-y-1.5">
          {#each group.items as item (item.label)}
            <div class="flex items-center justify-between gap-3 text-compact">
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
</ModalShell>
