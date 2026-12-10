<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import AccountsPage from './features/accounts/AccountsPage.svelte';
  import CommandPaletteModal from './features/command-palette/CommandPaletteModal.svelte';
  import BalanceAssertionModal from './features/entry-form/BalanceAssertionModal.svelte';
  import InstallmentPlanModal from './features/entry-form/InstallmentPlanModal.svelte';
  import PostingActionsModal from './features/entry-form/PostingActionsModal.svelte';
  import RepeatTransactionModal from './features/entry-form/RepeatTransactionModal.svelte';
  import TransactionFormModal from './features/entry-form/TransactionFormModal.svelte';
  import DashboardPage from './features/overview/DashboardPage.svelte';
  import FilterBar from './features/register/FilterBar.svelte';
  import VirtualRegister from './features/register/VirtualRegister.svelte';
  import TopNav from './features/shell/TopNav.svelte';
  import ShortcutsHelpModal from './features/shortcuts/ShortcutsHelpModal.svelte';
  import Icon from './lib/components/Icon.svelte';
  import {
    DOUBLE_ESC_WINDOW_MS,
    hasPrimaryMod,
    isComposing,
    isEditableTarget,
  } from './lib/shortcuts';
  import { ledger } from './state/ledger.svelte';

  const GO_CHORD_WINDOW_MS = 700;

  let lastMainEscapeAt = 0;
  let lastGoKeyAt = 0;

  $effect(() => {
    if (
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen ||
      ledger.activeModal.kind !== 'none'
    ) {
      lastMainEscapeAt = 0;
      lastGoKeyAt = 0;
    }
  });

  onMount(() => {
    void ledger.init();
  });

  onDestroy(() => {
    ledger.destroy();
  });

  function isInteractiveControl(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return Boolean(target.closest('button, a, input, textarea, select, [contenteditable="true"]'));
  }

  function handleGlobalKeyDown(e: KeyboardEvent) {
    if (ledger.switchingWorkspace || isComposing(e)) return;

    if (e.key === 'Escape') {
      lastGoKeyAt = 0;

      if (ledger.shortcutsHelpOpen) {
        lastMainEscapeAt = 0;
        e.preventDefault();
        ledger.closeShortcutsHelp(true);
        return;
      }

      if (ledger.commandPaletteOpen) {
        lastMainEscapeAt = 0;
        e.preventDefault();
        ledger.closeCommandPalette(true);
        return;
      }

      if (ledger.activeModal.kind !== 'none' || e.defaultPrevented) {
        lastMainEscapeAt = 0;
        return;
      }

      if (!hasPrimaryMod(e) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (e.repeat) return;

        const now = Date.now();
        const isDoubleEsc = lastMainEscapeAt > 0 && now - lastMainEscapeAt <= DOUBLE_ESC_WINDOW_MS;
        if (isDoubleEsc) {
          lastMainEscapeAt = 0;
          void ledger.resetAccountTreeFilter();
        } else {
          lastMainEscapeAt = now;
          void ledger.resetFilterBar();
        }

        if (e.target instanceof HTMLElement && isEditableTarget(e.target)) {
          e.target.blur();
        }
        return;
      }
    }

    const key = e.key.toLowerCase();

    if (hasPrimaryMod(e) && !e.altKey) {
      lastGoKeyAt = 0;

      if (key === 'k') {
        e.preventDefault();
        if (ledger.commandPaletteOpen) {
          ledger.closeCommandPalette(true);
        } else {
          ledger.openCommandPalette();
        }
        return;
      }

      if (
        key === 'n' &&
        ledger.activeModal.kind === 'none' &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen
      ) {
        e.preventDefault();
        ledger.openNewTransaction(
          ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
          ledger.filter.accountPrefix,
        );
        return;
      }

      if (
        key === 'b' &&
        ledger.activeModal.kind === 'none' &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen
      ) {
        e.preventDefault();
        ledger.openNewBalanceAssertion();
        return;
      }

      if (
        key === 'z' &&
        ledger.activeModal.kind === 'none' &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        if (e.shiftKey) {
          void ledger.redo();
        } else {
          void ledger.undo();
        }
        return;
      }
    }

    if (
      e.key === '?' &&
      !hasPrimaryMod(e) &&
      !e.altKey &&
      !ledger.commandPaletteOpen &&
      !isEditableTarget(e.target) &&
      !(document.activeElement instanceof HTMLElement && isEditableTarget(document.activeElement))
    ) {
      lastGoKeyAt = 0;
      e.preventDefault();
      ledger.toggleShortcutsHelp();
      return;
    }

    // Remaining shortcuts require no open modal/palette and focus outside editable controls
    if (
      ledger.activeModal.kind !== 'none' ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen ||
      isEditableTarget(e.target)
    ) {
      return;
    }

    if (!hasPrimaryMod(e) && !e.altKey && !e.shiftKey) {
      // Focus global filter search with '/'
      if (e.key === '/') {
        lastGoKeyAt = 0;
        const input = document.querySelector<HTMLInputElement>('[data-global-filter-search]');
        if (input) {
          e.preventDefault();
          input.focus();
          input.select();
        }
        return;
      }

      // Two-key Go-to navigation chords: g d / g t / g a
      const now = Date.now();
      if (lastGoKeyAt > 0 && now - lastGoKeyAt <= GO_CHORD_WINDOW_MS) {
        lastGoKeyAt = 0;
        if (key === 'd') {
          e.preventDefault();
          void ledger.navigate('dashboard');
          return;
        }
        if (key === 't') {
          e.preventDefault();
          void ledger.navigate('transactions');
          return;
        }
        if (key === 'a') {
          e.preventDefault();
          void ledger.navigate('accounts');
          return;
        }
      }

      if (key === 'g') {
        lastGoKeyAt = now;
        return;
      }

      lastGoKeyAt = 0;

      // Register keyboard navigation (active on Transactions page and Single Account statement)
      if (!ledger.isRegisterActive) return;

      if (key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        ledger.moveSelection(1);
        return;
      }
      if (key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        ledger.moveSelection(-1);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (ledger.activePage === 'transactions') {
          ledger.moveSelectionByDay(1);
        } else {
          ledger.moveSelection(1);
        }
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (ledger.activePage === 'transactions') {
          ledger.moveSelectionByDay(-1);
        } else {
          ledger.moveSelection(-1);
        }
        return;
      }
      if (e.key === 'Enter') {
        // Let focused nested buttons/links handle their own Enter natively (P1.6)
        if (isInteractiveControl(e.target)) return;
        const selected = ledger.getSelectedRow();
        if (selected?.kind === 'transaction' && selected.transaction) {
          e.preventDefault();
          ledger.openEditTransaction(selected.transaction);
        }
        return;
      }
      if (key === 'e') {
        const selected = ledger.getSelectedRow();
        if (selected?.kind === 'transaction' && selected.transaction) {
          e.preventDefault();
          ledger.openEditTransaction(selected.transaction);
        }
        return;
      }
      if (key === 'a') {
        e.preventDefault();
        ledger.openNewTransaction(ledger.getSelectedRowDate(), ledger.filter.accountPrefix);
        return;
      }
      if (key === 'd') {
        const selected = ledger.getSelectedRow();
        if (selected?.kind === 'transaction' && selected.transaction) {
          e.preventDefault();
          ledger.openDuplicateTransaction(selected.transaction);
        }
        return;
      }
      if (key === 'r') {
        const selected = ledger.getSelectedRow();
        if (selected?.kind === 'transaction' && selected.transaction) {
          e.preventDefault();
          ledger.openPostingActions(selected.transaction);
        }
      }
    }
  }
