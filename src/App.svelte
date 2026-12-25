<script lang="ts">
  import { initLanguage, t } from './lib/i18n/index.svelte';
  import { onDestroy, onMount } from 'svelte';
  import AccountsPage from './features/accounts/AccountsPage.svelte';
  import AnalyticsPage from './features/analytics/AnalyticsPage.svelte';
  import ModalShell from './lib/components/ModalShell.svelte';
  import BudgetsPage from './features/budgets/BudgetsPage.svelte';
  import CommandPaletteModal from './features/command-palette/CommandPaletteModal.svelte';
  import BalanceAssertionModal from './features/entry-form/BalanceAssertionModal.svelte';
  import InstallmentPlanModal from './features/entry-form/InstallmentPlanModal.svelte';
  import PostingActionsModal from './features/entry-form/PostingActionsModal.svelte';
  import RepeatTransactionModal from './features/entry-form/RepeatTransactionModal.svelte';
  import TransactionFormModal from './features/entry-form/TransactionFormModal.svelte';
  import GitBackupModal from './features/git-backup/GitBackupModal.svelte';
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
  import { ledger, type PastedSlipFeedback } from './state/ledger.svelte';

  const demoParams =
    ledger.api.mode === 'demo' ? new URLSearchParams(window.location.search) : null;
  onDestroy(initLanguage(demoParams?.get('lang') ?? null));

  if (demoParams?.get('page') === 'transactions') {
    ledger.activePage = 'transactions';
  } else if (demoParams?.get('page') === 'accounts') {
    ledger.activePage = 'accounts';
    ledger.filter = { ...ledger.filter, accountPrefix: demoParams.get('account') || null };
  }

  const GO_CHORD_WINDOW_MS = 700;

  let lastMainEscapeAt = 0;
  let lastGoKeyAt = 0;

  /**
   * Animates a freshly torn receipt from the bottom-right NO.80 PRESS slot directly onto its
   * matching open day column (`[data-day-group]`) or closed monthly ledger spine (`[data-month-spine]`).
   * Gracefully falls back when reduced-motion is enabled or WAAPI / layout rects are unavailable.
   */
  function flyTornSlip(node: HTMLElement, ghost: PastedSlipFeedback) {
    if (
      typeof window === 'undefined' ||
      typeof node.animate !== 'function' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const start = ghost.startRect;
    const targetEl =
      document.querySelector<HTMLElement>(`[data-day-group="${ghost.date}"]`) ??
      document.querySelector<HTMLElement>(`[data-preview-date="${ghost.date}"]`) ??
      document.querySelector<HTMLElement>(`[data-month-spine="${ghost.date.slice(0, 7)}"]`) ??
      document.querySelector<HTMLElement>(`[data-opened-book="${ghost.date.slice(0, 7)}"]`);
    const liveRect = targetEl?.getBoundingClientRect();
    const targetRect =
      liveRect && liveRect.width > 0 && liveRect.height > 0
        ? {
            left: liveRect.left,
            top: liveRect.top,
            width: liveRect.width,
            height: liveRect.height,
          }
        : ghost.targetRect;

    if (
      !start ||
      start.width <= 0 ||
      start.height <= 0 ||
      !targetRect ||
      targetRect.width <= 0 ||
      targetRect.height <= 0
    ) {
      node.classList.add('animate-slip-tear');
      return;
    }

    const startCenterX = start.left + start.width / 2;
    const startCenterY = start.top + Math.min(start.height * 0.35, 96);
    const targetCenterX = targetRect.left + targetRect.width / 2;
    const targetCenterY = targetRect.top + Math.min(targetRect.height * 0.35, 160);
    const dx = targetCenterX - startCenterX;
    const dy = targetCenterY - startCenterY;

    const anim = node.animate(
      [
        {
          transform: 'translate3d(0px, 0px, 0px) scale(1) rotate(0deg)',
          opacity: 1,
        },
        {
          transform: `translate3d(${Math.round(dx * 0.22)}px, ${Math.round(Math.min(dy * 0.25, -30))}px, 0px) scale(0.92) rotate(-2deg)`,
          opacity: 0.98,
          offset: 0.28,
        },
        {
          transform: `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0px) scale(0.32) rotate(-5deg)`,
          opacity: 0,
        },
      ],
      {
        duration: 330,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      },
    );

    return {
      destroy() {
        anim.cancel();
      },
    };
  }

  $effect(() => {
    if (
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen ||
      ledger.gitBackupModalOpen ||
      ledger.budgetModalOpen ||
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
    if (ledger.budgetImpact) {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        ledger.finishBudgetImpact(false);
      }
      return;
    }
    if (ledger.switchingWorkspace || isComposing(e)) return;

    if (e.key === 'Escape') {
      lastGoKeyAt = 0;

      if (ledger.shortcutsHelpOpen) {
        lastMainEscapeAt = 0;
        e.preventDefault();
        ledger.closeShortcutsHelp(true);
        return;
      }

      if (ledger.gitBackupModalOpen) {
        lastMainEscapeAt = 0;
        e.preventDefault();
        ledger.closeGitBackupModal(true);
        return;
      }

      if (ledger.commandPaletteOpen) {
        lastMainEscapeAt = 0;
        e.preventDefault();
        ledger.closeCommandPalette(true);
        return;
      }

      if (ledger.activeModal.kind !== 'none' || ledger.budgetModalOpen || e.defaultPrevented) {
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
        !ledger.budgetModalOpen &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen &&
        !ledger.gitBackupModalOpen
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
        !ledger.budgetModalOpen &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen &&
        !ledger.gitBackupModalOpen
      ) {
        e.preventDefault();
        ledger.openNewBalanceAssertion();
        return;
      }

      if (
        key === 'z' &&
        ledger.activeModal.kind === 'none' &&
        !ledger.budgetModalOpen &&
        !ledger.commandPaletteOpen &&
        !ledger.shortcutsHelpOpen &&
        !ledger.gitBackupModalOpen &&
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
      ledger.budgetModalOpen ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen ||
      ledger.gitBackupModalOpen ||
      isEditableTarget(e.target)
    ) {
      return;
    }

    if (
      e.key === 'ArrowLeft' &&
      hasPrimaryMod(e) &&
      !e.altKey &&
      !e.shiftKey &&
      !e.defaultPrevented &&
      ledger.canGoBack
    ) {
      e.preventDefault();
      if (!e.repeat) void ledger.goBack();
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

      // Two-key Go-to navigation chords: g d / g t / g b / g a / g r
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
        if (key === 'b') {
          e.preventDefault();
          void ledger.navigate('budgets');
          return;
        }
        if (key === 'a') {
          e.preventDefault();
          void ledger.navigate('accounts');
          return;
        }
        if (key === 'r') {
          e.preventDefault();
          void ledger.navigate('analytics');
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
      if (key === 'c' && !e.repeat && !e.defaultPrevented) {
        e.preventDefault();
        void ledger.clearSelectedTransaction();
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

  <!-- Global Filter Bar (applies uniformly across Dashboard, Transactions, Accounts, and Analytics) -->
  {#if ledger.activePage !== 'budgets'}
    <FilterBar />
  {/if}

  <!-- Split Workbench / Overlay Drawer Host -->
  <div class="relative flex min-h-0 flex-1 flex-row overflow-hidden bg-desk">
    <!-- Active Page Canvas -->
    <main class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-paper">
      {#if ledger.activePage === 'dashboard'}
        <DashboardPage />
      {:else if ledger.activePage === 'transactions'}
        <VirtualRegister />
      {:else if ledger.activePage === 'budgets'}
        <BudgetsPage />
      {:else if ledger.activePage === 'analytics'}
        <AnalyticsPage />
      {:else}
        <AccountsPage />
      {/if}
    </main>

    <!-- Non-blocking Dynamic Torn-Slip Flight Ghost (flies from NO.80 PRESS to target Day Column or Month Book Spine) -->
    {#if ledger.tornSlipGhost && ledger.activePage === 'transactions'}
      {@const ghost = ledger.tornSlipGhost}
      {#key ghost.seq}
        <div
          use:flyTornSlip={ghost}
          aria-hidden="true"
          data-testid="torn-slip-ghost"
          style={ghost.startRect
            ? `left: ${Math.round(ghost.startRect.left)}px; top: ${Math.round(ghost.startRect.top)}px; width: ${Math.round(ghost.startRect.width)}px;`
            : undefined}
          class="pointer-events-none fixed z-45 {ghost.startRect
            ? ''
            : 'inset-x-0 bottom-[120px] mx-auto w-[380px] min-[1200px]:w-[408px]'}"
        >
          <div class="serrated-edge-top"></div>
          <div
            class="border-x border-border-strong border-t border-t-positive/40 bg-slip px-3 py-2.5 shadow-xl"
          >
            <div class="flex items-center justify-between gap-2 text-caption text-positive">
              <span class="num font-bold uppercase tracking-[0.08em]">
                {ghost.mutationKind === 'update' ? t('UPDATING LEDGER') : t('PASTING TO LEDGER')}
              </span>
              <span class="num font-bold">{ghost.date}</span>
            </div>
            <div class="ink-display mt-1 truncate text-lead text-ink">
              {ghost.memo || t('Journal Entry')}
            </div>
            {#if ghost.summaryLine}
              <div class="num mt-0.5 truncate text-note text-ink-muted">
                {ghost.summaryLine}
              </div>
            {/if}
          </div>
          <div class="serrated-edge"></div>
        </div>
      {/key}
    {/if}

    <!-- Lightweight Retracting NO.80 PRESS Base Ghost (plays 200ms downward slide after normal Save or Cancel) -->
    {#if ledger.exitingPrinterVisible && ledger.activeModal.kind !== 'transaction'}
      {@const retractShiftPx =
        ledger.activePage === 'transactions' ? ledger.printerHorizontalShiftPx : 0}
      {#key ledger.exitingPrinterSeq}
        <div
          aria-hidden="true"
          class="pointer-events-none fixed inset-x-0 bottom-0 z-39 flex justify-center px-3"
        >
          <div
            style={retractShiftPx !== 0
              ? `transform: translate3d(${retractShiftPx}px, 0, 0);`
              : undefined}
            class="w-[396px] max-w-full min-[1200px]:w-[424px]"
          >
            <div data-testid="pos-printer-retract" class="animate-pos-base-retract w-full">
              <div
                class="rounded-t-[8px] border border-b-0 border-bezel-edge bg-bezel px-3 pt-1.5 pb-2.5 text-[#efe9dc] shadow-[0_-6px_24px_rgba(0,0,0,0.28)]"
              >
                <div class="mb-2 h-[6px] rounded-[2px] border border-bezel-edge bg-black/80"></div>
                <div class="flex items-center gap-2">
                  <span class="h-[6px] w-[6px] rounded-[1px] bg-[#4ec493]/70"></span>
                  <span
                    class="num text-caption font-bold uppercase tracking-[0.14em] text-[#efe9dc]"
                  >
                    NO.80 PRESS
                  </span>
                  <span class="num text-caption uppercase tracking-[0.06em] text-[#8f8679]">
                    {t('· DOUBLE-ENTRY TICKET')}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      {/key}
    {/if}

    <!-- Unified Bottom-Center Upward-Feeding NO.80 PRESS POS Printer -->
    {#if ledger.activeModal.kind === 'transaction'}
      {@const printerShiftPx =
        ledger.activePage === 'transactions' ? ledger.printerHorizontalShiftPx : 0}
      {#if ledger.activePage !== 'transactions'}
        <div
          class="fixed inset-0 z-35 bg-black/15"
          role="presentation"
          onmousedown={(e) => {
            if (e.target === e.currentTarget && ledger.activeModal.kind === 'transaction') {
              ledger.requestCloseModal(ledger.activeModal.seq);
            }
          }}
        ></div>
      {/if}

      <div class="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3">
        <div
          data-testid="pos-printer-shift-shell"
          data-printer-shift={printerShiftPx}
          style={printerShiftPx !== 0
            ? `transform: translate3d(${printerShiftPx}px, 0, 0);`
            : undefined}
          class="w-[396px] max-w-full transition-transform duration-150 ease-out min-[1200px]:w-[424px]"
        >
          <aside
            data-testid="pos-printer-dock"
            data-dock-mode="center"
            class="animate-pos-base-rise pointer-events-auto flex w-full flex-col justify-end"
          >
            {#key `tx:${ledger.activeModal.seq}`}
              <TransactionFormModal
                presentation="dock"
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
        </div>
      </div>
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

  {#if ledger.budgetImpact}
    {@const impact = ledger.budgetImpact}
    <ModalShell
      ariaLabel={t('Review budget changes')}
      maxWidthClass="max-w-lg"
      zIndexClass="z-[75]"
      onClose={() => ledger.finishBudgetImpact(false)}
      focusDialogOnMount
    >
      <section class="space-y-3 p-5 text-note">
        <h2 class="ink-display text-section">{t('Review budget changes')}</h2>
        <p>
          {t(
            'Saving will suspend confirmed payments for {0}. Review them under Budgets → Payments.',
            impact.affected.map((id) => '#' + id).join(', '),
          )}
        </p>
        {#each impact.after.pools as pool (pool.currency)}
          <div class="num">
            {t(
              'Ready {0} · {1} → {2}',
              pool.currency,
              impact.before.pools.find((b) => b.currency === pool.currency)?.readyToAssign ?? '0',
              pool.readyToAssign,
            )}
          </div>
        {/each}
        <div class="flex justify-end gap-3">
          <button type="button" onclick={() => ledger.finishBudgetImpact(false)}
            >{t('Cancel')}</button
          >
          <button
            type="button"
            class="bg-ink px-3 py-2 text-slip"
            onclick={() => ledger.finishBudgetImpact(true)}>{t('Save changes')}</button
          >
        </div>
      </section>
    </ModalShell>
  {/if}
  <!-- Command Palette layered independently on top (z-60) -->
  {#if ledger.commandPaletteOpen}
    <CommandPaletteModal />
  {/if}

  <!-- Git Backup & Sync Modal layered independently on top (z-[62]) -->
  {#if ledger.gitBackupModalOpen}
    <GitBackupModal />
  {/if}

  <!-- Keyboard Shortcuts Help layered independently on top (z-[65]) -->
  {#if ledger.shortcutsHelpOpen}
    <ShortcutsHelpModal />
  {/if}

  <!-- Toast Notifications (anchor bottom-right, clear of centered NO.80 PRESS and left-aligned target day) -->
  {#if ledger.toasts.length > 0}
    <div class="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2">
      {#each ledger.toasts as toast (toast.id)}
        <div
          class="pointer-events-auto flex items-center gap-2 rounded-[3px] border border-t-2 px-3 py-2 text-body shadow-lg {toast.tone ===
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
            aria-label={t('Dismiss')}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      {/each}
    </div>
  {/if}
</div>