</script>

<svelte:window onkeydown={handleGlobalKeyDown} />

<div
  inert={ledger.switchingWorkspace}
  class="flex h-screen w-screen flex-col overflow-hidden bg-canvas text-ink"
>
  <!-- Top Horizontal Navigation Bar -->
  <TopNav />

  <!-- Global Filter Bar (applies uniformly across Dashboard, Transactions, Accounts, and future pages) -->
  <FilterBar />

  <!-- Split Workbench / Overlay Drawer Host -->
  <div class="relative flex min-h-0 flex-1 flex-row overflow-hidden bg-desk">
    <!-- Active Page Canvas -->
    <main class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-paper">
      {#if ledger.activePage === 'dashboard'}
        <DashboardPage />
      {:else if ledger.activePage === 'transactions'}
        <VirtualRegister />
      {:else}
        <AccountsPage />
      {/if}
    </main>

    <!-- Non-blocking 240ms Torn-Slip Paste Ghost (plays even after POS closes or resets for Save & New) -->
    {#if ledger.tornSlipGhost && ledger.activePage === 'transactions'}
      {#key ledger.tornSlipGhost.seq}
        <div
          aria-hidden="true"
          data-testid="torn-slip-ghost"
          class="animate-slip-tear pointer-events-none fixed top-[94px] right-[18px] z-45 w-[372px] min-[1200px]:w-[412px]"
        >
          <div
            class="rounded-t-[2px] border border-border-strong border-t-2 border-t-positive bg-slip px-3 py-2.5 shadow-lg"
          >
            <div class="flex items-center justify-between gap-2 text-[10px] text-positive">
              <span class="num font-bold uppercase tracking-[0.08em]">PASTING TO FOLIO</span>
              <span class="num font-bold">{ledger.tornSlipGhost.date}</span>
            </div>
            <div class="ink-display mt-1 truncate text-[13.5px] text-ink">
              {ledger.tornSlipGhost.memo || 'Journal Entry'}
            </div>
          </div>
          <div class="serrated-edge"></div>
        </div>
      {/key}
    {/if}

    <!-- Right-Docked NO.80 PRESS POS Workbench (split on Transactions, context-preserving drawer on Dashboard/Accounts) -->
    {#if ledger.activeModal.kind === 'transaction'}
      {#if ledger.activePage !== 'transactions'}
        <div
          class="fixed inset-0 z-35 bg-black/25"
          role="presentation"
          onmousedown={(e) => {
            if (e.target === e.currentTarget && ledger.activeModal.kind === 'transaction') {
              ledger.requestCloseModal(ledger.activeModal.seq);
            }
          }}
        ></div>
      {/if}

      <aside
        data-testid="pos-printer-dock"
        data-dock-mode={ledger.activePage === 'transactions' ? 'split' : 'drawer'}
        class={ledger.activePage === 'transactions'
          ? 'relative z-20 flex h-full w-[396px] shrink-0 flex-col border-l border-border-strong bg-desk p-2 min-[1200px]:w-[436px]'
          : 'fixed top-[42px] right-0 bottom-0 z-40 flex w-[396px] flex-col border-l border-border-strong bg-desk p-2 shadow-2xl min-[1200px]:w-[436px]'}
      >
        {#key `tx:${ledger.activeModal.seq}`}
          <TransactionFormModal
            presentation={ledger.activePage === 'transactions' ? 'split' : 'drawer'}
            modalSeq={ledger.activeModal.seq}
            mode={ledger.activeModal.mode}
            initial={ledger.activeModal.initial}
            initialDate={ledger.activeModal.initialDate ?? null}
            initialAccount={ledger.activeModal.initialAccount ?? null}
            sourceTxUpdate={ledger.activeModal.sourceTxUpdate ?? null}
            refundLink={ledger.activeModal.refundLink ?? null}
          />
        {/key}
      </aside>
    {/if}
  </div>

  <!-- Auxiliary Modals (keyed by modal seq; kept mounted beneath Command Palette, P1.7) -->
  {#if ledger.activeModal.kind === 'balance'}
    {#key `bal:${ledger.activeModal.seq}`}
      <BalanceAssertionModal
        modalSeq={ledger.activeModal.seq}
        defaultAccount={ledger.activeModal.defaultAccount}
      />
    {/key}
  {:else if ledger.activeModal.kind === 'posting-actions'}
    {#key `pa:${ledger.activeModal.seq}`}
      <PostingActionsModal
        modalSeq={ledger.activeModal.seq}
        transaction={ledger.activeModal.transaction}
      />
    {/key}
  {:else if ledger.activeModal.kind === 'installment'}
    {#key `inst:${ledger.activeModal.seq}`}
      <InstallmentPlanModal
        modalSeq={ledger.activeModal.seq}
        transaction={ledger.activeModal.transaction}
        postingIndex={ledger.activeModal.postingIndex}
      />
    {/key}
  {:else if ledger.activeModal.kind === 'repeat'}
    {#key `rep:${ledger.activeModal.seq}`}
      <RepeatTransactionModal
        modalSeq={ledger.activeModal.seq}
        transaction={ledger.activeModal.transaction}
        postingIndex={ledger.activeModal.postingIndex}
      />
    {/key}
  {/if}

  <!-- Command Palette layered independently on top (z-60) -->
  {#if ledger.commandPaletteOpen}
    <CommandPaletteModal />
  {/if}

  <!-- Keyboard Shortcuts Help layered independently on top (z-[65]) -->
  {#if ledger.shortcutsHelpOpen}
    <ShortcutsHelpModal />
  {/if}

  <!-- Toast Notifications -->
  {#if ledger.toasts.length > 0}
    <div class="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
      {#each ledger.toasts as toast (toast.id)}
        <div
          class="pointer-events-auto flex items-center gap-2 rounded-[3px] border border-t-2 px-3 py-2 text-[12px] shadow-lg {toast.tone ===
          'error'
            ? 'border-negative/55 border-t-negative bg-negative-soft text-negative'
            : toast.tone === 'warning'
              ? 'border-warning/55 border-t-warning bg-warning-soft text-warning'
              : toast.tone === 'success'
                ? 'border-positive/55 border-t-positive bg-positive-soft text-positive'
                : 'border-border-strong border-t-ink bg-slip text-ink'}"
        >
          <span>{toast.message}</span>
          <button
            type="button"
            onclick={() => ledger.dismissToast(toast.id)}
            class="opacity-70 hover:opacity-100"
            aria-label="Dismiss"
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      {/each}
    </div>
  {/if}
</div>
