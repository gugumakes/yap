import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { flushSync, mount, tick, unmount } from 'svelte';
import { EMPTY_REGISTER_FILTER, type RegisterRowDto } from '../api/types';
import App from '../App.svelte';
import DateInput from '../lib/components/DateInput.svelte';
import TagTokenInput from '../lib/components/TagTokenInput.svelte';
import { todayIso } from '../lib/date';
import { DOUBLE_ESC_WINDOW_MS } from '../lib/shortcuts';
import { ledger } from '../state/ledger.svelte';
import AccountsPage from './accounts/AccountsPage.svelte';
import AccountChartBand from './accounts/AccountChartBand.svelte';
import type { AccountPeriodMetrics } from './accounts/accountAnalysis';
import TransactionFormModal from './entry-form/TransactionFormModal.svelte';
import DashboardPage from './overview/DashboardPage.svelte';
import FilterBar from './register/FilterBar.svelte';
import VirtualRegister from './register/VirtualRegister.svelte';

const mountedApps: Record<string, unknown>[] = [];

async function firstRegisterTransaction() {
  const cached = [...ledger.registerRows.values()].find((r) => r.kind === 'transaction');
  if (cached?.transaction) return cached.transaction;
  const page = await ledger.api.queryRegister({
    filter: { ...EMPTY_REGISTER_FILTER },
    offset: 0,
    limit: 20,
    sortDirection: 'desc',
  });
  const row = page.rows.find((r) => r.kind === 'transaction');
  if (!row?.transaction) throw new Error('Expected a transaction in the demo register');
  return row.transaction;
}

function getComboboxOptions(input: HTMLInputElement): HTMLButtonElement[] {
  const listboxId = input.getAttribute('aria-controls');
  if (!listboxId) return [];
  const listbox = document.getElementById(listboxId);
  if (!listbox) return [];
  return [...listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
}

function filterInput(target: HTMLElement, field: string) {
  const label = field === 'Tag filter scope' ? field : `Filter by ${field}`;
  return target.querySelector<HTMLInputElement>(`input[role="combobox"][aria-label="${label}"]`)!;
}

function searchFilter(input: HTMLInputElement, query: string) {
  input.focus();
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function pressFilterKey(input: HTMLInputElement, key: string, isComposing = false) {
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }),
  );
  flushSync();
}

function pickFilter(input: HTMLInputElement, value: string) {
  input.click();
  flushSync();
  const option = getComboboxOptions(input).find((button) => button.value === value)!;
  option.click();
  flushSync();
}

function mountTarget(): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

afterEach(async () => {
  for (const inst of mountedApps.splice(0)) {
    try {
      await unmount(inst);
    } catch {
      // ignore already unmounted
    }
  }
  ledger.closeCommandPalette(false);
  ledger.closeShortcutsHelp(false);
  ledger.closeGitBackupModal(false);
  ledger.closeModal();
  ledger.closeArchiveMonth();
  ledger.setRegisterViewPref('books');
  ledger.activePage = 'dashboard';
  ledger.accountTreeExpanded = {};
  ledger.accountsOwnerTab = '__all__';
  ledger.analyticsTab = 'cashflow';
  ledger.dashboardRangeMonths = 6;
  document.body.innerHTML = '';
});

describe('Mounted Svelte 5 UI regression tests (P1.1, P1.2, P1.6, P1.7, P2.5)', () => {
  test('workspace picker preserves the current view on cancel or failure and reloads on a switch', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await tick();
    const trigger = target.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-menu-trigger"]',
    )!;
    function pickerButton() {
      trigger.click();
      flushSync();
      return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) =>
        button.textContent?.includes('Switch workspace'),
      );
    }
    expect(pickerButton()).toBeUndefined(); // Browser demo
    trigger.click();
    flushSync();

    let outcome: 'cancel' | 'error' | 'switch' = 'cancel';
    let calls = 0;
    const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
    ledger.api.switchWorkspace = async () => {
      calls++;
      if (outcome === 'error') throw new Error('Folder is locked');
      return outcome === 'switch';
    };
    try {
      const cancel = pickerButton()!;
      cancel.click();
      expect(ledger.switchingWorkspace).toBe(true);
      await tick();
      expect(ledger.switchingWorkspace).toBe(false);
      expect(reload).not.toHaveBeenCalled();

      outcome = 'error';
      pickerButton()!.click();
      await tick();
      expect(ledger.toasts.at(-1)?.message).toContain('Folder is locked');
      expect(ledger.switchingWorkspace).toBe(false);
      expect(reload).not.toHaveBeenCalled();

      outcome = 'switch';
      pickerButton()!.click();
      await tick();
      expect(calls).toBe(3);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(ledger.switchingWorkspace).toBe(true); // Outgoing view stays inert until replaced.
    } finally {
      delete ledger.api.switchWorkspace;
      reload.mockRestore();
      ledger.switchingWorkspace = false;
    }
  });

  test('Cmd+Left consumes one view and restores account search without intercepting editing', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.init();
    await ledger.resetFilter();
    await ledger.navigate('accounts');
    await tick();
    const search = () =>
      target.querySelector<HTMLInputElement>('input[aria-label="Filter accounts"]')!;
    searchFilter(search(), 'Bank');
    await ledger.navigate('transactions');
    await ledger.setRegisterViewPref('days');
    await tick();
    const back = (el: EventTarget) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    expect(back(target.querySelector('[data-global-filter-search]')!)).toBe(true);
    ledger.openCommandPalette();
    expect(back(window)).toBe(true);
    ledger.closeCommandPalette(false);
    expect(ledger.activePage).toBe('transactions');
    const goBack = spyOn(ledger, 'goBack');
    try {
      expect(back(window)).toBe(false);
      await goBack.mock.results[0]!.value;
      await tick();
      expect(ledger.activePage).toBe('accounts');
      expect(search().value).toBe('Bank');
      expect(ledger.registerViewPref).toBe('days');
      expect(back(window)).toBe(true);
      expect(goBack).toHaveBeenCalledTimes(1);
    } finally {
      goBack.mockRestore();
    }
  });

  test('Back loads the visible register once and reuses unchanged overview and tree data', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.drillToTransactions({ ...EMPTY_REGISTER_FILTER, dateTo: '2026-11-30' });
    const query = spyOn(ledger.api, 'queryRegister');
    const overview = spyOn(ledger.api, 'getOverview');
    const tree = spyOn(ledger.api, 'getAccountTree');
    try {
      await ledger.navigate('dashboard');
      await ledger.goBack();
      await tick();
      expect(query).toHaveBeenCalledTimes(1);
      expect(overview).not.toHaveBeenCalled();
      expect(tree).not.toHaveBeenCalled();

      await ledger.setFilter({ payee: 'ChinaAMC' });
      query.mockClear();
      overview.mockClear();
      tree.mockClear();
      await ledger.goBack();
      await tick();
      expect(query).toHaveBeenCalledTimes(1);
      expect(overview).toHaveBeenCalledTimes(1);
      expect(tree).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
      overview.mockRestore();
      tree.mockRestore();
      await ledger.resetFilter();
    }
  });

  test('day-grouped card register groups by day, omits running/final balance clutter, places tags bottom-left & project bottom-right, keeps payee on posting, and renders per-posting owner emojis', async () => {
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await ledger.resetFilter();
    await ledger.setFilter({
      accountPrefix: 'Assets:Cash',
      dateFrom: '2026-10-12',
      dateTo: '2026-10-12',
    });
    const target = mountTarget();
    // Give the horizontal virtualizer a viewport in the layout-free DOM test environment.
    const height = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientHeight');
    const width = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1200,
    });
    try {
      const inst = mount(VirtualRegister, { target });
      mountedApps.push(inst);
      flushSync();

      // Store still retains account-level balances from backend, while journal register view omits them
      expect(ledger.registerFinalBalance).toEqual([{ currency: 'JPY', amount: '-52000' }]);
      expect(target.querySelector('[title="Running balance"]')).toBeNull();
      expect(target.textContent).not.toContain('Final balance');

      // Day group wrapper for 2026-10-12
      const dayGroup = target.querySelector<HTMLElement>('[data-day-group="2026-10-12"]');
      expect(dayGroup).toBeTruthy();
      expect(dayGroup?.textContent).toContain('2026-10-12');
      expect(dayGroup?.textContent).toContain('Mon');

      // Payee stays inside its posting row, tags at bottom-left, project at bottom-right
      const postingRows = [...dayGroup!.querySelectorAll<HTMLElement>('[data-posting-row]')];
      expect(postingRows.length).toBe(2);
      expect(postingRows[0]?.textContent).toContain('@Hotel Gracery');
      expect(dayGroup!.querySelector('[data-card-tags]')?.textContent).toContain('#shared/family');
      expect(dayGroup!.querySelector('[data-card-project]')?.textContent).toContain(
        'Tokyo Autumn Trip',
      );

      // Day column width selector switches cleanly between Compact, Standard, and Wide
      const densityButtons = [
        ...target.querySelectorAll<HTMLButtonElement>('[aria-label="Day column width"] button'),
      ];
      expect(densityButtons.map((b) => b.textContent?.trim())).toEqual([
        'Compact',
        'Standard',
        'Wide',
      ]);
      densityButtons[0]!.click();
      flushSync();
      expect(densityButtons[0]!.getAttribute('aria-pressed')).toBe('true');
      densityButtons[2]!.click();
      flushSync();
      expect(densityButtons[2]!.getAttribute('aria-pressed')).toBe('true');
      densityButtons[1]!.click();
      flushSync();
      expect(densityButtons[1]!.getAttribute('aria-pressed')).toBe('true');

      // Reset to all entries and verify multi-leg transaction (>3 legs) renders all visible legs directly without collapse button
      await ledger.resetFilter();
      await ledger.setFilter({ dateFrom: '2026-09-01', dateTo: '2026-09-01' });
      flushSync();
      const openingCard = target.querySelector<HTMLElement>('[data-tx-card]');
      expect(openingCard).toBeTruthy();
      expect(openingCard!.querySelectorAll('[data-posting-row]').length).toBeGreaterThan(3);
      const expandBtn = [...openingCard!.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('more legs'),
      );
      expect(expandBtn).toBeUndefined();

      // Configured owner emojis render on matching postings (2nd account segment)
      const origSummary = ledger.summary;
      const origRows = ledger.registerRows;
      const origTotal = ledger.registerTotalCount;
      try {
        ledger.summary = {
          ...ledger.summary!,
          ownerMode: false,
          ownerEmojis: { Bohan: '🧑‍💻', Family: '🏠' },
        };
        ledger.registerRows = new Map([
          [
            0,
            {
              kind: 'transaction',
              transaction: {
                id: 999001,
                date: '2026-11-22',
                kind: 'standard',
                status: 'cleared',
                project: 'daily',
                tags: ['groceries'],
                memo: '',
                postings: [
                  {
                    account: 'Expenses:Family:Food',
                    amount: '67.92',
                    currency: 'AUD',
                    payee: 'Coles',
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                  {
                    account: 'Assets:Bohan:Bank:Commonwealth',
                    amount: '-67.92',
                    currency: 'AUD',
                    payee: null,
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                ],
              },
              balanceAssertion: null,
            },
          ],
        ]);
        ledger.registerTotalCount = 1;
        flushSync();
        const accountLink = '[title="Open Single Account view: Expenses:Family:Food"]';
        expect(target.querySelector(accountLink)?.textContent?.trim()).toBe('Family:Food');
        expect(target.querySelector('[data-owner-emoji], [data-owner-fallback]')).toBeNull();

        ledger.summary = { ...ledger.summary!, ownerMode: true };
        flushSync();
        expect(target.querySelector(accountLink)?.textContent?.trim()).toBe('Food');
        expect(target.querySelector('[data-owner-emoji="Family"]')?.textContent?.trim()).toBe('🏠');
        expect(target.querySelector('[data-owner-emoji="Bohan"]')?.textContent?.trim()).toBe('🧑‍💻');
      } finally {
        ledger.summary = origSummary;
        ledger.registerRows = origRows;
        ledger.registerTotalCount = origTotal;
      }
    } finally {
      if (height) Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', height);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
      if (width) Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', width);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientWidth');
      await ledger.resetFilter();
    }
  });

  test('P1.1: TransactionFormModal mounts cleanly in create, edit, and duplicate modes without props_invalid_value', async () => {
    await ledger.init();

    // Create mode
    const createTarget = mountTarget();
    const createInst = mount(TransactionFormModal, {
      target: createTarget,
      props: { mode: 'create', initial: null },
    });
    mountedApps.push(createInst);
    flushSync();
    expect(createTarget.querySelector<HTMLInputElement>('#tx-memo')?.placeholder).toBe(
      'New Transaction — add memo...',
    );
    expect(createTarget.textContent).toContain('Save Transaction');

    // Edit mode
    const firstTx = await firstRegisterTransaction();
    const editTarget = mountTarget();
    const editInst = mount(TransactionFormModal, {
      target: editTarget,
      props: { mode: 'edit', initial: firstTx },
    });
    mountedApps.push(editInst);
    flushSync();
    expect(editTarget.querySelector<HTMLInputElement>('#tx-memo')?.placeholder).toBe(
      'Edit Transaction — add memo...',
    );
    expect(editTarget.textContent).toContain('Save Changes');
    expect(editTarget.textContent).toContain(`id ${firstTx.id}`);
  });

  test('editing an account only suggests a currency for an empty posting currency', async () => {
    await ledger.init();
    const target = mountTarget();
    const initial = structuredClone(await firstRegisterTransaction());
    initial.postings[0]!.currency = 'JPY';
    mountedApps.push(mount(TransactionFormModal, { target, props: { mode: 'edit', initial } }));
    flushSync();
    const account = target.querySelector<HTMLInputElement>(
      'input[placeholder*="Assets:Bank:CMB"]',
    )!;
    const currency = target.querySelector<HTMLInputElement>(
      'input[aria-label="Posting 1 currency"]',
    )!;
    searchFilter(account, 'Assets:Bank:USD');
    expect(currency.value).toBe('JPY');
    searchFilter(account, 'CMB');
    pressFilterKey(account, 'Enter');
    expect(account.value).toBe('Assets:Bank:CMB');
    expect(currency.value).toBe('JPY');

    searchFilter(currency, '');
    expect(currency.placeholder).toBe('');
    searchFilter(account, 'Assets:Bank:USD');
    expect(currency.value).toBe('USD');
    searchFilter(account, 'Assets:Bank:CMB');
    expect(currency.value).toBe('USD');
  });

  test('P1.2: pressing "=" on 2nd amount with -100 USD & 720.50 CNY preserves both amounts & switches to Exchange', async () => {
    await ledger.init();
    const target = mountTarget();
    const inst = mount(TransactionFormModal, {
      target,
      props: { mode: 'create', initial: null },
    });
    mountedApps.push(inst);
    flushSync();

    const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
    const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;
    const ccyInputs = [
      ...target.querySelectorAll<HTMLInputElement>(
        'input[aria-label^="Posting "][aria-label$=" currency"]',
      ),
    ];
    expect(amt1).toBeTruthy();
    expect(amt2).toBeTruthy();
    expect(ccyInputs.length).toBeGreaterThanOrEqual(2);

    // Row 1: -100.00 USD
    ccyInputs[0]!.value = 'USD';
    ccyInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    amt1.value = '-100.00';
    amt1.dispatchEvent(new Event('input', { bubbles: true }));

    // Row 2: 720.50 CNY
    ccyInputs[1]!.value = 'CNY';
    ccyInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    amt2.value = '720.50';
    amt2.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Press '=' on 2nd amount field (now async via backend autoBalancePostings IPC)
    amt2.dispatchEvent(new KeyboardEvent('keydown', { key: '=', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    flushSync();

    // Must preserve BOTH amounts & currencies and preview symmetric Equity:Trading legs!
    expect(amt1.value).toBe('-100.00');
    expect(amt2.value).toBe('720.50');
    expect(ccyInputs[0]!.value).toBe('USD');
    expect(ccyInputs[1]!.value).toBe('CNY');
    expect(target.textContent).toContain('Exchange Mode');
    expect(target.textContent).toContain('Equity:Trading:USD');
    expect(target.textContent).toContain('Equity:Trading:CNY');
    expect(target.textContent).toContain('1 USD ≈ 7.2050 CNY');
  });

  test('P1.6 & P1.7: J+Enter edits active selected row on Transactions page, IME Enter is ignored, and Cmd+K preserves unsaved form draft', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await tick();
    flushSync();

    // Find first transaction index and second transaction index
    const txIndices: number[] = [];
    for (let i = 0; i < ledger.registerTotalCount; i++) {
      if (ledger.getRowAt(i)?.kind === 'transaction') txIndices.push(i);
    }
    expect(txIndices.length).toBeGreaterThanOrEqual(2);

    // Select first tx, press J to move selection, verify IME Enter is ignored
    ledger.selectedRowIndex = txIndices[0]!;
    flushSync();

    // Press J until selectedRowIndex reaches txIndices[1]
    const steps = txIndices[1]! - txIndices[0]!;
    for (let s = 0; s < steps; s++) {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }),
      );
    }
    flushSync();
    expect(ledger.selectedRowIndex).toBe(txIndices[1]!);

    // Composing Enter (IME keyCode 229 / isComposing: true) must NOT open edit modal (P1.6)
    const imeEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(imeEvent);
    flushSync();
    expect(ledger.activeModal.kind).toBe('none');

    // Real Enter opens edit modal for the NEWLY selected row (txIndices[1]), NOT row 0!
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.activeModal.kind).toBe('transaction');
    if (ledger.activeModal.kind === 'transaction') {
      expect(ledger.activeModal.initial?.id).toBe(ledger.getRowAt(txIndices[1]!)?.transaction?.id);
    }

    // Type an unsaved memo draft into the open form
    const memoInput = target.querySelector<HTMLInputElement>('#tx-memo')!;
    expect(memoInput).toBeTruthy();
    memoInput.value = 'Unsaved precious draft';
    memoInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Press Cmd+K -> opens Command Palette WITHOUT unmounting form (P1.7)
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.commandPaletteOpen).toBe(true);
    expect(ledger.activeModal.kind).toBe('transaction');
    expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
      'Unsaved precious draft',
    );

    // Press Escape while focused on a Command Palette RESULT BUTTON (not input) -> closes palette & preserves draft (P2)
    const resultBtn = target.querySelector<HTMLButtonElement>(
      'div[aria-label="Command Palette"] button',
    )!;
    expect(resultBtn).toBeTruthy();
    resultBtn.focus();
    resultBtn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.commandPaletteOpen).toBe(false);
    expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
      'Unsaved precious draft',
    );
  });

  test('P1.1 (Round 2): choosing "New Transaction" from Cmd+K while editing creates a NEW tx instead of overwriting', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await tick();
    flushSync();

    const firstTx = await firstRegisterTransaction();
    const beforeCount = ledger.summary!.txCount;

    // 1. Open Edit modal on an existing transaction
    ledger.openEditTransaction(firstTx);
    await tick();
    flushSync();
    expect(target.textContent).toContain(`id ${firstTx.id}`);

    // 2. Open Cmd+K and click "New Transaction"
    ledger.openCommandPalette();
    await tick();
    flushSync();
    const newTxBtn = [
      ...target.querySelectorAll<HTMLButtonElement>('div[aria-label="Command Palette"] button'),
    ].find((b) => b.textContent?.includes('New Transaction'))!;
    expect(newTxBtn).toBeTruthy();
    newTxBtn.click();
    await tick();
    flushSync();

    // Form MUST be freshly reset to Create mode (NO editing id, empty memo)!
    expect(target.querySelector<HTMLInputElement>('#tx-memo')?.placeholder).toBe(
      'New Transaction — add memo...',
    );
    expect(target.textContent).not.toContain(`id ${firstTx.id}`);
    expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe('');

    // Fill and submit a brand-new balanced transaction (currencies start empty and autofill from account history)
    const accInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]'),
    ];
    const ccyInputs = [
      ...target.querySelectorAll<HTMLInputElement>(
        'input[aria-label^="Posting "][aria-label$=" currency"]',
      ),
    ];
    const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
    const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;
    const memoEl = target.querySelector<HTMLInputElement>('#tx-memo')!;

    expect(ccyInputs[0]!.value).toBe('');
    expect(ccyInputs[1]!.value).toBe('');

    memoEl.value = 'Brand new tx via Cmd+K';
    memoEl.dispatchEvent(new Event('input', { bubbles: true }));
    accInputs[0]!.value = 'Assets:Bank:CMB';
    accInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    amt1.value = '-15.00';
    amt1.dispatchEvent(new Event('input', { bubbles: true }));
    accInputs[1]!.value = 'Expenses:Food:Groceries';
    accInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    amt2.value = '15.00';
    amt2.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(ccyInputs[0]!.value).toBe('CNY');
    expect(ccyInputs[1]!.value).toBe('CNY');

    const saveBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Save Transaction'),
    )!;
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    flushSync();

    // Must have CREATED a new transaction (txCount + 1), NOT overwritten firstTx!
    expect(ledger.summary!.txCount).toBe(beforeCount + 1);
  });

  test('P2.2, Round-3 P2.3 & P2.5: external resetFilter cancels pending debounce even when committed search was null, and TagTokenInput respects caret position', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const target = mountTarget();
    const inst = mount(FilterBar, { target });
    mountedApps.push(inst);
    flushSync();

    // Committed filter.search is ALREADY null! Type into search input, then trigger external resetFilter()
    expect(ledger.filter.search).toBeNull();
    const searchInput = target.querySelector<HTMLInputElement>(
      'input[placeholder*="Search memo"]',
    )!;
    searchInput.value = 'Costco';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // External reset BEFORE 140ms debounce fires (committed search was already null!)
    await ledger.resetFilter();
    flushSync();

    await new Promise((r) => setTimeout(r, 180));
    expect(ledger.filter.search).toBeNull();
    expect(searchInput.value).toBe('');

    // Caret-aware TagTokenInput test
    const tagTarget = mountTarget();
    const tagInst = mount(TagTokenInput, {
      target: tagTarget,
      props: {
        value: 'mat, daily',
        items: [
          { value: 'materials', label: '#materials', usageCount: 5 },
          { value: 'daily', label: '#daily', usageCount: 10 },
        ],
      },
    });
    mountedApps.push(tagInst);
    flushSync();

    const tagInput = tagTarget.querySelector<HTMLInputElement>('input')!;
    tagInput.setSelectionRange(3, 3); // Caret right after "mat" (before ", daily")
    tagInput.dispatchEvent(new Event('focus', { bubbles: true }));
    tagInput.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();

    // Suggestion dropdown should offer #materials for the caret token "mat" (portaled via @floating-ui/dom)
    const option = getComboboxOptions(tagInput)[0]!;
    expect(option?.textContent).toContain('#materials');
    option.click();
    flushSync();
    expect(tagInput.value).toBe('materials, daily');
    expect(getComboboxOptions(tagInput).length).toBe(0);
  });

  test('P2.5: clearing FilterBar search cancels pending debounce timer cleanly', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const target = mountTarget();
    const inst = mount(FilterBar, { target });
    mountedApps.push(inst);
    flushSync();

    const searchInput = target.querySelector<HTMLInputElement>(
      'input[placeholder*="Search memo"]',
    )!;
    searchInput.value = 'Costco';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Immediately click clear BEFORE 140ms debounce fires
    const clearBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
    expect(clearBtn).toBeTruthy();
    clearBtn.click();
    flushSync();

    // Wait past debounce window (180ms) and assert stale "Costco" never re-applied!
    await new Promise((r) => setTimeout(r, 180));
    expect(ledger.filter.search).toBeNull();
  });

  test('FilterBar commits only picked fuzzy matches and keeps Escape local even with no results', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.init();
    await ledger.resetFilter();
    await ledger.setFilter({ status: 'cleared' });
    flushSync();

    const account = filterInput(target, 'Account');
    searchFilter(account, 'bKcMb');
    expect(getComboboxOptions(account)[0]?.value).toBe('Assets:Bank:CMB');
    expect(ledger.filter.accountPrefix).toBeNull();
    pressFilterKey(account, 'Enter', true);
    expect(ledger.filter.accountPrefix).toBeNull();
    pressFilterKey(account, 'Enter');
    expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');

    searchFilter(account, 'missing account');
    expect(getComboboxOptions(account)).toHaveLength(0);
    pressFilterKey(account, 'Enter');
    pressFilterKey(account, 'Escape');
    expect(account.getAttribute('aria-expanded')).toBe('false');
    expect(account.value).toBe('Assets:Bank:CMB');
    expect(ledger.filter.status).toBe('cleared');

    searchFilter(account, 'Dining');
    account.blur();
    flushSync();
    expect(account.value).toBe('Assets:Bank:CMB');
    expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');

    const kind = filterInput(target, 'Kind');
    kind.focus();
    pressFilterKey(kind, 'ArrowUp');
    expect(kind.getAttribute('aria-activedescendant')).toBe(getComboboxOptions(kind).at(-1)!.id);
    pressFilterKey(kind, 'Enter');
    expect(ledger.filter.kind).toBe('exchange');

    const project = filterInput(target, 'Project');
    searchFilter(project, 'draft');
    await ledger.resetFilter();
    flushSync();
    expect(project.value).toBe('');
    expect(project.getAttribute('aria-expanded')).toBe('false');
  });

  test('FilterBar preserves a draft across a global search refresh and ignores right-click', async () => {
    await ledger.init();
    await ledger.resetFilter();
    const target = mountTarget();
    mountedApps.push(mount(FilterBar, { target }));
    flushSync();

    const payee = filterInput(target, 'Payee');
    searchFilter(payee, 'sh');
    await ledger.setFilter({ search: 'd' });
    flushSync();
    expect(payee.value).toBe('sh');
    expect(payee.getAttribute('aria-expanded')).toBe('true');
    const option = getComboboxOptions(payee).find((item) => item.value === 'Sushi Dai')!;
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
    flushSync();
    expect(ledger.filter.payee).toBeNull();
    option.click();
    flushSync();
    expect(ledger.filter.payee).toBe('Sushi Dai');
    await ledger.resetFilter();
  });

  test('FilterBar uses raw project, payee and tag values behind labels and resets scope when clearing a tag', async () => {
    await ledger.init();
    await ledger.resetFilter();
    const target = mountTarget();
    mountedApps.push(mount(FilterBar, { target }));
    flushSync();

    const project = filterInput(target, 'Project');
    searchFilter(project, 'tkatrp');
    pressFilterKey(project, 'Enter');
    expect(ledger.filter.project).toBe('Tokyo Autumn Trip');

    const payee = filterInput(target, 'Payee');
    searchFilter(payee, '@shdi');
    expect(getComboboxOptions(payee)[0]?.textContent?.trim()).toBe('@Sushi Dai');
    pressFilterKey(payee, 'Enter');
    expect(ledger.filter.payee).toBe('Sushi Dai');

    const tag = filterInput(target, 'Tag');
    searchFilter(tag, '#dai');
    pressFilterKey(tag, 'Enter');
    expect(ledger.filter.tag).toBe('daily');
    expect(tag.value).toBe('#daily');
    const scope = filterInput(target, 'Tag filter scope');
    searchFilter(scope, 'pstng');
    pressFilterKey(scope, 'Enter');
    expect(ledger.filter.tagScope).toBe('posting');

    pickFilter(tag, '');
    expect(ledger.filter.tag).toBeNull();
    expect(ledger.filter.tagScope).toBe('effective');
    expect(filterInput(target, 'Tag filter scope')).toBeNull();
    await ledger.resetFilter();
  });

  test('register filter choices follow the cutoff and the other active filters across FilterBar and AccountsPage', async () => {
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await ledger.resetFilter();
    const target = mountTarget();
    mountedApps.push(mount(FilterBar, { target }), mount(AccountsPage, { target }));
    const options = (field: string) => {
      const input = filterInput(target, field);
      input.focus();
      flushSync();
      const values = getComboboxOptions(input)
        .map((option) => option.value)
        .filter(Boolean)
        .sort();
      input.blur();
      flushSync();
      return values;
    };
    const cutoff = '2026-10-15';
    try {
      await ledger.setFilter({ dateFrom: '2026-11-01', dateTo: '2026-11-30' });
      await ledger.setAsOfDate(cutoff);
      flushSync();
      for (const label of ['Date from', 'Date to']) {
        const input = target.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        expect(input.value).toBe(cutoff);
        expect(input.max).toBe(cutoff);
        input.value = '2026-11-01';
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new FocusEvent('blur'));
        expect(input.value).toBe(cutoff);
      }
      await ledger.resetFilter();
      flushSync();
      expect(options('Project')).toEqual(['Tokyo Autumn Trip']);
      expect(options('Payee')).toEqual(['Hotel Gracery', 'JR East', 'Sushi Dai']);
      expect(ledger.getRowAt(0)?.transaction?.date).toBe(cutoff);

      await ledger.setFilter({ project: 'Tokyo Autumn Trip', payee: 'Sushi Dai' });
      flushSync();
      expect(options('Tag')).toEqual(['daily']);
      expect(options('Payee')).toContain('JR East');
      await ledger.setFilter({ tag: 'daily', tagScope: 'posting' });
      flushSync();
      expect(options('Payee')).toEqual(['Sushi Dai']);
      // Global slice filter without an account selected still renders the pruned Accounts tree
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeTruthy();
      expect(target.querySelector('[title="Expenses:Travel:Lodging"]')).toBeNull();
      await ledger.setFilter({ accountPrefix: 'Expenses:Transport' });
      flushSync();
      expect(options('Tag')).toEqual([]);
      expect(options('Payee')).toEqual([]);
      expect(filterInput(target, 'Payee').value).toBe('Sushi Dai (no matches)');
      expect(filterInput(target, 'Tag').value).toBe('daily (no matches)');
      expect(options('Project')).toEqual(['Tokyo Autumn Trip']);
      // Selecting an account in FilterBar switches AccountsPage directly to SingleAccountView
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      expect(target.querySelector('[data-testid="single-account-view"]')).toBeTruthy();
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Expenses:Transport');

      await ledger.resetFilter();
      await ledger.setAsOfDate(todayIso());
      flushSync();
      expect(options('Project')).toContain('Home Renovation 2026');
      expect(options('Payee')).toContain('IKEA');
      expect(target.querySelector('[title="Expenses:Travel:Lodging"]')).toBeTruthy();
    } finally {
      await ledger.resetFilter();
      await ledger.setAsOfDate(todayIso());
    }
  });

  test('Issue #2: FilterBar native date inputs default Date from to empty and Date to to todayIso(), update immediately on input, guard partial years & badInput, and suppress duplicate change updates', async () => {
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await ledger.resetFilter();

    const unfilteredCount = ledger.registerTotalCount;
    expect(unfilteredCount).toBeGreaterThan(2);

    const target = mountTarget();
    const inst = mount(FilterBar, { target });
    mountedApps.push(inst);
    flushSync();

    const fromInput = target.querySelector<HTMLInputElement>('input[aria-label="Date from"]')!;
    const toInput = target.querySelector<HTMLInputElement>('input[aria-label="Date to"]')!;
    expect(fromInput).toBeTruthy();
    expect(toInput).toBeTruthy();

    // 1. Native <input type="date">: Date from starts empty (masked); Date to defaults to todayIso()
    expect(fromInput.type).toBe('date');
    expect(toInput.type).toBe('date');
    expect(fromInput.value).toBe('');
    expect(toInput.value).toBe(todayIso());
    expect(fromInput.dataset.empty).toBe('true');
    expect(toInput.dataset.empty).toBe('false');
    expect(fromInput.classList.contains('opacity-0')).toBe(true);
    expect(fromInput.parentElement?.querySelector('span')?.textContent?.trim()).toBe('YYYY-MM-DD');
    expect(ledger.filter.dateFrom).toBeNull();
    expect(ledger.filter.dateTo).toBe(todayIso());
    expect(ledger.hasFilterBarFilter).toBe(false);

    fromInput.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    await tick();
    expect(fromInput.dataset.empty).toBe('false');
    expect(fromInput.classList.contains('opacity-0')).toBe(false);
    expect(fromInput.parentElement?.querySelector('span')).toBeNull();
    expect(fromInput.value).toBe(todayIso());
    expect(ledger.filter.dateFrom).toBe(todayIso());

    // Clicking the inline clear button restores empty masked state cleanly
    const clearFromBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear Date from"]',
    )!;
    expect(clearFromBtn).toBeTruthy();
    clearFromBtn.click();
    flushSync();
    await tick();
    expect(fromInput.value).toBe('');
    expect(ledger.filter.dateFrom).toBeNull();
    expect(fromInput.dataset.empty).toBe('true');
    expect(fromInput.classList.contains('opacity-0')).toBe(true);
    expect(fromInput.parentElement?.querySelector('span')?.textContent?.trim()).toBe('YYYY-MM-DD');

    // 2. Focusing empty input seeds todayIso(), then editing a single component or full date via `input` updates immediately
    fromInput.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    expect(fromInput.value).toBe(todayIso());
    fromInput.value = '2026-11-15';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(ledger.filter.dateFrom).toBe('2026-11-15');
    expect(fromInput.dataset.empty).toBe('false');

    toInput.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    toInput.value = '2026-11-20';
    toInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(ledger.filter.dateTo).toBe('2026-11-20');
    expect(ledger.registerTotalCount).toBeGreaterThan(0);
    expect(ledger.registerTotalCount).toBeLessThan(unfilteredCount);
    const narrowedCount = ledger.registerTotalCount;

    // 3. Firing `change` after `input` already committed the same date does NOT trigger redundant update or reset selectedRowIndex
    ledger.selectedRowIndex = 1;
    fromInput.dispatchEvent(new Event('change', { bubbles: true }));
    toInput.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await tick();
    expect(ledger.selectedRowIndex).toBe(1);

    // 4. Partial 1-3 digit year mid-typing neither updates filter nor overwrites input.value, and blur reverts to last valid date
    fromInput.value = '0002-11-15';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(fromInput.value).toBe('0002-11-15');
    expect(ledger.filter.dateFrom).toBe('2026-11-15');
    expect(ledger.registerTotalCount).toBe(narrowedCount);

    fromInput.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(fromInput.value).toBe('2026-11-15');
    expect(ledger.filter.dateFrom).toBe('2026-11-15');

    // 5. Transient empty `value = ''` while `validity.badInput === true` does NOT clear filter; blur restores last valid date
    let mockBadInput = true;
    Object.defineProperty(fromInput, 'validity', {
      configurable: true,
      get: () => ({ badInput: mockBadInput }) as ValidityState,
    });

    fromInput.dispatchEvent(new FocusEvent('focus'));
    fromInput.value = '';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(ledger.filter.dateFrom).toBe('2026-11-15');

    fromInput.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(fromInput.value).toBe('2026-11-15');
    expect(ledger.filter.dateFrom).toBe('2026-11-15');

    // Clearing with `badInput === false` clears the filter immediately
    mockBadInput = false;
    fromInput.dispatchEvent(new FocusEvent('focus'));
    fromInput.value = '';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(ledger.filter.dateFrom).toBeNull();
    expect(fromInput.value).toBe('');
    fromInput.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(fromInput.dataset.empty).toBe('true');

    // Clicking the inline clear button clears `Date to` immediately
    const clearToBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear Date to"]',
    )!;
    expect(clearToBtn).toBeTruthy();
    clearToBtn.click();
    flushSync();
    await tick();
    expect(ledger.filter.dateTo).toBeNull();
    expect(toInput.value).toBe('');
    expect(toInput.dataset.empty).toBe('true');
    expect(ledger.registerTotalCount).toBe(unfilteredCount);

    // External `ledger.resetFilter()` wipes partial typing and restores Date from = null, Date to = todayIso()
    fromInput.dispatchEvent(new FocusEvent('focus'));
    fromInput.value = '0020-10-01';
    fromInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(fromInput.value).toBe('0020-10-01');
    await ledger.resetFilter();
    flushSync();
    expect(fromInput.value).toBe('');
    expect(ledger.filter.dateFrom).toBeNull();
    expect(toInput.value).toBe(todayIso());
    expect(ledger.filter.dateTo).toBe(todayIso());
    expect(ledger.hasFilterBarFilter).toBe(false);
  });

  test('Cmd+B uses a non-clearable calendar and keeps balance assertion date shortcuts', async () => {
    await ledger.init();
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await tick();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }),
    );
    await tick();

    const date = target.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="date"][aria-label="Statement Date (End-of-Day)"]',
    )!;
    expect(date.value).toBe(todayIso());
    date.focus();
    date.value = '2024-02-29';
    date.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    date.value = '';
    date.dispatchEvent(new Event('input', { bubbles: true }));
    date.blur();
    flushSync();
    expect(date.value).toBe('2024-02-29');

    date.focus();
    date.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true }));
    flushSync();
    expect(date.value).toBe('2024-03-01');
    date.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
    flushSync();
    expect(date.value).toBe(todayIso());
  });

  test('Issue #2: DateInput with clearable={false} ignores partial years and restores on empty blur', async () => {
    let committed = todayIso();
    const target = mountTarget();
    const inst = mount(DateInput, {
      target,
      props: {
        ariaLabel: 'Non-clearable date',
        value: committed,
        clearable: false,
        onChange: (val: string | null) => {
          if (val) committed = val;
        },
      },
    });
    mountedApps.push(inst);
    flushSync();

    const dateInput = target.querySelector<HTMLInputElement>(
      'input[aria-label="Non-clearable date"]',
    )!;
    expect(dateInput).toBeTruthy();
    expect(dateInput.type).toBe('date');
    expect(dateInput.value).toBe(todayIso());
    expect(dateInput.dataset.empty).toBe('false');
    expect(target.querySelector('button[aria-label="Clear Non-clearable date"]')).toBeNull();

    dateInput.value = '2026-10-20';
    dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(committed).toBe('2026-10-20');

    dateInput.value = '0002-10-20';
    dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(dateInput.value).toBe('0002-10-20');
    expect(committed).toBe('2026-10-20');

    dateInput.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(dateInput.value).toBe(todayIso());
  });

  test('Issue #2 (Review regression): clearing WebKit badInput cycles through a valid value before empty, and a declining caller still receives re-entered dates', async () => {
    const received: (string | null)[] = [];
    const target = mountTarget();
    const inst = mount(DateInput, {
      target,
      props: {
        ariaLabel: 'Declining date',
        value: '2026-11-01',
        clearable: true,
        onChange: (next: string | null) => {
          received.push(next);
          // Intentionally decline the edit (prop `value` stays '2026-11-01')
        },
      },
    });
    mountedApps.push(inst);
    flushSync();

    const input = target.querySelector<HTMLInputElement>('input[aria-label="Declining date"]')!;
    expect(input.value).toBe('2026-11-01');

    // First entry of 2026-11-20 fires callback once; blur restores DOM & dedup state to '2026-11-01'
    input.dispatchEvent(new FocusEvent('focus'));
    input.value = '2026-11-20';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(received).toEqual(['2026-11-20']);

    input.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(input.value).toBe('2026-11-01');

    // Re-entering 2026-11-20 after blur MUST fire callback again
    input.dispatchEvent(new FocusEvent('focus'));
    input.value = '2026-11-20';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(received).toEqual(['2026-11-20', '2026-11-20']);

    // Verify WebKit badInput reset path writes a dummy non-empty value before '' so partial segments clear
    const emptyTarget = mountTarget();
    const emptyInst = mount(DateInput, {
      target: emptyTarget,
      props: {
        ariaLabel: 'Empty date',
        value: null,
        clearable: true,
        onChange: () => {},
      },
    });
    mountedApps.push(emptyInst);
    flushSync();

    const emptyInput = emptyTarget.querySelector<HTMLInputElement>(
      'input[aria-label="Empty date"]',
    )!;
    const assignedValues: string[] = [];
    const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    Object.defineProperty(emptyInput, 'value', {
      configurable: true,
      get: () => valueDesc.get!.call(emptyInput),
      set: (v: string) => {
        assignedValues.push(v);
        valueDesc.set!.call(emptyInput, v);
      },
    });
    Object.defineProperty(emptyInput, 'validity', {
      configurable: true,
      get: () => ({ badInput: true }) as ValidityState,
    });

    emptyInput.dispatchEvent(new FocusEvent('focus'));
    emptyInput.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(assignedValues).toEqual(['2000-01-01', '']);
    expect(emptyInput.value).toBe('');
  });

  test('Issue #5: main page single ESC clears global FilterBar while preserving Accounts local search, and double ESC clears Accounts local search', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await ledger.resetFilter();
    await ledger.navigate('accounts');
    await tick();
    flushSync();

    const realDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;

    try {
      await ledger.setFilter({
        dateFrom: '2026-11-01',
        status: 'cleared',
      });
      flushSync();

      const treeSearchInput = target.querySelector<HTMLInputElement>(
        'input[placeholder="Filter accounts..."]',
      )!;
      const filterSearchInput = target.querySelector<HTMLInputElement>(
        'input[placeholder*="Search memo"]',
      )!;
      expect(treeSearchInput).toBeTruthy();
      expect(filterSearchInput).toBeTruthy();

      treeSearchInput.value = 'Bank';
      treeSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(treeSearchInput.value).toBe('Bank');

      // Type un-debounced draft into FilterBar search and keep it focused
      filterSearchInput.focus();
      filterSearchInput.value = 'Costco';
      filterSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(document.activeElement).toBe(filterSearchInput);

      // 1. Single ESC while focused in FilterBar search clears FilterBar filters & pending debounce,
      //    blurs input, and preserves local Accounts search
      filterSearchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();

      expect(ledger.filter.search).toBeNull();
      expect(ledger.filter.dateFrom).toBeNull();
      expect(ledger.filter.status).toBeNull();
      expect(filterSearchInput.value).toBe('');
      expect(document.activeElement).not.toBe(filterSearchInput);
      expect(treeSearchInput.value).toBe('Bank');

      // Repeated keydown from holding ESC must NOT trigger double-ESC
      fakeNow += 50;
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await tick();
      flushSync();
      expect(treeSearchInput.value).toBe('Bank');

      // Another ESC AFTER the double-ESC window still acts as a single ESC
      fakeNow += DOUBLE_ESC_WINDOW_MS + 50;
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();
      expect(treeSearchInput.value).toBe('Bank');

      // 2. Second ESC within DOUBLE_ESC_WINDOW_MS clears local Accounts search!
      fakeNow += 150;
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();
      expect(treeSearchInput.value).toBe('');

      // 3. Re-apply filters, open TransactionFormModal, single ESC quits active edit field while keeping modal & filters intact,
      //    and double ESC closes modal ONLY without clearing filters or priming main-page double-ESC
      await ledger.setFilter({
        status: 'pending',
      });
      treeSearchInput.value = 'CMB';
      treeSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      ledger.openNewTransaction();
      await tick();
      flushSync();
      const txDialog = target.querySelector<HTMLDivElement>('div[aria-label="Transaction Form"]')!;
      expect(txDialog).toBeTruthy();

      fakeNow += 100;
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();
      expect(ledger.activeModal.kind).toBe('transaction');
      expect(document.activeElement === txDialog).toBe(true);
      expect(ledger.filter.status).toBe('pending');

      // Second ESC within DOUBLE_ESC_WINDOW_MS closes TransactionFormModal
      fakeNow += 100;
      txDialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();
      expect(ledger.activeModal.kind).toBe('none');
      expect(ledger.filter.status).toBe('pending');
      expect(treeSearchInput.value).toBe('CMB');

      // Immediate single ESC after modal close must clear FilterBar ONLY (NOT Accounts search)
      fakeNow += 100;
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await tick();
      flushSync();
      expect(ledger.filter.status).toBeNull();
      expect(treeSearchInput.value).toBe('CMB');

      // Ensure pending FilterBar debounce from earlier never resurfaced
      await new Promise((r) => setTimeout(r, 160));
      expect(ledger.filter.search).toBeNull();
    } finally {
      Date.now = realDateNow;
      await ledger.resetFilter();
      await ledger.resetAccountTreeFilter();
    }
  });

  test('Issue #5: SplitDateInput supports split Y/M/D, numeric-only guard, weekday display, date shortcuts, no -1/+1 buttons, and hints moved below', async () => {
    await ledger.init();
    const existingTx = await firstRegisterTransaction();
    const seededTx = { ...existingTx, date: '2026-01-31' };

    const target = mountTarget();
    const inst = mount(TransactionFormModal, {
      target,
      props: { mode: 'edit', initial: seededTx },
    });
    mountedApps.push(inst);
    flushSync();

    // No -1 / +1 buttons anywhere in the form
    const allButtons = [...target.querySelectorAll<HTMLButtonElement>('button')];
    expect(allButtons.some((b) => b.textContent?.trim() === '-1')).toBe(false);
    expect(allButtons.some((b) => b.textContent?.trim() === '+1')).toBe(false);

    // No inline .kbd shortcut hints inside TransactionFormModal (moved to ShortcutsHelpModal)
    expect(target.querySelector('[data-testid="tx-form-hints"]')).toBeNull();
    expect(target.querySelectorAll('.kbd').length).toBe(0);

    // Split year / month / day inputs + weekday badge
    const yearInput = target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')!;
    const monthInput = target.querySelector<HTMLInputElement>('input[aria-label="Date month"]')!;
    const dayInput = target.querySelector<HTMLInputElement>('input[aria-label="Date day"]')!;
    const weekdayEl = target.querySelector<HTMLElement>('[data-testid="date-weekday"]')!;
    expect(yearInput.value).toBe('2026');
    expect(monthInput.value).toBe('01');
    expect(dayInput.value).toBe('31');
    expect(weekdayEl.textContent?.trim()).toBe('Sat');

    // Non-number keys are prevented on keydown and stripped on input
    yearInput.focus();
    const letterEvent = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    yearInput.dispatchEvent(letterEvent);
    expect(letterEvent.defaultPrevented).toBe(true);

    const symbolEvent = new KeyboardEvent('keydown', {
      key: '!',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    dayInput.dispatchEvent(symbolEvent);
    expect(symbolEvent.defaultPrevented).toBe(true);

    dayInput.value = '1x2';
    dayInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(dayInput.value).toBe('12');

    // Restore to 2026-01-31 for shortcut verification across all 3 segments
    dayInput.value = '31';
    dayInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(weekdayEl.textContent?.trim()).toBe('Sat');

    // '.' from year input -> next month same day clamped (2026-01-31 -> 2026-02-28)
    yearInput.focus();
    yearInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: '.', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-02-28');
    expect(weekdayEl.textContent?.trim()).toBe('Sat');

    // ',' from month input -> previous month same day (2026-02-28 -> 2026-01-28)
    monthInput.focus();
    monthInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-01-28');
    expect(weekdayEl.textContent?.trim()).toBe('Wed');

    // ']' and '[' from day input -> next/previous day
    dayInput.focus();
    dayInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-01-29');
    expect(weekdayEl.textContent?.trim()).toBe('Thu');

    dayInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-01-28');

    // 'w' and 'b' from month input -> next week (+7d) and previous week (-7d)
    monthInput.focus();
    monthInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-02-04');
    expect(weekdayEl.textContent?.trim()).toBe('Wed');

    monthInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-01-28');

    // Clamping backward month: 2026-03-31 + ',' -> 2026-02-28
    monthInput.value = '03';
    monthInput.dispatchEvent(new Event('input', { bubbles: true }));
    dayInput.value = '31';
    dayInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-03-31');
    dayInput.focus();
    dayInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(`${yearInput.value}-${monthInput.value}-${dayInput.value}`).toBe('2026-02-28');
  });

  test('Issue #5: TransactionFormModal supports full Up/Down across all rows (same column in postings), Left/Right in first row and postings, and combobox popup guards', async () => {
    await ledger.init();

    const target = mountTarget();
    const inst = mount(TransactionFormModal, {
      target,
      props: { mode: 'create', initial: null },
    });
    mountedApps.push(inst);
    flushSync();

    const press = (el: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
      );
      flushSync();
    };
    const isFocused = (el: HTMLElement) => document.activeElement === el;

    const yearInput = target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')!;
    const dayInput = target.querySelector<HTMLInputElement>('input[aria-label="Date day"]')!;
    const memoInput = target.querySelector<HTMLInputElement>('#tx-memo')!;
    const projectInput = target.querySelector<HTMLInputElement>(
      'input[placeholder="Optional project name..."]',
    )!;
    const txTagInput = target.querySelector<HTMLInputElement>(
      'input[placeholder="+ add tx tag..."]',
    )!;
    const accountInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]'),
    ];
    const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
    const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;
    const ccyInputs = [
      ...target.querySelectorAll<HTMLInputElement>(
        'input[aria-label^="Posting "][aria-label$=" currency"]',
      ),
    ];
    const payeeInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]'),
    ];
    const tagInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder="#tags (comma sep)"]'),
    ];
    const postingMemoInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder="Posting memo..."]'),
    ];

    // 1. ArrowLeft / ArrowRight stay inside the active input (Tab / Shift+Tab handles cross-field movement)
    yearInput.focus();
    press(yearInput, 'ArrowRight');
    expect(isFocused(yearInput)).toBe(true);
    dayInput.focus();
    press(dayInput, 'ArrowRight');
    expect(isFocused(dayInput)).toBe(true);
    press(dayInput, 'ArrowLeft');
    expect(isFocused(dayInput)).toBe(true);
    projectInput.focus();
    press(projectInput, 'ArrowLeft');
    expect(isFocused(projectInput)).toBe(true);
    press(projectInput, 'ArrowRight');
    expect(isFocused(projectInput)).toBe(true);
    txTagInput.focus();
    press(txTagInput, 'ArrowLeft');
    expect(isFocused(txTagInput)).toBe(true);

    // 2. Vertical navigation across ALL rows: Memo (header) <-> Metadata (Date / Project / Tx Tags) <-> Postings
    memoInput.focus();
    press(memoInput, 'ArrowDown');
    expect(isFocused(yearInput)).toBe(true);
    press(yearInput, 'ArrowUp');
    expect(isFocused(memoInput)).toBe(true);
    press(memoInput, 'ArrowDown');
    expect(isFocused(yearInput)).toBe(true);
    press(yearInput, 'ArrowDown');
    expect(isFocused(accountInputs[0]!)).toBe(true);
    press(accountInputs[0]!, 'ArrowDown');
    expect(isFocused(accountInputs[1]!)).toBe(true);
    press(accountInputs[1]!, 'ArrowUp');
    expect(isFocused(accountInputs[0]!)).toBe(true);
    press(accountInputs[0]!, 'ArrowUp');
    expect(isFocused(yearInput)).toBe(true);

    // Project & Tx Tags ArrowUp go to header Memo, ArrowDown go to Posting 1 account
    projectInput.focus();
    press(projectInput, 'ArrowUp');
    expect(isFocused(memoInput)).toBe(true);
    projectInput.focus();
    press(projectInput, 'ArrowDown');
    expect(isFocused(accountInputs[0]!)).toBe(true);
    txTagInput.focus();
    press(txTagInput, 'ArrowUp');
    expect(isFocused(memoInput)).toBe(true);
    txTagInput.focus();
    press(txTagInput, 'ArrowDown');
    expect(isFocused(accountInputs[0]!)).toBe(true);

    // 3. Posting ArrowLeft / ArrowRight do NOT jump columns (preserve caret inside active input)
    accountInputs[0]!.focus();
    press(accountInputs[0]!, 'ArrowRight');
    expect(isFocused(accountInputs[0]!)).toBe(true);
    amt1.focus();
    press(amt1, 'ArrowLeft');
    expect(isFocused(amt1)).toBe(true);
    press(amt1, 'ArrowRight');
    expect(isFocused(amt1)).toBe(true);
    postingMemoInputs[0]!.focus();
    press(postingMemoInputs[0]!, 'ArrowLeft');
    expect(isFocused(postingMemoInputs[0]!)).toBe(true);

    // 4. Posting vertical Up/Down keeps the SAME column (even when another column is empty!)
    accountInputs[0]!.value = 'Assets:Bank:CMB';
    accountInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    amt1.focus();
    amt1.value = '-50.00';
    amt1.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // From Posting 1 amount -> ArrowDown goes to Posting 2 amount (NOT Posting 2 account!)
    press(amt1, 'ArrowDown');
    expect(isFocused(amt2)).toBe(true);
    // ArrowUp goes back to Posting 1 amount (NOT Posting 1 payee!)
    press(amt2, 'ArrowUp');
    expect(isFocused(amt1)).toBe(true);
    // ArrowUp from Posting 1 amount goes up to Tx Tags, and from Payee goes up to Project
    press(amt1, 'ArrowUp');
    expect(isFocused(txTagInput)).toBe(true);
    payeeInputs[0]!.focus();
    press(payeeInputs[0]!, 'ArrowUp');
    expect(isFocused(projectInput)).toBe(true);

    // Verify same-field vertical movement for CCY, Payee, Tags, and Posting Memo
    ccyInputs[0]!.focus();
    press(ccyInputs[0]!, 'ArrowDown');
    expect(isFocused(ccyInputs[1]!)).toBe(true);
    payeeInputs[0]!.focus();
    press(payeeInputs[0]!, 'ArrowDown');
    expect(isFocused(payeeInputs[1]!)).toBe(true);
    tagInputs[0]!.focus();
    press(tagInputs[0]!, 'ArrowDown');
    expect(isFocused(tagInputs[1]!)).toBe(true);
    postingMemoInputs[0]!.focus();
    press(postingMemoInputs[0]!, 'ArrowDown');
    expect(isFocused(postingMemoInputs[1]!)).toBe(true);

    // Shift+ArrowDown does not jump rows
    amt1.focus();
    press(amt1, 'ArrowDown', { shiftKey: true });
    expect(isFocused(amt1)).toBe(true);

    // 5. Combobox autosuggestion popup opens on typing/clicking and ArrowDown/ArrowUp navigate suggestions until closed
    const getOptions = getComboboxOptions;
    accountInputs[1]!.focus();
    accountInputs[1]!.value = 'Expenses';
    accountInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(getOptions(accountInputs[1]!).length).toBeGreaterThan(1);
    expect(getOptions(accountInputs[1]!)[0]!.getAttribute('aria-selected')).toBe('true');

    press(accountInputs[1]!, 'ArrowDown');
    expect(isFocused(accountInputs[1]!)).toBe(true);
    expect(getOptions(accountInputs[1]!)[1]!.getAttribute('aria-selected')).toBe('true');

    press(accountInputs[1]!, 'Enter');
    expect(getOptions(accountInputs[1]!).length).toBe(0);
    // After selecting & closing dropdown, ArrowUp moves back up to Posting 1 account
    press(accountInputs[1]!, 'ArrowUp');
    expect(isFocused(accountInputs[0]!)).toBe(true);

    // TagTokenInput dropdown guard when opened via typing
    tagInputs[0]!.focus();
    tagInputs[0]!.value = 'd';
    tagInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(getOptions(tagInputs[0]!).length).toBeGreaterThan(0);
    press(tagInputs[0]!, 'ArrowDown');
    expect(isFocused(tagInputs[0]!)).toBe(true);
  });

  test('Issue #5: TransactionFormModal ESC quits edit field, Double ESC closes modal, and normal-mode T/P/A shortcuts replace Option+Enter', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await tick();
    flushSync();

    const realDateNow = Date.now;
    let fakeNow = 2_000_000;
    Date.now = () => fakeNow;

    try {
      ledger.openNewTransaction();
      await tick();
      flushSync();

      const txDialog = target.querySelector<HTMLDivElement>('div[aria-label="Transaction Form"]')!;
      const yearInput = target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')!;
      const memoInput = target.querySelector<HTMLInputElement>('#tx-memo')!;
      const getAccountInputs = () => [
        ...target.querySelectorAll<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]'),
      ];
      const getAmountInput = (rowNum: number) =>
        target.querySelector<HTMLInputElement>(`input[aria-label="Posting ${rowNum} amount"]`)!;

      const press = (el: EventTarget, key: string, init: KeyboardEventInit = {}) => {
        el.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
        );
        flushSync();
      };

      // Open autosuggestion on Posting 1 account by typing; single ESC closes dropdown AND quits edit field
      const acc1 = getAccountInputs()[0]!;
      acc1.focus();
      acc1.value = 'Assets';
      acc1.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(getComboboxOptions(acc1).length).toBeGreaterThan(0);

      fakeNow += 100;
      press(acc1, 'Escape');
      expect(ledger.activeModal.kind).toBe('transaction');
      expect(document.activeElement === txDialog).toBe(true);
      expect(getComboboxOptions(acc1).length).toBe(0);

      // Held ESC (repeat: true) must NOT trigger double-ESC close
      fakeNow += 50;
      press(txDialog, 'Escape', { repeat: true });
      expect(ledger.activeModal.kind).toBe('transaction');

      // Normal-mode 'T' focuses Date field (and resets double-ESC timer so immediate ESC doesn't close modal!)
      fakeNow += 50;
      press(txDialog, 't');
      expect(document.activeElement === yearInput).toBe(true);

      // Immediate ESC after T quits Date field without closing modal
      fakeNow += 50;
      press(yearInput, 'Escape');
      expect(ledger.activeModal.kind).toBe('transaction');
      expect(document.activeElement === txDialog).toBe(true);

      // Normal-mode 'P' goes to first empty field in postings (acc1 is filled, so Posting 1 amount!)
      fakeNow += DOUBLE_ESC_WINDOW_MS + 100;
      press(txDialog, 'p');
      expect(document.activeElement === getAmountInput(1)).toBe(true);

      // Fill all fields on Posting 1, quit field, press 'P' -> jumps to Posting 2 account
      getAmountInput(1).value = '-25.00';
      getAmountInput(1).dispatchEvent(new Event('input', { bubbles: true }));
      const ccy1 = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 1 currency"]',
      )!;
      ccy1.value = 'CNY';
      ccy1.dispatchEvent(new Event('input', { bubbles: true }));
      target.querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]')[0]!.value = 'Cafe';
      target
        .querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]')[0]!
        .dispatchEvent(new Event('input', { bubbles: true }));
      target.querySelectorAll<HTMLInputElement>(
        'input[placeholder="#tags (comma sep)"]',
      )[0]!.value = 'coffee';
      target
        .querySelectorAll<HTMLInputElement>('input[placeholder="#tags (comma sep)"]')[0]!
        .dispatchEvent(new Event('input', { bubbles: true }));
      target.querySelectorAll<HTMLInputElement>('input[placeholder="Posting memo..."]')[0]!.value =
        'latte';
      target
        .querySelectorAll<HTMLInputElement>('input[placeholder="Posting memo..."]')[0]!
        .dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      press(getAmountInput(1), 'Escape');
      expect(document.activeElement === txDialog).toBe(true);
      press(txDialog, 'P');
      expect(document.activeElement === getAccountInputs()[1]).toBe(true);

      // Option+Enter must NOT add a posting row anymore (replaced by normal-mode 'A')
      expect(getAccountInputs().length).toBe(2);
      press(getAccountInputs()[1]!, 'Enter', { altKey: true });
      await tick();
      flushSync();
      expect(getAccountInputs().length).toBe(2);

      // Typing 'a' inside Memo must NOT add a row
      memoInput.focus();
      press(memoInput, 'a');
      await tick();
      flushSync();
      expect(getAccountInputs().length).toBe(2);

      // Quit Memo with ESC, then press 'A' -> adds 3rd posting row and focuses its account field!
      fakeNow += DOUBLE_ESC_WINDOW_MS + 100;
      press(memoInput, 'Escape');
      expect(document.activeElement === txDialog).toBe(true);
      txDialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }),
      );
      await tick();
      await tick();
      flushSync();
      expect(getAccountInputs().length).toBe(3);
      expect(document.activeElement === getAccountInputs()[2]).toBe(true);

      // Single ESC past window does not exit modal; Double ESC within window exits modal!
      fakeNow += DOUBLE_ESC_WINDOW_MS + 100;
      press(getAccountInputs()[2]!, 'Escape');
      expect(ledger.activeModal.kind).toBe('transaction');
      expect(document.activeElement === txDialog).toBe(true);

      fakeNow += DOUBLE_ESC_WINDOW_MS + 100;
      press(txDialog, 'Escape');
      expect(ledger.activeModal.kind).toBe('transaction');

      fakeNow += 120;
      press(txDialog, 'Escape');
      await tick();
      flushSync();
      expect(ledger.activeModal.kind).toBe('none');
    } finally {
      Date.now = realDateNow;
    }
  });

  test('@floating-ui/dom: portals comboboxes & FX popover to document.body with fixed positioning, lazy Enter-open, outside-click dismissal, and clean teardown', async () => {
    await ledger.init();

    // 1. TransactionFormModal comboboxes portal listboxes to document.body and support lazy Enter-to-open
    const txTarget = mountTarget();
    const txInst = mount(TransactionFormModal, {
      target: txTarget,
      props: { mode: 'create', initial: null },
    });
    mountedApps.push(txInst);
    flushSync();

    const acc1 = txTarget.querySelector<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]')!;
    expect(acc1.getAttribute('aria-expanded')).toBe('false');
    expect(acc1.getAttribute('aria-controls')).toBeNull();

    // Pressing Enter on closed combobox opens portaled floating listbox even with lazy ranking
    acc1.focus();
    acc1.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    flushSync();
    await Promise.resolve();

    const listboxId = acc1.getAttribute('aria-controls')!;
    expect(listboxId).toBeTruthy();
    const listbox = document.getElementById(listboxId)!;
    expect(listbox).toBeTruthy();
    expect(listbox.parentElement).toBe(document.body);
    expect(listbox.style.position).toBe('fixed');
    expect(getComboboxOptions(acc1).length).toBeGreaterThan(0);

    // Selecting an option removes portaled listbox cleanly from document.body
    acc1.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(document.getElementById(listboxId)).toBeNull();
    expect(acc1.getAttribute('aria-expanded')).toBe('false');

    // Re-open and unmount modal while open -> portaled listbox is removed with zero DOM leaks
    acc1.click();
    flushSync();
    const reopenedId = acc1.getAttribute('aria-controls')!;
    expect(document.getElementById(reopenedId)).toBeTruthy();
    await unmount(txInst);
    mountedApps.pop();
    expect(document.getElementById(reopenedId)).toBeNull();

    // 2. TopNav Workspace popover portals to document.body and closes on outside click
    const appTarget = mountTarget();
    const appInst = mount(App, { target: appTarget });
    mountedApps.push(appInst);
    flushSync();

    const wsBtn = appTarget.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-menu-trigger"]',
    )!;
    expect(wsBtn).toBeTruthy();
    wsBtn.click();
    flushSync();
    await Promise.resolve();

    const wsPopover = document.querySelector<HTMLDivElement>('[data-testid="workspace-popover"]')!;
    expect(wsPopover).toBeTruthy();
    expect(wsPopover.parentElement).toBe(document.body);
    expect(wsPopover.style.position).toBe('fixed');

    // Outside mousedown closes Workspace popover and removes it from document.body
    window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    flushSync();
    expect(document.querySelector('[data-testid="workspace-popover"]')).toBeNull();
  });

  test('Issue #7: empty initial currency autofills from account history, currency dropdown shows all currencies, +/- expressions save raw text, and =/Tab delegate to backend autoBalancePostings', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await tick();
    flushSync();

    // Spy on ledger.api.autoBalancePostings to prove backend IPC is invoked
    const origAutoBalance = ledger.api.autoBalancePostings.bind(ledger.api);
    const autoBalanceCalls: Parameters<typeof ledger.api.autoBalancePostings>[0][] = [];
    ledger.api.autoBalancePostings = async (req) => {
      autoBalanceCalls.push(req);
      return origAutoBalance(req);
    };

    try {
      ledger.openNewTransaction();
      await tick();
      flushSync();

      const accInputs = [
        ...target.querySelectorAll<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]'),
      ];
      const ccy1 = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 1 currency"]',
      )!;
      const ccy2 = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 2 currency"]',
      )!;
      const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
      const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;
      const memoEl = target.querySelector<HTMLInputElement>('#tx-memo')!;

      // 1. New transaction starts with empty currency inputs
      expect(ccy1.value).toBe('');
      expect(ccy2.value).toBe('');

      // 2. Filling account autofills history-based currency (Expenses:Food:Dining -> USD, Assets:Bank:USD -> USD)
      accInputs[0]!.value = 'Expenses:Food:Dining';
      accInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(ccy1.value).toBe('USD');

      // 3. Opening currency dropdown while currency is ALREADY filled ("USD") still shows ALL catalog currencies!
      ccy1.click();
      flushSync();
      const allOpts = getComboboxOptions(ccy1).map((b) => b.textContent?.trim());
      expect(allOpts.length).toBe(ledger.catalog.currencies.length);
      expect(allOpts.length).toBeGreaterThan(3);
      expect(allOpts).toContain('CNY');
      expect(allOpts).toContain('USD');
      expect(allOpts).toContain('JPY');
      expect(allOpts).toContain('EUR');

      // Typing filters the currency dropdown normally
      ccy1.value = 'JP';
      ccy1.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(getComboboxOptions(ccy1).map((b) => b.textContent?.trim())).toEqual(['JPY']);

      // Re-click to switch back to USD from the full list
      ccy1.value = 'USD';
      ccy1.dispatchEvent(new Event('input', { bubbles: true }));
      ccy1.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      flushSync();

      // 4. Enter a +/- expression in Posting 1 amount -> shows evaluated sum preview
      amt1.value = '22.3 + 22.4';
      amt1.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      const preview = target.querySelector('[data-testid="posting-expr-sum-1"]');
      expect(preview?.textContent?.trim()).toBe('= 44.7');

      // 5. Fill Posting 2 account and press Tab on empty final amount -> calls backend autoBalancePostings!
      accInputs[1]!.value = 'Assets:Bank:USD';
      accInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(ccy2.value).toBe('USD');

      amt2.focus();
      amt2.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 0));
      await tick();
      flushSync();

      expect(autoBalanceCalls.length).toBe(1);
      expect(autoBalanceCalls[0]).toEqual({
        postings: [
          { amount: '22.3 + 22.4', currency: 'USD' },
          { amount: '', currency: 'USD' },
        ],
        targetIndex: 1,
        kind: 'standard',
      });
      expect(amt2.value).toBe('-44.7');
      expect(ccy2.value).toBe('USD');
      const balancePill1 = target.querySelector<HTMLElement>('[data-testid="tx-balance-status"]')!;
      expect(balancePill1.textContent?.trim()).toBe('Balanced');
      expect(balancePill1.getAttribute('title')).toContain(
        'Balanced · Every currency sums strictly to 0',
      );

      // 6. Add a 3rd row (starts with empty currency), edit row 2 to a subtraction expression, and press '=' on row 3
      const addRowBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Add Row'),
      )!;
      addRowBtn.click();
      await tick();
      flushSync();

      const accInputs3 = [
        ...target.querySelectorAll<HTMLInputElement>('input[placeholder*="Assets:Bank:CMB"]'),
      ];
      const ccy3 = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 3 currency"]',
      )!;
      const amt3 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 3 amount"]')!;
      expect(ccy3.value).toBe('');

      amt2.value = '-10 - 4.7';
      amt2.dispatchEvent(new Event('input', { bubbles: true }));
      accInputs3[2]!.value = 'Assets:Bank:USD';
      accInputs3[2]!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      expect(ccy3.value).toBe('USD');
      expect(target.querySelector('[data-testid="posting-expr-sum-2"]')?.textContent?.trim()).toBe(
        '= -14.7',
      );

      amt3.focus();
      amt3.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 0));
      await tick();
      flushSync();

      expect(autoBalanceCalls.length).toBe(2);
      expect(amt3.value).toBe('-30.0');
      const balancePill2 = target.querySelector<HTMLElement>('[data-testid="tx-balance-status"]')!;
      expect(balancePill2.textContent?.trim()).toBe('Balanced');
      expect(balancePill2.getAttribute('title')).toContain(
        'Balanced · Every currency sums strictly to 0',
      );

      // 7. Save transaction and verify raw expression texts are preserved in backend & Edit modal round-trip
      memoEl.value = 'Issue 7 expression receipt';
      memoEl.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      const saveBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Save Transaction'),
      )!;
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();

      const savedRow = [...ledger.registerRows.values()].find(
        (r) => r.kind === 'transaction' && r.transaction?.memo === 'Issue 7 expression receipt',
      );
      expect(savedRow?.transaction).toBeDefined();
      expect(savedRow!.transaction!.postings[0]!.amount).toBe('22.3 + 22.4');
      expect(savedRow!.transaction!.postings[1]!.amount).toBe('-10 - 4.7');
      expect(savedRow!.transaction!.postings[2]!.amount).toBe('-30.0');

      // Reopen saved transaction in Edit mode -> raw expressions & evaluated sum previews round-trip
      ledger.openEditTransaction(savedRow!.transaction!);
      await tick();
      flushSync();
      expect(
        target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')?.value,
      ).toBe('22.3 + 22.4');
      expect(
        target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')?.value,
      ).toBe('-10 - 4.7');
      expect(target.querySelector('[data-testid="posting-expr-sum-1"]')?.textContent?.trim()).toBe(
        '= 44.7',
      );
      expect(target.querySelector('[data-testid="posting-expr-sum-2"]')?.textContent?.trim()).toBe(
        '= -14.7',
      );
    } finally {
      ledger.api.autoBalancePostings = origAutoBalance;
    }
  });

  test('Redesigned TransactionFormModal & ShortcutsHelpModal: no carry-payee auto-copy, zero inline .kbd hints in main views, and top-right Shortcuts button opens ShortcutsHelpModal without losing draft', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await tick();
    flushSync();

    // Main workbench (toolbar + register) renders zero inline .kbd hints
    expect(target.querySelectorAll('.kbd').length).toBe(0);

    // Open New Transaction modal
    ledger.openNewTransaction();
    await tick();
    flushSync();

    const memoEl = target.querySelector<HTMLInputElement>('#tx-memo')!;
    memoEl.value = 'Draft preserved under Shortcuts Help';
    memoEl.dispatchEvent(new Event('input', { bubbles: true }));

    // Fill Payee on Row 1 and verify no ↑ carry-payee button exists and Add Row does NOT copy Payee
    const payeeInputsBefore = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]'),
    ];
    expect(target.querySelector('button[title*="Copy payee"]')).toBeNull();
    payeeInputsBefore[0]!.value = 'Blue Bottle';
    payeeInputsBefore[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const addRowBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Add Row'),
    )!;
    addRowBtn.click();
    await tick();
    flushSync();

    const payeeInputsAfter = [
      ...target.querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]'),
    ];
    expect(payeeInputsAfter.length).toBe(3);
    expect(payeeInputsAfter[1]!.value).toBe('');
    expect(payeeInputsAfter[2]!.value).toBe('');

    // TransactionFormModal itself renders zero .kbd elements
    expect(target.querySelectorAll('.kbd').length).toBe(0);

    // Open Workspace menu -> click Keyboard shortcuts -> opens ShortcutsHelpModal on top of form without losing draft
    const wsBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-menu-trigger"]',
    )!;
    expect(wsBtn).toBeTruthy();
    wsBtn.click();
    flushSync();
    const shortcutsBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Keyboard shortcuts"]',
    )!;
    expect(shortcutsBtn).toBeTruthy();
    shortcutsBtn.click();
    await tick();
    flushSync();

    const helpModal = target.querySelector<HTMLElement>('[data-testid="shortcuts-help-modal"]')!;
    expect(helpModal).toBeTruthy();
    expect(helpModal.textContent).toContain('Keyboard Shortcuts');
    expect(helpModal.textContent).toContain('Transaction Form');
    expect(helpModal.textContent).toContain('Register & Filters');
    expect(helpModal.querySelectorAll('.kbd').length).toBeGreaterThan(10);

    // Pressing Escape closes ONLY ShortcutsHelpModal and preserves the open TransactionFormModal draft
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();

    expect(ledger.shortcutsHelpOpen).toBe(false);
    expect(target.querySelector('[data-testid="shortcuts-help-modal"]')).toBeNull();
    expect(ledger.activeModal.kind).toBe('transaction');
    expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
      'Draft preserved under Shortcuts Help',
    );

    // Close transaction modal, then press '?' in main view to toggle ShortcutsHelpModal
    ledger.closeModal();
    await tick();
    flushSync();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.shortcutsHelpOpen).toBe(true);
    expect(target.querySelector('[data-testid="shortcuts-help-modal"]')).toBeTruthy();
  });

  test('C clears a pending selection once and respects editing and key repeat', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.init();
    await ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await ledger.setFilter({ ...EMPTY_REGISTER_FILTER, status: 'pending' });
    const tx = ledger.getSelectedRow()!.transaction!;
    expect(tx.status).toBe('pending');
    const save = spyOn(ledger, 'saveTransaction').mockResolvedValue(true);
    const press = (el: EventTarget, repeat = false) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', repeat, bubbles: true, cancelable: true }),
      );
    try {
      press(target.querySelector('[data-global-filter-search]')!);
      press(window, true);
      ledger.openEditTransaction(tx);
      press(window);
      ledger.closeModal();
      expect(save).not.toHaveBeenCalled();
      press(window);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0]![0]).toMatchObject({
        id: tx.id,
        status: 'cleared',
        memo: tx.memo,
        tags: tx.tags,
      });
      await ledger.setFilter({ status: 'cleared' });
      press(window);
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
      await ledger.resetFilter();
    }
  });

  test('Register Cmd+N and A open New Transaction seeded with the selected row date, and 1,000-entry pagination controls switch pages cleanly', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    await tick();
    flushSync();

    // Move selection to row 2 (a known historical transaction date)
    ledger.selectedRowIndex = 2;
    await tick();
    flushSync();
    const expectedDate = ledger.getSelectedRowDate()!;
    expect(expectedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const [expY, expM, expD] = expectedDate.split('-');

    // 1. Pressing 'A' in register opens New Transaction with selected row's date
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.activeModal.kind).toBe('transaction');
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')?.value).toBe(
      expY,
    );
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date month"]')?.value).toBe(
      expM,
    );
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date day"]')?.value).toBe(
      expD,
    );

    // Close modal, then test Cmd+N on another selected row
    ledger.closeModal();
    await tick();
    flushSync();
    ledger.selectedRowIndex = 4;
    await tick();
    flushSync();
    const expectedDate2 = ledger.getSelectedRowDate()!;
    const [expY2, expM2, expD2] = expectedDate2.split('-');

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }),
    );
    await tick();
    flushSync();
    expect(ledger.activeModal.kind).toBe('transaction');
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')?.value).toBe(
      expY2,
    );
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date month"]')?.value).toBe(
      expM2,
    );
    expect(target.querySelector<HTMLInputElement>('input[aria-label="Date day"]')?.value).toBe(
      expD2,
    );
    ledger.closeModal();
    await tick();
    flushSync();

    // 2. Verify 1,000-entry pagination UI reuses offset/limit and clears previous page rows on switch
    const origQuery = ledger.api.queryRegister.bind(ledger.api);
    const seenRequests: { offset: number; limit: number }[] = [];
    try {
      const sampleRows = (
        await origQuery({
          filter: ledger.filter,
          offset: 0,
          limit: 10,
          sortDirection: 'desc',
        })
      ).rows;
      const sampleTx = sampleRows.find((r) => r.kind === 'transaction')!.transaction!;
      const totalSynthetic = 2350;

      ledger.api.queryRegister = async (req) => {
        seenRequests.push({ offset: req.offset, limit: req.limit });
        const count = Math.max(0, Math.min(req.limit, totalSynthetic - req.offset));
        const rows = Array.from({ length: count }, (_, idx) => ({
          kind: 'transaction' as const,
          transaction: {
            ...sampleTx,
            id: 900000 + req.offset + idx,
            memo: `Entry #${req.offset + idx}`,
          },
          balanceAssertion: null,
        }));
        return {
          snapshotVersion: ledger.summary?.snapshotVersion ?? 1,
          totalCount: totalSynthetic,
          offset: req.offset,
          rows,
        };
      };
      await ledger.reloadRegisterFromStart(true);
      await tick();
      flushSync();

      expect(ledger.registerTotalPages).toBe(3);
      expect(ledger.registerPage).toBe(0);
      expect(ledger.registerPageStart).toBe(0);
      expect(ledger.registerPageEnd).toBe(1000);
      expect(ledger.registerRows.has(0)).toBe(true);
      expect(ledger.registerRows.size).toBeLessThanOrEqual(1000);

      const pagerBar = target.querySelector<HTMLElement>(
        '[data-testid="register-pagination-bar"]',
      )!;
      expect(pagerBar).toBeTruthy();
      expect(pagerBar.textContent).toContain('1–1000');
      expect(pagerBar.textContent).toContain('1000/page');

      const nextBtn = [...pagerBar.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Next'),
      )!;
      expect(nextBtn).toBeTruthy();
      nextBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      await tick();
      flushSync();

      expect(ledger.registerPage).toBe(1);
      expect(ledger.registerPageStart).toBe(1000);
      expect(ledger.registerPageEnd).toBe(2000);
      expect(seenRequests.some((r) => r.offset === 1000 && r.limit === 200)).toBe(true);
      // Page 1 rows were cleared when switching to Page 2
      expect(ledger.registerRows.has(0)).toBe(false);
      expect(ledger.registerRows.has(1000)).toBe(true);
      expect(pagerBar.textContent).toContain('1001–2000');
    } finally {
      ledger.api.queryRegister = origQuery;
      await ledger.reloadRegisterFromStart(true);
    }
  });

  test('SingleAccountView keeps Split and one running total above the matching posting rows', async () => {
    await ledger.init();
    await ledger.resetFilter();
    await ledger.openAccountView('Expenses:Tech:Cloud');
    const target = mountTarget();
    mountedApps.push(mount(AccountsPage, { target }));
    flushSync();
    const table = () => target.querySelector('table[data-statement-table]')!;
    const parent = table().querySelector<HTMLTableRowElement>(
      '[data-transaction-id="2026111061200305"]',
    )!;
    expect(table().querySelectorAll('th')[2]!.textContent).toContain('Split');
    expect(parent.cells[2]!.textContent).toContain('1→2');
    expect(parent.cells[1]!.textContent).toContain('Cloud servers & domain renewal');
    expect(parent.cells[4]!.textContent).toContain('68.40');
    expect(parent.cells[4]!.textContent).toContain('2 postings');
    expect(parent.cells[5]!.textContent).toContain('68.40');
    const toggle = parent.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const postings = table().querySelectorAll<HTMLTableRowElement>('[data-account-posting]');
    expect(postings).toHaveLength(2);
    expect(postings[0]!.cells[1]!.textContent).toContain('Production compute');
    expect(postings[0]!.cells[1]!.textContent).toContain('#reimbursable');
    expect(postings[0]!.cells[4]!.textContent).toContain('48.40');
    expect(postings[1]!.cells[1]!.textContent).toContain('Domain renewals');
    expect(postings[1]!.cells[4]!.textContent).toContain('20.00');
    expect(postings[1]!.cells[4]!.textContent).toContain('USD');
    postings[0]!.click();
    flushSync();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      table().querySelector('[data-testid="balanced-journal-drawer"] td')?.getAttribute('colspan'),
    ).toBe('7');
    parent.click();
    flushSync();
    expect(table().querySelector('[data-testid="balanced-journal-drawer"]')).toBeNull();
    expect(table().querySelectorAll('[data-account-posting]')).toHaveLength(2);

    await ledger.openAccountView('Expenses:Home:Supplies');
    flushSync();
    const singleRow = table().querySelector<HTMLTableRowElement>(
      '[data-transaction-id="2026112266800309"]',
    )!;
    expect(singleRow.cells[1]!.textContent).toContain('#materials');
    expect(singleRow.cells[1]!.textContent).toContain('#shared/family');
    const singleToggle = singleRow.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    ledger.selectedRowIndex = -1;
    singleToggle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(ledger.selectedRowIndex).toBeGreaterThanOrEqual(0);
  });

  test('SingleAccountView renders Stock (Assets) and Flow (Expenses) modes, expands M:N balanced journal pool, and prefills Record Entry', async () => {
    await ledger.init();
    await ledger.resetFilter();
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    flushSync();

    try {
      // 1. Open Stock Account (Assets:Bank:CMB)
      await ledger.openAccountView('Assets:Bank:CMB');
      await tick();
      flushSync();

      const view = target.querySelector<HTMLElement>('[data-testid="single-account-view"]');
      expect(view).toBeTruthy();
      expect(view!.textContent).toContain('assets · STOCK');
      expect(view!.textContent).toContain('Running Bal');
      expect(view!.textContent).toContain('Opening');

      // Record Entry prefills Posting 1 account with Assets:Bank:CMB
      const recordBtn = [...view!.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Record Entry'),
      )!;
      expect(recordBtn).toBeTruthy();
      recordBtn.click();
      await tick();
      flushSync();
      const posting1Acc = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 1 account"]',
      )!;
      expect(posting1Acc.value).toBe('Assets:Bank:CMB');
      ledger.closeModal();
      flushSync();

      // 2. Open Flow Account (Expenses:Food:Dining)
      await ledger.openAccountView('Expenses:Food:Dining');
      await tick();
      flushSync();

      const flowView = target.querySelector<HTMLElement>('[data-testid="single-account-view"]')!;
      expect(flowView.textContent).toContain('expenses · FLOW');
      expect(flowView.textContent).toContain('Period Spend');
      expect(flowView.textContent).toContain('Top Payees');
      expect(flowView.textContent).toContain('Period Cumul');

      // 3. Inject an M:N pool transaction and verify honest 2->2 POOL badge + Balanced Journal Drawer
      const origRows = ledger.registerRows;
      const origTotal = ledger.registerTotalCount;
      try {
        ledger.registerRows = new Map([
          [
            0,
            {
              kind: 'transaction',
              balanceAssertion: null,
              runningBalance: [{ currency: 'CNY', amount: '64' }],
              transaction: {
                id: 2026050500000001,
                date: '2026-05-05',
                kind: 'standard',
                status: 'cleared',
                project: null,
                tags: [],
                memo: '买菜合并记账',
                postings: [
                  {
                    account: 'Assets:Bank:CMB',
                    amount: '-55',
                    currency: 'CNY',
                    payee: null,
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                  {
                    account: 'Assets:Cash:Wallet',
                    amount: '-23',
                    currency: 'CNY',
                    payee: null,
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                  {
                    account: 'Expenses:Food:Dining',
                    amount: '64',
                    currency: 'CNY',
                    payee: null,
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                  {
                    account: 'Expenses:Food:Groceries',
                    amount: '14',
                    currency: 'CNY',
                    payee: null,
                    tags: [],
                    memo: null,
                    autoTrading: false,
                  },
                ],
              },
            },
          ],
        ]);
        ledger.registerTotalCount = 1;
        flushSync();

        const poolBadge = flowView.querySelector<HTMLElement>('[data-testid="mn-pool-badge"]');
        expect(poolBadge?.textContent?.trim()).toBe('2→2');

        // Dedicated Split column sits to the left of Paid From, and Paid From lists each funding account on its own line
        const paidFromAccounts = [
          ...flowView.querySelectorAll<HTMLButtonElement>('[data-paid-from-account]'),
        ].map((el) => el.dataset.paidFromAccount);
        expect(paidFromAccounts).toEqual(['Assets:Bank:CMB', 'Assets:Cash:Wallet']);

        const mnRow = flowView.querySelector<HTMLElement>('tr[data-topology="pool-m-n"]')!;
        expect(mnRow).toBeTruthy();
        mnRow.click();
        flushSync();

        const drawer = flowView.querySelector<HTMLElement>(
          '[data-testid="balanced-journal-drawer"]',
        );
        expect(drawer).toBeTruthy();
        expect(drawer!.textContent).toContain('COMPLETE BALANCED JOURNAL');
        expect(drawer!.textContent).toContain('THIS');
        expect(drawer!.textContent).toContain('CO-LEG');
        expect(drawer!.textContent).toContain('Σ = 0.00 ✓');
      } finally {
        ledger.registerRows = origRows;
        ledger.registerTotalCount = origTotal;
      }

      // 4. Switch to Day Cards mode navigates to Transactions filtered by account, then reset returns to unfiltered
      const dayCardsBtn = [...flowView.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === 'Day Cards',
      )!;
      dayCardsBtn.click();
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="single-account-view"]')).toBeNull();
      expect(ledger.activePage).toBe('transactions');
      expect(ledger.filter.accountPrefix).toBe('Expenses:Food:Dining');

      await ledger.setFilter({ accountPrefix: null });
      flushSync();
      expect(ledger.filter.accountPrefix).toBeNull();
    } finally {
      await ledger.resetFilter();
    }
  });

  test('Redesigned shell: landing page shows only Dashboard + TopNav + Global FilterBar, navigates to Transactions & owner-tabbed 2-column Accounts, and surfaces diagnostics only on issues', async () => {
    await ledger.init();
    await ledger.resetFilter();
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    flushSync();

    try {
      // 1. Default landing page shows Dashboard ONLY (no transactions list, no account tree sidebar)
      expect(ledger.activePage).toBe('dashboard');
      expect(target.querySelector('[data-testid="top-nav"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="register-filter-bar"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="dashboard-overview"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="transactions-page"]')).toBeNull();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();

      // 2. When healthy, no permanent "Healthy" diagnostics pill clutters TopNav; on sync-conflict, alert pill appears with popover
      const header = target.querySelector('header')!;
      expect(header.querySelector('[data-testid="toolbar-diagnostics-trigger"]')).toBeNull();

      ledger.switchDemoHealthMode('sync-conflict');
      await tick();
      flushSync();
      const diagTrigger = header.querySelector<HTMLButtonElement>(
        '[data-testid="toolbar-diagnostics-trigger"]',
      )!;
      expect(diagTrigger).toBeTruthy();
      diagTrigger.click();
      flushSync();
      const popover = document.querySelector<HTMLElement>('[data-testid="diagnostics-popover"]');
      expect(popover).toBeTruthy();
      expect(popover!.textContent).toContain('Sync Conflict');

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      flushSync();
      expect(document.querySelector('[data-testid="diagnostics-popover"]')).toBeNull();
      ledger.switchDemoHealthMode('healthy');
      await tick();
      flushSync();
      expect(header.querySelector('[data-testid="toolbar-diagnostics-trigger"]')).toBeNull();

      // 3. Global filter applies to Dashboard data immediately
      const unfilteredCount = ledger.overview!.matchedTxCount;
      await ledger.setFilter({ project: 'Home Renovation 2026' });
      await tick();
      flushSync();
      expect(ledger.overview!.isFiltered).toBe(true);
      expect(ledger.overview!.matchedTxCount).toBeLessThan(unfilteredCount);
      expect(target.querySelector('[data-testid="dashboard-overview"]')?.textContent).toContain(
        'Filtered Net Impact',
      );
      await ledger.resetFilter();
      await tick();
      flushSync();

      // 4. Horizontal nav switches to Transactions (day-grouped cards) and Accounts (2-column layout)
      target.querySelector<HTMLButtonElement>('[data-testid="nav-transactions"]')!.click();
      await tick();
      flushSync();
      expect(ledger.activePage).toBe('transactions');
      expect(target.querySelector('[data-testid="transactions-page"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="dashboard-overview"]')).toBeNull();

      target.querySelector<HTMLButtonElement>('[data-testid="nav-accounts"]')!.click();
      await tick();
      flushSync();
      expect(ledger.activePage).toBe('accounts');
      const accountsPage = target.querySelector<HTMLElement>('[data-testid="accounts-page"]')!;
      expect(accountsPage).toBeTruthy();

      // Left column has Assets, Liabilities, Equity; right column has Income, Expenses; no "as of" label
      expect(accountsPage.textContent).not.toContain('as of');
      const leftRoots = [
        ...accountsPage.querySelectorAll<HTMLElement>(
          '[data-testid="accounts-left-column"] [data-account-root]',
        ),
      ].map((el) => el.dataset.accountRoot);
      const rightRoots = [
        ...accountsPage.querySelectorAll<HTMLElement>(
          '[data-testid="accounts-right-column"] [data-account-root]',
        ),
      ].map((el) => el.dataset.accountRoot);
      expect(leftRoots).toEqual(['assets', 'liabilities', 'equity']);
      expect(rightRoots).toEqual(['income', 'expenses']);

      // Global date-range filter updates Assets accumulation strictly within [dateFrom, dateTo]
      const fullAssets = ledger.accountTree.find(
        (n) => n.rootType === 'assets',
      )!.displayRollupBalances;
      await ledger.setFilter({ dateFrom: '2026-11-01', dateTo: '2026-11-30' });
      await tick();
      flushSync();
      const novAssets = ledger.accountTree.find(
        (n) => n.rootType === 'assets',
      )!.displayRollupBalances;
      expect(novAssets).not.toEqual(fullAssets);
      await ledger.resetFilter();
      await tick();
      flushSync();
      expect(ledger.filter.dateTo).toBe(todayIso());

      // 5. Navigating back to Dashboard restores the landing view cleanly
      target.querySelector<HTMLButtonElement>('[data-testid="nav-dashboard"]')!.click();
      await tick();
      flushSync();
      expect(ledger.activePage).toBe('dashboard');
      expect(target.querySelector('[data-testid="dashboard-overview"]')).toBeTruthy();
    } finally {
      ledger.switchDemoHealthMode('healthy');
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('account tree remembers individual and bulk expansion across page remounts', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.init();
    await ledger.resetFilter();
    await ledger.navigate('accounts');
    flushSync();
    const roundTrip = async () => {
      await ledger.navigate('dashboard');
      await tick();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      await ledger.navigate('accounts');
      await tick();
    };
    const bank = () => target.querySelector('button[title="Assets:Bank:CMB"]');
    expect(bank()).toBeTruthy();
    target.querySelector<HTMLButtonElement>('button[aria-label="Collapse Assets:Bank"]')!.click();
    await roundTrip();
    expect(bank()).toBeNull();
    target.querySelector<HTMLButtonElement>('button[title="Expand all"]')!.click();
    await roundTrip();
    expect(bank()).toBeTruthy();
    target.querySelector<HTMLButtonElement>('button[title="Collapse all"]')!.click();
    await roundTrip();
    expect(bank()).toBeNull();
  });

  test('Accounts page automatically shows SingleAccountView when FilterBar has an account selected, and shows the account tree only when no account is selected', async () => {
    await ledger.init();
    await ledger.resetFilter();
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    flushSync();

    try {
      const flushAsync = async () => {
        await new Promise((r) => setTimeout(r, 0));
        await tick();
        flushSync();
      };

      const accountSelect = () => filterInput(target, 'Account');

      // 1. Select an account in FilterBar while on Dashboard, then navigate to Accounts -> directly opens SingleAccountView (no account tree)
      pickFilter(accountSelect(), 'Assets:Bank:CMB');
      await flushAsync();
      expect(ledger.refreshError).toBeNull();
      expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');

      target.querySelector<HTMLButtonElement>('[data-testid="nav-accounts"]')!.click();
      await flushAsync();
      expect(ledger.activePage).toBe('accounts');
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Assets:Bank:CMB');

      // Clicking Accounts tab again while an account is still selected in FilterBar stays on SingleAccountView
      target.querySelector<HTMLButtonElement>('[data-testid="nav-accounts"]')!.click();
      await flushAsync();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Assets:Bank:CMB');

      // 2. Changing the FilterBar account switches SingleAccountView directly to the newly selected account
      pickFilter(accountSelect(), 'Expenses:Food:Dining');
      await flushAsync();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Expenses:Food:Dining');

      // 3. Clicking a breadcrumb ancestor while FilterBar account is active keeps FilterBar in sync
      const foodCrumb = [
        ...target.querySelectorAll<HTMLButtonElement>(
          '[data-testid="single-account-view"] header button',
        ),
      ].find((b) => b.textContent?.trim() === 'Food')!;
      expect(foodCrumb).toBeTruthy();
      foodCrumb.click();
      await flushAsync();
      expect(ledger.filter.accountPrefix).toBe('Expenses:Food');
      expect(accountSelect().value).toBe('Expenses:Food');
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Expenses:Food');

      // 4. Clearing the FilterBar account returns to the Account Tree
      pickFilter(accountSelect(), '');
      await flushAsync();
      expect(ledger.filter.accountPrefix).toBeNull();
      expect(target.querySelector('[data-testid="single-account-view"]')).toBeNull();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeTruthy();

      // 5. With no FilterBar account selected, clicking an account in the tree applies it on the FilterBar and opens SingleAccountView
      const cmbBtn = target.querySelector<HTMLButtonElement>('[title="Assets:Bank:CMB"]')!;
      expect(cmbBtn).toBeTruthy();
      cmbBtn.click();
      await flushAsync();
      expect(ledger.refreshError).toBeNull();
      expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');
      expect(accountSelect().value).toBe('Assets:Bank:CMB');
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Assets:Bank:CMB');

      // 6. Applying additional filters on the FilterBar after selecting a specific account filters SingleAccountView while keeping the account selected
      const totalCmbRows = ledger.registerTotalCount;
      expect(totalCmbRows).toBeGreaterThan(0);
      const statusSelect = filterInput(target, 'Status');
      pickFilter(statusSelect, 'pending');
      await flushAsync();
      expect(ledger.refreshError).toBeNull();
      expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');
      expect(ledger.filter.status).toBe('pending');
      expect(ledger.registerTotalCount).toBeLessThan(totalCmbRows);

      pickFilter(statusSelect, '');
      await flushAsync();
      expect(ledger.registerTotalCount).toBe(totalCmbRows);

      // 7. Switching to Dashboard or Transactions keeps the account filter applied globally on the FilterBar
      target.querySelector<HTMLButtonElement>('[data-testid="nav-dashboard"]')!.click();
      await flushAsync();
      expect(ledger.filter.accountPrefix).toBe('Assets:Bank:CMB');
      expect(accountSelect().value).toBe('Assets:Bank:CMB');
      expect(ledger.overview!.isFiltered).toBe(true);

      target.querySelector<HTMLButtonElement>('[data-testid="nav-accounts"]')!.click();
      await flushAsync();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeNull();
      expect(
        target.querySelector('[data-testid="single-account-view"] h1')?.getAttribute('title'),
      ).toBe('Assets:Bank:CMB');

      // 8. Clicking "← Accounts" clears the FilterBar account and returns to the Account Tree
      const backBtn = [
        ...target.querySelectorAll<HTMLButtonElement>(
          '[data-testid="single-account-view"] header button',
        ),
      ].find((b) => b.textContent?.trim() === 'Accounts')!;
      expect(backBtn).toBeTruthy();
      backBtn.click();
      await flushAsync();
      expect(ledger.filter.accountPrefix).toBeNull();
      expect(accountSelect().value).toBe('');
      expect(target.querySelector('[data-testid="single-account-view"]')).toBeNull();
      expect(target.querySelector('[data-testid="accounts-page"]')).toBeTruthy();
    } finally {
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('Dashboard FX Rates one-click sync updates quotes table and leaves unknown currencies blank', async () => {
    const target = mountTarget();
    const inst = mount(DashboardPage, { target });
    mountedApps.push(inst);
    await ledger.init();
    await tick();
    flushSync();

    // Add a custom unsupported currency XYZ to verify it renders blank after sync
    const saved = await ledger.saveTransaction({
      id: null,
      date: ledger.asOfDate,
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Unlisted currency check',
      postings: [
        {
          account: 'Expenses:Food:Dining',
          amount: '5',
          currency: 'XYZ',
          payee: null,
          tags: [],
          memo: null,
        },
        {
          account: 'Equity:OpeningBalances',
          amount: '-5',
          currency: 'XYZ',
          payee: null,
          tags: [],
          memo: null,
        },
      ],
    });
    expect(saved).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();

    const syncBtn = target.querySelector<HTMLButtonElement>('[data-testid="fx-sync-btn"]')!;
    expect(syncBtn).toBeTruthy();
    syncBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();

    const statusBox = target.querySelector<HTMLElement>('[data-testid="fx-sync-status"]')!;
    expect(statusBox).toBeTruthy();
    expect(statusBox.textContent).toContain('Synced 3');
    expect(statusBox.textContent).toContain('XYZ');

    const usdRow = target.querySelector<HTMLElement>('[data-testid="fx-quote-row-USD"]')!;
    expect(usdRow.dataset.fxEmpty).toBe('false');
    expect(usdRow.textContent).toContain('7.2385');

    const xyzRow = target.querySelector<HTMLElement>('[data-testid="fx-quote-row-XYZ"]')!;
    expect(xyzRow.dataset.fxEmpty).toBe('true');
    expect(xyzRow.children[1]!.textContent?.trim()).toBe('');
    expect(xyzRow.children[2]!.textContent?.trim()).toBe('');

    // Clean up demo mutations
    await ledger.undo();
    await ledger.undo();
  });

  test('AccountsPage renders owner subtabs with two-column layout and slices roots accurately per owner', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const origSummary = ledger.summary;
    const origTree = ledger.accountTree;
    const origCatalog = ledger.catalog;
    try {
      ledger.summary = {
        ...ledger.summary!,
        ownerMode: true,
        ownerEmojis: { Bohan: '🧑‍💻', Family: '🏠' },
      };
      ledger.accountTree = [
        {
          name: 'Assets',
          segment: 'Assets',
          rootType: 'assets',
          isVirtual: true,
          isClosed: false,
          openDate: null,
          closeDate: null,
          allowedCurrencies: [],
          directBalances: [],
          rollupBalances: [{ currency: 'CNY', amount: '1500.00' }],
          displayRollupBalances: [{ currency: 'CNY', amount: '1500.00' }],
          latestAssertion: null,
          children: [
            {
              name: 'Assets:Bohan',
              segment: 'Bohan',
              rootType: 'assets',
              isVirtual: true,
              isClosed: false,
              openDate: null,
              closeDate: null,
              allowedCurrencies: [],
              directBalances: [],
              rollupBalances: [{ currency: 'CNY', amount: '1000.00' }],
              displayRollupBalances: [{ currency: 'CNY', amount: '1000.00' }],
              latestAssertion: null,
              children: [
                {
                  name: 'Assets:Bohan:Bank',
                  segment: 'Bank',
                  rootType: 'assets',
                  isVirtual: false,
                  isClosed: false,
                  openDate: '2025-01-01',
                  closeDate: null,
                  allowedCurrencies: ['CNY'],
                  directBalances: [{ currency: 'CNY', amount: '1000.00' }],
                  rollupBalances: [{ currency: 'CNY', amount: '1000.00' }],
                  displayRollupBalances: [{ currency: 'CNY', amount: '1000.00' }],
                  latestAssertion: null,
                  children: [],
                },
              ],
            },
            {
              name: 'Assets:Family',
              segment: 'Family',
              rootType: 'assets',
              isVirtual: true,
              isClosed: false,
              openDate: null,
              closeDate: null,
              allowedCurrencies: [],
              directBalances: [],
              rollupBalances: [{ currency: 'CNY', amount: '500.00' }],
              displayRollupBalances: [{ currency: 'CNY', amount: '500.00' }],
              latestAssertion: null,
              children: [
                {
                  name: 'Assets:Family:Joint',
                  segment: 'Joint',
                  rootType: 'assets',
                  isVirtual: false,
                  isClosed: false,
                  openDate: '2025-01-01',
                  closeDate: null,
                  allowedCurrencies: ['CNY'],
                  directBalances: [{ currency: 'CNY', amount: '500.00' }],
                  rollupBalances: [{ currency: 'CNY', amount: '500.00' }],
                  displayRollupBalances: [{ currency: 'CNY', amount: '500.00' }],
                  latestAssertion: null,
                  children: [],
                },
              ],
            },
          ],
        },
        {
          name: 'Liabilities',
          segment: 'Liabilities',
          rootType: 'liabilities',
          isVirtual: true,
          isClosed: false,
          openDate: null,
          closeDate: null,
          allowedCurrencies: [],
          directBalances: [],
          rollupBalances: [],
          displayRollupBalances: [],
          latestAssertion: null,
          children: [],
        },
        {
          name: 'Equity',
          segment: 'Equity',
          rootType: 'equity',
          isVirtual: true,
          isClosed: false,
          openDate: null,
          closeDate: null,
          allowedCurrencies: [],
          directBalances: [],
          rollupBalances: [],
          displayRollupBalances: [],
          latestAssertion: null,
          children: [],
        },
        {
          name: 'Income',
          segment: 'Income',
          rootType: 'income',
          isVirtual: true,
          isClosed: false,
          openDate: null,
          closeDate: null,
          allowedCurrencies: [],
          directBalances: [],
          rollupBalances: [],
          displayRollupBalances: [],
          latestAssertion: null,
          children: [],
        },
        {
          name: 'Expenses',
          segment: 'Expenses',
          rootType: 'expenses',
          isVirtual: true,
          isClosed: false,
          openDate: null,
          closeDate: null,
          allowedCurrencies: [],
          directBalances: [],
          rollupBalances: [{ currency: 'CNY', amount: '300.00' }],
          displayRollupBalances: [{ currency: 'CNY', amount: '300.00' }],
          latestAssertion: null,
          children: [
            {
              name: 'Expenses:Family',
              segment: 'Family',
              rootType: 'expenses',
              isVirtual: true,
              isClosed: false,
              openDate: null,
              closeDate: null,
              allowedCurrencies: [],
              directBalances: [],
              rollupBalances: [{ currency: 'CNY', amount: '300.00' }],
              displayRollupBalances: [{ currency: 'CNY', amount: '300.00' }],
              latestAssertion: null,
              children: [
                {
                  name: 'Expenses:Family:Food',
                  segment: 'Food',
                  rootType: 'expenses',
                  isVirtual: false,
                  isClosed: false,
                  openDate: '2025-01-01',
                  closeDate: null,
                  allowedCurrencies: ['CNY'],
                  directBalances: [{ currency: 'CNY', amount: '300.00' }],
                  rollupBalances: [{ currency: 'CNY', amount: '300.00' }],
                  displayRollupBalances: [{ currency: 'CNY', amount: '300.00' }],
                  latestAssertion: null,
                  children: [],
                },
              ],
            },
          ],
        },
      ];

      const target = mountTarget();
      const inst = mount(AccountsPage, { target });
      mountedApps.push(inst);
      flushSync();

      expect(target.querySelector('[data-testid="owner-tab-__all__"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="owner-tab-Bohan"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="owner-tab-Family"]')).toBeTruthy();

      // Switch to Bohan subtab -> sees Assets:Bohan:Bank (1,000.00) and NOT Assets:Family:Joint or Expenses:Family:Food
      target.querySelector<HTMLButtonElement>('[data-testid="owner-tab-Bohan"]')!.click();
      flushSync();
      expect(target.querySelector('[title="Assets:Bohan:Bank"]')).toBeTruthy();
      expect(target.querySelector('[title="Assets:Family:Joint"]')).toBeNull();
      expect(target.querySelector('[title="Expenses:Family:Food"]')).toBeNull();

      // Switch to Family subtab -> sees Assets:Family:Joint in left col and Expenses:Family:Food in right col
      target.querySelector<HTMLButtonElement>('[data-testid="owner-tab-Family"]')!.click();
      flushSync();
      const leftCol = target.querySelector('[data-testid="accounts-left-column"]')!;
      const rightCol = target.querySelector('[data-testid="accounts-right-column"]')!;
      expect(leftCol.querySelector('[title="Assets:Family:Joint"]')).toBeTruthy();
      expect(leftCol.querySelector('[title="Assets:Bohan:Bank"]')).toBeNull();
      expect(rightCol.querySelector('[title="Expenses:Family:Food"]')).toBeTruthy();

      ledger.summary = { ...ledger.summary!, ownerMode: false };
      flushSync();
      expect(target.querySelector('[data-testid="owner-subtabs"]')).toBeNull();
      expect(leftCol.querySelector('[title="Assets:Bohan:Bank"]')).toBeTruthy();
      expect(leftCol.querySelector('[title="Assets:Family:Joint"]')).toBeTruthy();
    } finally {
      ledger.summary = origSummary;
      ledger.accountTree = origTree;
      ledger.catalog = origCatalog;
    }
  });

  test('Horizontal day-column wheel arbitration, ArrowLeft/ArrowRight day jumping, NO.80 PRESS 3-state date sync, CSS Grid focus disclosure, and Shift+Cmd+Enter 0ms continuous feed', async () => {
    const height = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientHeight');
    const width = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 640,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1360,
    });

    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await ledger.resetFilter();
    await tick();
    flushSync();

    try {
      // 1. Open New Transaction on Dashboard -> unified bottom-right corner NO.80 PRESS with "Open in Journal"
      expect(ledger.activePage).toBe('dashboard');
      expect(target.querySelector('[data-testid="pos-printer-dock"]')).toBeNull();

      ledger.openNewTransaction('2026-10-12');
      await tick();
      flushSync();
      const dockOnDash = target.querySelector<HTMLElement>('[data-testid="pos-printer-dock"]')!;
      expect(dockOnDash).toBeTruthy();
      expect(dockOnDash.dataset.dockMode).toBe('center');
      expect(target.querySelector('[data-testid="pos-rising-receipt"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="pos-printer-base"]')).toBeTruthy();

      const memoEl = target.querySelector<HTMLInputElement>('#tx-memo')!;
      memoEl.value = 'Carry draft into journal split';
      memoEl.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      // Clicking "Open in Journal" switches to Transactions keeping the SAME unified centered printer WITHOUT losing draft
      target.querySelector<HTMLButtonElement>('[data-testid="open-in-journal-btn"]')!.click();
      await tick();
      flushSync();
      expect(ledger.activePage).toBe('transactions');
      expect(
        target.querySelector<HTMLElement>('[data-testid="pos-printer-dock"]')?.dataset.dockMode,
      ).toBe('center');
      expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
        'Carry draft into journal split',
      );
      ledger.closeModal();
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="pos-printer-dock"]')).toBeNull();
      expect(target.querySelector('[data-testid="pos-printer-retract"]')).toBeTruthy();

      // Switch to flat Days view to verify continuous horizontal day-column wheel arbitration & 3-state date sync
      ledger.setRegisterViewPref('days');
      await tick();
      flushSync();

      // 2. Wheel arbitration on horizontal scroller + ArrowRight / ArrowLeft day-column jumping
      const scroller = target.querySelector<HTMLDivElement>(
        '[data-testid="register-horizontal-scroller"]',
      )!;
      expect(scroller).toBeTruthy();
      scroller.scrollLeft = 0;

      const firstColBody = scroller.querySelector<HTMLElement>('[data-day-col-body]')!;
      expect(firstColBody).toBeTruthy();

      // Short column (scrollHeight <= clientHeight) maps vertical wheel to horizontal scrollLeft
      Object.defineProperty(firstColBody, 'scrollHeight', { configurable: true, get: () => 300 });
      Object.defineProperty(firstColBody, 'clientHeight', { configurable: true, get: () => 500 });
      const shortWheel = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 90,
        bubbles: true,
        cancelable: true,
      });
      firstColBody.dispatchEvent(shortWheel);
      expect(shortWheel.defaultPrevented).toBe(true);
      expect(scroller.scrollLeft).toBe(90);

      // Overflowing column with downward headroom lets native vertical scroll proceed without hijacking scrollLeft
      Object.defineProperty(firstColBody, 'scrollHeight', { configurable: true, get: () => 1200 });
      firstColBody.scrollTop = 100;
      const verticalHeadroomWheel = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 80,
        bubbles: true,
        cancelable: true,
      });
      // Keep both gestures on the same clock, with an idle gap before the boundary hit.
      Object.defineProperty(verticalHeadroomWheel, 'timeStamp', { value: 4000 });
      firstColBody.dispatchEvent(verticalHeadroomWheel);
      expect(verticalHeadroomWheel.defaultPrevented).toBe(false);
      expect(scroller.scrollLeft).toBe(90);

      // Overflowing column at bottom boundary absorbs initial hit with rubber-band stretch, then breaks out after threshold
      Object.defineProperty(firstColBody, 'scrollTop', {
        configurable: true,
        writable: true,
        value: 700,
      }); // clientHeight 500 + scrollTop 700 === scrollHeight 1200 (at bottom)
      const boundaryHit1 = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 55,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(boundaryHit1, 'timeStamp', { value: 5000 });
      firstColBody.dispatchEvent(boundaryHit1);
      flushSync();
      expect(boundaryHit1.defaultPrevented).toBe(true);
      expect(scroller.scrollLeft).toBe(90); // Still absorbed!
      expect(firstColBody.querySelector('[data-day-col-stretch="true"]')).toBeTruthy();

      const boundaryBreakout = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 75,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(boundaryBreakout, 'timeStamp', { value: 5040 });
      firstColBody.dispatchEvent(boundaryBreakout);
      flushSync();
      expect(boundaryBreakout.defaultPrevented).toBe(true);
      expect(scroller.scrollLeft).toBe(165); // Broke out into horizontal pan (90 + 75)

      // Shift+Wheel forces horizontal pan even when column has vertical headroom
      firstColBody.scrollTop = 100;
      const shiftWheel = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 50,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(shiftWheel, 'shiftKey', { value: true });
      firstColBody.dispatchEvent(shiftWheel);
      expect(shiftWheel.defaultPrevented).toBe(true);
      expect(scroller.scrollLeft).toBe(215);

      // Trackpad horizontal swipe (|deltaX| > |deltaY|) passes straight through natively
      const trackpadSwipe = new window.WheelEvent('wheel', {
        deltaX: 110,
        deltaY: 10,
        bubbles: true,
        cancelable: true,
      });
      firstColBody.dispatchEvent(trackpadSwipe);
      expect(trackpadSwipe.defaultPrevented).toBe(false);

      // ArrowRight jumps to next day column, ArrowLeft jumps back
      ledger.selectedRowIndex = 0;
      flushSync();
      const date0 = ledger.getSelectedRowDate();
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
      flushSync();
      const date1 = ledger.getSelectedRowDate();
      expect(date1).not.toBe(date0);
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
      );
      flushSync();
      expect(ledger.getSelectedRowDate()).toBe(date0);

      // 3. Edit existing transaction -> State A detached slot, then State B empty draft-day, then State C out-of-filter preview
      const existingTx = await firstRegisterTransaction();
      ledger.openEditTransaction(existingTx);
      await tick();
      flushSync();

      expect(
        target.querySelector(`[data-tx-card="${existingTx.id}"][data-detached-slot="true"]`),
      ).toBeTruthy();
      expect(target.querySelector('[data-testid="pending-paste-slot"]')).toBeTruthy();

      // Find an in-range date near the front of the register with zero existing entries for State B
      const usedDates = new Set(
        [...ledger.registerRows.values()].map((r) =>
          r.kind === 'transaction' ? r.transaction?.date : r.balanceAssertion?.date,
        ),
      );
      let emptyNearDate = '2026-12-09';
      const [ey, em, ed] = existingTx.date.split('-').map(Number);
      for (let offset = 1; offset <= 25; offset++) {
        const cand = new Date(Date.UTC(ey!, em! - 1, ed! - offset)).toISOString().slice(0, 10);
        if (!usedDates.has(cand)) {
          emptyNearDate = cand;
          break;
        }
      }
      const [bY, bM, bD] = emptyNearDate.split('-');

      const yearInput = target.querySelector<HTMLInputElement>('input[aria-label="Date year"]')!;
      const monthInput = target.querySelector<HTMLInputElement>('input[aria-label="Date month"]')!;
      const dayInput = target.querySelector<HTMLInputElement>('input[aria-label="Date day"]')!;

      yearInput.value = bY!;
      yearInput.dispatchEvent(new Event('input', { bubbles: true }));
      monthInput.value = bM!;
      monthInput.dispatchEvent(new Event('input', { bubbles: true }));
      dayInput.value = bD!;
      dayInput.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
      flushSync();

      expect(target.querySelector(`[data-draft-day-column="${emptyNearDate}"]`)).toBeTruthy();

      // State C: change date beyond FilterBar dateTo (e.g. 2028-06-15) -> shows out-of-filter preview WITHOUT altering ledger.filter!
      const committedDateTo = ledger.filter.dateTo;
      yearInput.value = '2028';
      yearInput.dispatchEvent(new Event('input', { bubbles: true }));
      monthInput.value = '06';
      monthInput.dispatchEvent(new Event('input', { bubbles: true }));
      dayInput.value = '15';
      dayInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      await tick();
      flushSync();

      expect(ledger.filter.dateTo).toBe(committedDateTo);
      const previewCol = target.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview"]',
      );
      expect(previewCol).toBeTruthy();
      expect(previewCol?.dataset.previewDate).toBe('2028-06-15');

      // Wheeling over the pinned preview column header or non-overflowing body pans the main horizontal scroller
      const previewHeader = previewCol!.querySelector('header')!;
      const beforePreviewWheel = scroller.scrollLeft;
      const previewWheel = new window.WheelEvent('wheel', {
        deltaX: 0,
        deltaY: 60,
        bubbles: true,
        cancelable: true,
      });
      previewHeader.dispatchEvent(previewWheel);
      expect(previewWheel.defaultPrevented).toBe(true);
      expect(scroller.scrollLeft).toBe(beforePreviewWheel + 60);

      // Moving FilterBar cutoff while printer is open triggers preview query instead of stalling in Loading...
      yearInput.value = existingTx.date.slice(0, 4);
      yearInput.dispatchEvent(new Event('input', { bubbles: true }));
      monthInput.value = existingTx.date.slice(5, 7);
      monthInput.dispatchEvent(new Event('input', { bubbles: true }));
      dayInput.value = existingTx.date.slice(8, 10);
      dayInput.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
      flushSync();
      await ledger.setFilter({ dateTo: '2026-09-01' });
      await new Promise((r) => setTimeout(r, 150));
      await tick();
      flushSync();
      const filterTriggeredPreview = target.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview"]',
      );
      expect(filterTriggeredPreview).toBeTruthy();
      expect(filterTriggeredPreview?.textContent).not.toContain('Loading...');
      await ledger.setFilter({ dateTo: committedDateTo });
      await tick();
      flushSync();

      // Unsaved dirty draft guard: modifying memo then clicking New prompts confirmation instead of silent loss
      const dirtyMemo = target.querySelector<HTMLInputElement>('#tx-memo')!;
      dirtyMemo.focus();
      dirtyMemo.value = 'Important unsaved memo';
      dirtyMemo.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      // Single Esc leaves active input onto Transaction Form dialog, then '?' opens ShortcutsHelpModal preserving draft
      dirtyMemo.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      flushSync();
      const formDialog = target.querySelector<HTMLElement>('div[aria-label="Transaction Form"]')!;
      formDialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '?',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="shortcuts-help-modal"]')).toBeTruthy();
      ledger.closeShortcutsHelp();
      await tick();
      flushSync();
      expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
        'Important unsaved memo',
      );

      // Command Palette uses zero .kbd elements (reserved strictly for ShortcutsHelpModal)
      ledger.openCommandPalette();
      await tick();
      flushSync();
      expect(target.querySelectorAll('.kbd').length).toBe(0);
      ledger.closeCommandPalette();
      await tick();
      flushSync();

      // Triggering New while dirty displays unsaved-draft-guard and keeps current draft intact until confirmed
      target.querySelector<HTMLButtonElement>('[data-testid="new-transaction-btn"]')!.click();
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="unsaved-draft-guard"]')).toBeTruthy();
      expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
        'Important unsaved memo',
      );

      target.querySelector<HTMLButtonElement>('[data-testid="keep-editing-draft"]')!.click();
      flushSync();
      expect(target.querySelector('[data-testid="unsaved-draft-guard"]')).toBeNull();
      expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe(
        'Important unsaved memo',
      );

      // 4. Confirm discard to switch to New Transaction -> CSS Grid progressive row disclosure + Shift+Cmd+Enter 0ms continuous ticket feed
      ledger.openNewTransaction(todayIso());
      flushSync();
      target.querySelector<HTMLButtonElement>('[data-testid="confirm-discard-draft"]')!.click();
      await tick();
      flushSync();

      const row1 = target.querySelector<HTMLElement>('[data-form-posting-row="1"]')!;
      const row2 = target.querySelector<HTMLElement>('[data-form-posting-row="2"]')!;
      expect(row1.dataset.rowExpanded).toBe('true');
      expect(row2.dataset.rowExpanded).toBe('false');

      const payeeInputs = [
        ...target.querySelectorAll<HTMLInputElement>('input[placeholder="Payee"]'),
      ];
      expect(payeeInputs.length).toBe(2);
      payeeInputs[0]!.focus();
      payeeInputs[0]!.value = 'Morning Roasters';
      payeeInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      // ArrowDown from Row 1 Payee jumps directly into Row 2 Payee (still in DOM!) and expands Row 2
      payeeInputs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
      flushSync();
      expect(document.activeElement).toBe(payeeInputs[1]);
      expect(row1.dataset.rowExpanded).toBe('false');
      expect(row2.dataset.rowExpanded).toBe('true');
      expect(
        target.querySelector('[data-testid="posting-collapsed-summary-1"]')?.textContent,
      ).toContain('@Morning Roasters');

      // Fill balanced entry and trigger Shift+Cmd+Enter -> saves, shows torn-slip ghost, and immediately feeds fresh blank ticket
      const beforeTxCount = ledger.summary!.txCount;
      const newMemo = target.querySelector<HTMLInputElement>('#tx-memo')!;
      const acc1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 account"]')!;
      const acc2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 account"]')!;
      const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
      const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;

      newMemo.value = 'Rapid continuous ticket';
      newMemo.dispatchEvent(new Event('input', { bubbles: true }));
      acc1.value = 'Assets:Bank:CMB';
      acc1.dispatchEvent(new Event('input', { bubbles: true }));
      amt1.value = '-18.50';
      amt1.dispatchEvent(new Event('input', { bubbles: true }));
      acc2.value = 'Expenses:Food:Groceries';
      acc2.dispatchEvent(new Event('input', { bubbles: true }));
      amt2.value = '18.50';
      amt2.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      amt2.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();

      expect(ledger.summary!.txCount).toBe(beforeTxCount + 1);
      expect(ledger.activeModal.kind).toBe('transaction');
      expect(target.querySelector('[data-testid="torn-slip-ghost"]')).toBeTruthy();
      expect(target.querySelector<HTMLInputElement>('#tx-memo')?.value).toBe('');
      expect(document.activeElement).toBe(
        target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 account"]'),
      );

      await ledger.undo();

      // 5. Refund mode ignores Shift+Cmd+Enter continuous feed and closes after saving once (never replays sourceTxUpdate)
      ledger.closeModal();
      ledger.openRefundTransaction(existingTx, 0);
      await tick();
      flushSync();
      const refundAmt = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 1 amount"]',
      )!;
      const beforeRefundCount = ledger.summary!.txCount;
      refundAmt.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();
      expect(ledger.summary!.txCount).toBe(beforeRefundCount + 1);
      expect(ledger.activeModal.kind).toBe('none');
      await ledger.undo();
    } finally {
      if (height) Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', height);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
      if (width) Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', width);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientWidth');
      ledger.closeModal();
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('Monthly Ledger Bookshelf: closed spines by default, single-month accordion lazy load, yearly pagination, smart auto-flatten, and unified rising NO.80 PRESS save/save-and-new animations', async () => {
    const height = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientHeight');
    const width = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 640,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1360,
    });

    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await ledger.init();
    await ledger.resetFilter();
    ledger.setRegisterViewPref('books');
    ledger.navigate('transactions');
    await tick();
    flushSync();

    try {
      // 1. Default Transactions opens as closed monthly ledger books with yearly pager and 0 loaded open-month rows
      expect(target.querySelector('[data-testid="register-year-pager"]')).toBeTruthy();
      expect(target.querySelector('[data-archive-year="2026"]')).toBeTruthy();
      expect(target.querySelector('[data-month-spine="2026-11"]')).toBeTruthy();
      expect(target.querySelector('[data-month-spine="2026-10"]')).toBeTruthy();
      expect(target.querySelector('[data-month-spine="2026-09"]')).toBeTruthy();
      expect(target.querySelector('[data-opened-book]')).toBeNull();
      expect(ledger.archiveMonthRows.size).toBe(0);

      // 2. Clicking 2026-10 spine opens ONLY October inline while November remains visible & closed on the left,
      //    and mounts the sticky opened-book track spanning all October day columns
      target.querySelector<HTMLButtonElement>('[data-month-spine="2026-10"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
      await tick();
      flushSync();
      expect(target.querySelector('[data-sticky-book-track="2026-10"]')).toBeTruthy();
      expect(target.querySelector('[data-opened-book="2026-10"]')).toBeTruthy();
      expect(target.querySelector('[data-day-group^="2026-10"]')).toBeTruthy();
      expect(target.querySelector('[data-month-spine="2026-11"]')).toBeTruthy();
      expect(ledger.archiveMonthRows.size).toBeGreaterThan(0);

      // Clicking 2026-11 spine folds 2026-10 and opens ONLY 2026-11 (single open month accordion)
      target.querySelector<HTMLButtonElement>('[data-month-spine="2026-11"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
      await tick();
      flushSync();
      expect(target.querySelector('[data-opened-book="2026-11"]')).toBeTruthy();
      expect(target.querySelector('[data-opened-book="2026-10"]')).toBeNull();
      expect(target.querySelector('[data-day-group^="2026-11"]')).toBeTruthy();

      // Clicking the open book cover folds it closed and releases loaded month rows
      target.querySelector<HTMLButtonElement>('[data-testid="close-opened-book"]')!.click();
      await tick();
      flushSync();
      expect(target.querySelector('[data-opened-book]')).toBeNull();
      expect(target.querySelector('[data-month-spine="2026-11"]')).toBeTruthy();
      expect(target.querySelector('[data-month-spine="2026-10"]')).toBeTruthy();
      expect(ledger.archiveMonthRows.size).toBe(0);

      // 3. Filtering a specific Project auto-flattens into Day Columns with quiet override pill
      await ledger.setFilter({ project: 'Tokyo Autumn Trip' });
      await tick();
      flushSync();
      const autoPill = target.querySelector<HTMLButtonElement>('[data-testid="auto-flatten-pill"]');
      expect(autoPill).toBeTruthy();
      expect(target.querySelector('[data-month-spine]')).toBeNull();
      expect(target.querySelector('[data-day-group]')).toBeTruthy();

      // Clicking "View books" overrides back into Bookshelf mode for the filtered result
      autoPill!.click();
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="auto-flatten-pill"]')).toBeNull();
      expect(target.querySelector('[data-month-spine="2026-10"]')).toBeTruthy();

      // Clear filter back to full Bookshelf
      await ledger.resetFilter();
      await tick();
      flushSync();

      // 4. Unified bottom-right rising NO.80 PRESS: targets closed book spine, Save & New feeds next slip, Save retracts printer
      ledger.openNewTransaction('2026-10-15');
      await tick();
      flushSync();
      const receiptBefore = target.querySelector<HTMLElement>(
        '[data-testid="pos-rising-receipt"]',
      )!;
      expect(receiptBefore.dataset.feedSeq).toBe('0');
      expect(
        target.querySelector('[data-month-spine="2026-10"][data-spine-target="true"]'),
      ).toBeTruthy();

      const memoEl = target.querySelector<HTMLInputElement>('#tx-memo')!;
      const acc1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 account"]')!;
      const acc2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 account"]')!;
      const amt1 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
      const amt2 = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;

      memoEl.value = 'Bookshelf Save & New slip';
      memoEl.dispatchEvent(new Event('input', { bubbles: true }));
      acc1.value = 'Assets:Bank:CMB';
      acc1.dispatchEvent(new Event('input', { bubbles: true }));
      amt1.value = '-42.00';
      amt1.dispatchEvent(new Event('input', { bubbles: true }));
      acc2.value = 'Expenses:Food:Groceries';
      acc2.dispatchEvent(new Event('input', { bubbles: true }));
      amt2.value = '42.00';
      amt2.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      const saveAndNewBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Save & New'),
      )!;
      saveAndNewBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();

      expect(ledger.activeModal.kind).toBe('transaction');
      expect(
        target.querySelector<HTMLElement>('[data-testid="pos-rising-receipt"]')?.dataset.feedSeq,
      ).toBe('1');
      expect(target.querySelector('[data-testid="torn-slip-ghost"]')).toBeTruthy();
      expect(
        target.querySelector('[data-month-spine="2026-10"][data-spine-landed="true"]'),
      ).toBeTruthy();
      expect(target.querySelector('[data-testid="spine-landed-badge"]')).toBeTruthy();

      // Now normal Save tears off, closes printer immediately, and shows retracting bezel ghost
      const memoEl2 = target.querySelector<HTMLInputElement>('#tx-memo')!;
      const acc1b = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 1 account"]',
      )!;
      const acc2b = target.querySelector<HTMLInputElement>(
        'input[aria-label="Posting 2 account"]',
      )!;
      const amt1b = target.querySelector<HTMLInputElement>('input[aria-label="Posting 1 amount"]')!;
      const amt2b = target.querySelector<HTMLInputElement>('input[aria-label="Posting 2 amount"]')!;

      memoEl2.value = 'Bookshelf normal Save slip';
      memoEl2.dispatchEvent(new Event('input', { bubbles: true }));
      acc1b.value = 'Assets:Bank:CMB';
      acc1b.dispatchEvent(new Event('input', { bubbles: true }));
      amt1b.value = '-19.00';
      amt1b.dispatchEvent(new Event('input', { bubbles: true }));
      acc2b.value = 'Expenses:Food:Groceries';
      acc2b.dispatchEvent(new Event('input', { bubbles: true }));
      amt2b.value = '19.00';
      amt2b.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      const saveBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Save Transaction'),
      )!;
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();

      expect(ledger.activeModal.kind).toBe('none');
      expect(target.querySelector('[data-testid="pos-printer-dock"]')).toBeNull();
      expect(target.querySelector('[data-testid="pos-printer-retract"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="torn-slip-ghost"]')).toBeTruthy();

      await ledger.undo();
      await ledger.undo();
    } finally {
      if (height) Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', height);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
      if (width) Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', width);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientWidth');
      ledger.closeModal();
      ledger.closeArchiveMonth();
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('Review regressions (P1 #1, P2 #7, P2 #8, P2 #9, edit landing badge): 1,200-entry busy day stays at 1 request & 60 mounted cards before scroll, printer clears pinned preview, open error retries, and Books button overrides auto-flatten', async () => {
    await ledger.init();
    const sampleTx = await firstRegisterTransaction();

    // Generate 1,200 entries all on a single busy date (2026-11-15)
    const busyRows: RegisterRowDto[] = Array.from({ length: 1200 }, (_, i) => ({
      kind: 'transaction',
      transaction: {
        ...sampleTx,
        id: 880000 + i,
        date: '2026-11-15',
        memo: `Busy-${i}`,
      },
      balanceAssertion: null,
    }));

    const origQueryRegister = ledger.api.queryRegister.bind(ledger.api);
    const origArchiveIndex = ledger.api.getRegisterArchiveIndex?.bind(ledger.api);
    let busyMode = true;
    let failFirstMonthRead = false;
    let monthQueryCalls = 0;

    ledger.api.getRegisterArchiveIndex = async (req) => {
      if (!busyMode && origArchiveIndex) return origArchiveIndex(req);
      return {
        snapshotVersion: 1,
        totalCount: busyRows.length,
        years: [2026],
        months: [
          {
            year: 2026,
            month: 11,
            yearMonth: '2026-11',
            txCount: busyRows.length,
            balanceCount: 0,
            dayCount: 1,
            pendingCount: 0,
            failedAssertionCount: 0,
          },
        ],
      };
    };
    ledger.api.queryRegister = async (req) => {
      if (!busyMode) return origQueryRegister(req);
      monthQueryCalls++;
      if (failFirstMonthRead) {
        throw new Error('Synthetic month read error');
      }
      return {
        snapshotVersion: 1,
        totalCount: busyRows.length,
        offset: req.offset,
        rows: busyRows.slice(req.offset, req.offset + req.limit),
      };
    };

    const height = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientHeight');
    const width = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 680,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 1280,
    });

    try {
      await ledger.setRegisterViewPref('books');
      await ledger.navigate('transactions');
      await ledger.refreshArchiveState(false);

      const target = mountTarget();
      mountedApps.push(mount(VirtualRegister, { target }));
      flushSync();
      await tick();

      // P2 #8: Failed first month open renders error card with Retry & Fold buttons
      failFirstMonthRead = true;
      monthQueryCalls = 0;
      target.querySelector<HTMLButtonElement>('[data-month-spine="2026-11"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="opened-book-error"]')).toBeTruthy();
      expect(target.querySelector('[data-testid="opened-book-error"]')?.textContent).toContain(
        'Synthetic month read error',
      );

      // P1 #1: Retry succeeds on 1,200-entry single day -> EXACTLY 1 request & <= 60 mounted cards before scroll!
      failFirstMonthRead = false;
      monthQueryCalls = 0;
      target.querySelector<HTMLButtonElement>('[data-testid="opened-book-retry"]')!.click();
      await new Promise((r) => setTimeout(r, 30));
      await tick();
      flushSync();

      expect(monthQueryCalls).toBe(1);
      const mountedCardsBeforeScroll = target.querySelectorAll('[data-tx-card]').length;
      expect(mountedCardsBeforeScroll).toBe(60);

      // Clicking day-col-load-more reveals next 60 cached cards without firing another backend request
      const loadMoreBtn = target.querySelector<HTMLButtonElement>(
        '[data-testid="day-col-load-more"]',
      )!;
      expect(loadMoreBtn).toBeTruthy();
      loadMoreBtn.click();
      await tick();
      flushSync();
      expect(target.querySelectorAll('[data-tx-card]').length).toBe(120);
      expect(monthQueryCalls).toBe(1);

      // Fold book closed and test update landing badge ('✓' instead of '+1')
      target.querySelector<HTMLButtonElement>('[data-testid="close-opened-book"]')!.click();
      await tick();
      flushSync();
      ledger.markJustPasted('2026-11-15', 'Edited memo', sampleTx.id, { mutationKind: 'update' });
      await tick();
      flushSync();
      expect(target.querySelector('[data-testid="spine-landed-badge"]')?.textContent?.trim()).toBe(
        '✓',
      );

      // P2 #7: Out-of-filter preview floats directly to the left of centered NO.80 PRESS (at 1280px, Standard 324px -> left: 88px, zero overlap with 428..852 printer)
      ledger.openNewTransaction('2028-04-01');
      ledger.setDraftSync(
        '2028-04-01',
        null,
        ledger.activeModal.kind === 'transaction' ? ledger.activeModal.seq : undefined,
        true,
      );
      await tick();
      flushSync();
      const previewLane = target.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview-lane"]',
      );
      expect(previewLane).toBeTruthy();
      expect(previewLane?.dataset.layoutMode).toBe('left-of-center-printer');
      expect(previewLane?.style.left).toBe('88px');
      expect(ledger.printerHorizontalShiftPx).toBe(0);
      ledger.closeModal();

      // P2 #9: Switch back to real demo backend; under narrow auto-flattened filter, clicking Books button directly restores Bookshelf!
      busyMode = false;
      await ledger.setFilter({ project: 'Tokyo Autumn Trip' });
      await tick();
      flushSync();
      expect(ledger.isArchiveAutoFlattened).toBe(true);
      expect(ledger.effectiveRegisterViewMode).toBe('days');
      target.querySelector<HTMLButtonElement>('[data-view-mode="books"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
      await tick();
      flushSync();
      expect(ledger.effectiveRegisterViewMode).toBe('books');
      expect(target.querySelector('[data-month-spine="2026-10"]')).toBeTruthy();
    } finally {
      ledger.api.queryRegister = origQueryRegister;
      if (origArchiveIndex) ledger.api.getRegisterArchiveIndex = origArchiveIndex;
      if (height) Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', height);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
      if (width) Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', width);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientWidth');
      ledger.closeModal();
      ledger.closeArchiveMonth();
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('TopNav renders Analytics tab, G R chord opens AnalyticsPage, sub-tabs switch cleanly, and Dashboard FX row expands FxHistoryChart', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    flushSync();
    await tick();

    // 1. TopNav renders the 4th Analytics ear-tab
    const navAnalytics = target.querySelector<HTMLButtonElement>('[data-testid="nav-analytics"]')!;
    expect(navAnalytics).toBeTruthy();
    expect(navAnalytics.textContent).toContain('Analytics');

    // 2. Dashboard FX Quote Tape row click expands inline FxHistoryChart drawer
    const usdRow = target.querySelector<HTMLElement>('[data-testid="fx-quote-row-USD"]')!;
    expect(usdRow).toBeTruthy();
    expect(target.querySelector('[data-testid="fx-history-drawer-USD"]')).toBeNull();

    usdRow.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();

    expect(target.querySelector('[data-testid="fx-history-drawer-USD"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="fx-history-chart-USD"]')).toBeTruthy();

    // Clicking again collapses the inline drawer
    usdRow.click();
    await tick();
    flushSync();
    expect(target.querySelector('[data-testid="fx-history-drawer-USD"]')).toBeNull();

    // 3. Pressing G then R chord navigates to AnalyticsPage (Cashflow sub-tab by default)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    await tick();
    flushSync();

    expect(ledger.activePage).toBe('analytics');
    expect(target.querySelector('[data-testid="analytics-page"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="analytics-cashflow-tab"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="sankey-chart-svg"]')).toBeTruthy();

    // 4. Switching sub-tabs mounts Breakdown, Net Worth, and Activity & Projects views
    target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-breakdown"]')!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    expect(target.querySelector('[data-testid="analytics-breakdown-tab"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="treemap-chart-svg"]')).toBeTruthy();

    target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-networth"]')!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    expect(target.querySelector('[data-testid="analytics-networth-tab"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="networth-stacked-svg"]')).toBeTruthy();

    target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-activity"]')!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    expect(target.querySelector('[data-testid="analytics-activity-tab"]')).toBeTruthy();
    expect(target.querySelector('[data-testid="calendar-heatmap-svg"]')).toBeTruthy();
  });

  test('AccountChartBand supports keyboard focus tooltip inspection and renders zero-value flow bars with 0 height', async () => {
    const flowMetrics: AccountPeriodMetrics = {
      primaryCurrency: 'CNY',
      postingCount: 2,
      txCount: 2,
      inflowByCurrency: [{ currency: 'CNY', amount: '500.00' }],
      outflowByCurrency: [],
      netByCurrency: [{ currency: 'CNY', amount: '500.00' }],
      refundByCurrency: [],
      topPayees: [],
      stepPoints: [],
      monthlyBars: [
        { month: '2026-10', value: 0, formatted: '0.00' },
        { month: '2026-11', value: 500, formatted: '500.00' },
      ],
      monthlyAvg: 250,
      monthlyAvgFormatted: '250.00',
    };

    const flowTarget = mountTarget();
    mountedApps.push(
      mount(AccountChartBand, {
        target: flowTarget,
        props: {
          isFlow: true,
          rootType: 'expenses',
          metrics: flowMetrics,
          onHide: () => {},
        },
      }),
    );
    flushSync();
    await tick();

    const zeroBarGroup = flowTarget.querySelector<SVGGElement>(
      '[data-account-flow-bar="2026-10"]',
    )!;
    expect(zeroBarGroup).toBeTruthy();
    expect(zeroBarGroup.getAttribute('role')).toBe('group');
    expect(zeroBarGroup.getAttribute('tabindex')).toBe('0');
    const zeroVisibleRect = zeroBarGroup.querySelector('rect[rx="0"]')!;
    expect(Number(zeroVisibleRect.getAttribute('height'))).toBe(0);

    // Keyboard focus opens ChartTooltip, blur closes it
    zeroBarGroup.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    await new Promise((r) => setTimeout(r, 10));
    await tick();
    const flowTip = document.body.querySelector<HTMLElement>('[data-testid="chart-tooltip"]')!;
    expect(flowTip).toBeTruthy();
    expect(flowTip.textContent).toContain('2026-10');
    expect(flowTip.textContent).toContain('0.00 CNY');

    zeroBarGroup.dispatchEvent(new FocusEvent('blur'));
    flushSync();
    expect(document.body.querySelector('[data-testid="chart-tooltip"]')).toBeNull();

    // Step-balance mode keyboard focus opens ChartTooltip with EOD assertion row
    const stepMetrics: AccountPeriodMetrics = {
      primaryCurrency: 'CNY',
      postingCount: 2,
      txCount: 2,
      inflowByCurrency: [],
      outflowByCurrency: [],
      netByCurrency: [],
      refundByCurrency: [],
      topPayees: [],
      stepPoints: [
        { date: '2026-10-01', value: 1000, formatted: '1,000.00', assertion: null },
        { date: '2026-10-31', value: 1500, formatted: '1,500.00', assertion: 'pass' },
      ],
      monthlyBars: [],
      monthlyAvg: 0,
      monthlyAvgFormatted: '0',
    };

    const stepTarget = mountTarget();
    mountedApps.push(
      mount(AccountChartBand, {
        target: stepTarget,
        props: {
          isFlow: false,
          rootType: 'assets',
          metrics: stepMetrics,
          onHide: () => {},
        },
      }),
    );
    flushSync();
    await tick();

    const stepPoint = stepTarget.querySelector<SVGGElement>(
      '[data-account-step-point="2026-10-31"]',
    )!;
    expect(stepPoint.getAttribute('role')).toBe('group');
    expect(stepPoint.getAttribute('tabindex')).toBe('0');
    stepPoint.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    await new Promise((r) => setTimeout(r, 10));
    await tick();

    const stepTip = document.body.querySelector<HTMLElement>('[data-testid="chart-tooltip"]')!;
    expect(stepTip).toBeTruthy();
    expect(stepTip.textContent).toContain('2026-10-31');
    expect(stepTip.textContent).toContain('VERIFIED PASS');
  });

  test('Dashboard Zone 2 range 6M|1Y|ALL, + Rate toggle, Net Worth focus, Analytics -> and Treemap -> links work cleanly', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const target = mountTarget();
    mountedApps.push(mount(DashboardPage, { target }));
    flushSync();
    await tick();

    // Range switcher 6M | 1Y | ALL
    const btn1Y = target.querySelector<HTMLButtonElement>('[data-testid="dashboard-range-1Y"]')!;
    btn1Y.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.dashboardRangeMonths).toBe(12);
    expect(btn1Y.getAttribute('aria-pressed')).toBe('true');

    const btnAll = target.querySelector<HTMLButtonElement>('[data-testid="dashboard-range-ALL"]')!;
    btnAll.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.dashboardRangeMonths).toBe(60);

    // + Rate toggle
    const rateBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="dashboard-rate-toggle"]',
    )!;
    expect(rateBtn.getAttribute('aria-pressed')).toBe('false');
    rateBtn.click();
    flushSync();
    expect(rateBtn.getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('Save %');

    // Switch to Net Worth chart mode & focus a point
    const nwBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Net Worth',
    )!;
    nwBtn.click();
    flushSync();
    const nwPoints = target.querySelectorAll<SVGGElement>('[aria-label^="Net worth for "]');
    expect(nwPoints.length).toBeGreaterThan(0);
    nwPoints[0]!.dispatchEvent(new FocusEvent('focus'));
    flushSync();
    expect(target.textContent).toContain(
      nwPoints[0]!.getAttribute('aria-label')!.replace('Net worth for ', ''),
    );

    // Analytics -> opens Analytics on matching networth tab
    target.querySelector<HTMLButtonElement>('[data-testid="dashboard-analytics-link"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(ledger.activePage).toBe('analytics');
    expect(ledger.analyticsTab).toBe('networth');

    // Treemap -> opens Analytics on breakdown tab
    await ledger.navigate('dashboard');
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-testid="dashboard-treemap-link"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(ledger.activePage).toBe('analytics');
    expect(ledger.analyticsTab).toBe('breakdown');
  });

  test('Analytics sub-tabs support depth/range/root/group/dimension/horizon controls, role="group" ARIA, and matching SVG legend swatches', async () => {
    await ledger.init();
    await ledger.resetFilter();

    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await ledger.openAnalytics('cashflow');
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();

    // 1. Cashflow controls: sankey-depth-* and cashflow-range-*
    const depthGroup = target.querySelector('[aria-label="Sankey account depth"]')!;
    expect(depthGroup.getAttribute('role')).toBe('group');
    target.querySelector<HTMLButtonElement>('[data-testid="sankey-depth-3"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.analyticsSankeyDepth).toBe(3);

    const cfWindowGroup = target.querySelector('[aria-label="Cashflow window"]')!;
    expect(cfWindowGroup.getAttribute('role')).toBe('group');
    target.querySelector<HTMLButtonElement>('[data-testid="cashflow-range-1Y"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.analyticsCashflowMonths).toBe(12);

    // 2. Breakdown controls: breakdown-root-*
    target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-breakdown"]')!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-testid="breakdown-root-assets"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.analyticsBreakdownRoot).toBe('assets');

    // 3. Net Worth controls + inline SVG legend swatches + ownerMode owner group
    const origSummary = ledger.summary;
    try {
      ledger.summary = { ...ledger.summary!, ownerMode: true };
      target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-networth"]')!.click();
      await new Promise((r) => setTimeout(r, 25));
      await tick();
      flushSync();

      expect(target.querySelector('[aria-label="Group net worth by"]')?.getAttribute('role')).toBe(
        'group',
      );
      expect(target.querySelector('[data-testid="networth-group-owner"]')).toBeTruthy();
      target.querySelector<HTMLButtonElement>('[data-testid="networth-group-currency"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
      await tick();
      flushSync();
      expect(ledger.analyticsNetWorthGroupBy).toBe('currency');

      const nwLegend = target.querySelector('[data-testid="networth-series-legend"]')!;
      expect(nwLegend.querySelectorAll('svg[width="9"][height="9"]').length).toBeGreaterThan(0);
    } finally {
      ledger.summary = origSummary;
    }

    // 4. Activity & Projects controls + Upcoming Commitments SVG legend swatches
    target.querySelector<HTMLButtonElement>('[data-testid="analytics-tab-activity"]')!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();

    expect(
      target.querySelector('[aria-label="Activity breakdown dimension"]')?.getAttribute('role'),
    ).toBe('group');
    expect(
      target.querySelector('[aria-label="Upcoming runway horizon"]')?.getAttribute('role'),
    ).toBe('group');

    target.querySelector<HTMLButtonElement>('[data-testid="activity-dim-tag"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.analyticsActivityDimension).toBe('tag');

    target.querySelector<HTMLButtonElement>('[data-testid="upcoming-months-12"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    await tick();
    flushSync();
    expect(ledger.analyticsUpcomingMonths).toBe(12);

    const upcomingLegend = target.querySelector('[data-testid="upcoming-legend"]')!;
    expect(upcomingLegend.querySelectorAll('svg[width="10"][height="10"]').length).toBe(2);
  });

  test('CommandPaletteModal Go to Analytics and ShortcutsHelpModal G R parity', async () => {
    await ledger.init();
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    flushSync();
    await tick();

    // ShortcutsHelpModal displays G R -> Go to Analytics
    ledger.openShortcutsHelp();
    flushSync();
    const helpModal = target.querySelector('[data-testid="shortcuts-help-modal"]')!;
    expect(helpModal.textContent).toContain('Go to Analytics');
    expect(helpModal.textContent).toContain('G');
    expect(helpModal.textContent).toContain('R');
    ledger.closeShortcutsHelp(false);
    flushSync();

    // CommandPaletteModal executes Go to Analytics
    ledger.openCommandPalette();
    flushSync();
    const paletteBtns = [
      ...target.querySelectorAll<HTMLButtonElement>('div[aria-label="Command Palette"] button'),
    ];
    const goAnalyticsBtn = paletteBtns.find((b) => b.textContent?.includes('Go to Analytics'))!;
    expect(goAnalyticsBtn).toBeTruthy();
    expect(goAnalyticsBtn.textContent).toContain('G R');
    goAnalyticsBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    expect(ledger.activePage).toBe('analytics');
  });

  test('Centered NO.80 PRESS responsive tiers: wide dead-center with day on left (1440px), medium minimal nudge (1024px), and narrow full-day center fallback (720px)', async () => {
    window.localStorage?.removeItem('ledger-register-col-density');
    let mockClientWidth = 1440;
    const height = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientHeight');
    const width = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 720,
    });
    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => mockClientWidth,
    });

    try {
      await ledger.init();
      await ledger.setRegisterViewPref('days');
      await ledger.navigate('transactions');
      await ledger.resetFilter();

      // 1. Wide (1440px): printer dead-center (shift=0), out-of-filter day preview (324px) sits at left=168px (flush left of 508..932 printer)
      const tWide = mountTarget();
      const wideInst = mount(App, { target: tWide });
      mountedApps.push(wideInst);
      ledger.openNewTransaction('2028-04-01');
      await tick();
      flushSync();
      expect(
        tWide.querySelector<HTMLElement>('[data-testid="pos-printer-dock"]')?.dataset.dockMode,
      ).toBe('center');
      expect(
        tWide.querySelector<HTMLElement>('[data-testid="pos-printer-shift-shell"]')?.dataset
          .printerShift,
      ).toBe('0');
      const widePreview = tWide.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview-lane"]',
      )!;
      expect(widePreview.dataset.layoutMode).toBe('left-of-center-printer');
      expect(widePreview.style.left).toBe('168px');
      await unmount(wideInst);
      mountedApps.pop();

      // 2. Medium (1024px): minimal +38px nudge keeps full 324px day unobstructed at left=12px (12..336) beside 352..748 printer
      mockClientWidth = 1024;
      const tMed = mountTarget();
      const medInst = mount(App, { target: tMed });
      mountedApps.push(medInst);
      await tick();
      flushSync();
      expect(
        tMed.querySelector<HTMLElement>('[data-testid="pos-printer-shift-shell"]')?.dataset
          .printerShift,
      ).toBe('38');
      const medPreview = tMed.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview-lane"]',
      )!;
      expect(medPreview.dataset.layoutMode).toBe('paired-center');
      expect(medPreview.style.left).toBe('12px');
      await unmount(medInst);
      mountedApps.pop();

      // 3. Narrow half-screen (720px): printer dead-center (shift=0), full 324px day centers horizontally at left=198px (198..522)
      mockClientWidth = 720;
      const tNarrow = mountTarget();
      const narrowInst = mount(App, { target: tNarrow });
      mountedApps.push(narrowInst);
      await tick();
      flushSync();
      expect(
        tNarrow.querySelector<HTMLElement>('[data-testid="pos-printer-shift-shell"]')?.dataset
          .printerShift,
      ).toBe('0');
      const narrowPreview = tNarrow.querySelector<HTMLElement>(
        '[data-testid="out-of-filter-folio-preview-lane"]',
      )!;
      expect(narrowPreview.dataset.layoutMode).toBe('center-overlap');
      expect(narrowPreview.style.left).toBe('198px');
    } finally {
      if (height) Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', height);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
      if (width) Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', width);
      else Reflect.deleteProperty(HTMLDivElement.prototype, 'clientWidth');
      ledger.closeModal();
      await ledger.resetFilter();
      await ledger.navigate('dashboard');
    }
  });

  test('Dashboard wraps multi-currency native breakdown without truncation and renders clipped Upcoming Expenses with partial FX stamps, accurate expansion, and filter-preserving drill-down', async () => {
    await ledger.init();
    await ledger.navigate('dashboard');

    // Add 14 future expenses (13 CNY + 1 unpriced XYZ -> partial FX, 12 loaded, 5 visible, +7 more)
    const baseDate = ledger.asOfDate;
    const [y, m, d] = baseDate.split('-').map(Number);
    const addDays = (delta: number) => {
      const dt = new Date(Date.UTC(y!, m! - 1, d! + delta));
      return dt.toISOString().slice(0, 10);
    };

    const futureEntries = [
      { days: 2, memo: 'Fiber broadband', amount: '199.00', currency: 'CNY', link: 'rep-isp' },
      { days: 5, memo: 'Mac Studio #3/12', amount: '1250.00', currency: 'CNY', link: 'inst-mac' },
      { days: 8, memo: 'Unpriced SaaS', amount: '10.00', currency: 'XYZ', link: null },
      ...Array.from({ length: 11 }, (_, idx) => ({
        days: 10 + idx * 3,
        memo: `Scheduled bill #${idx + 4}`,
        amount: '100.00',
        currency: 'CNY',
        link: idx % 2 === 0 ? 'rep-util' : null,
      })),
    ];

    for (const entry of futureEntries) {
      await ledger.saveTransaction({
        id: null,
        date: addDays(entry.days),
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: entry.memo,
        postings: [
          {
            account: 'Expenses:Tech:Cloud',
            amount: entry.amount,
            currency: entry.currency,
            payee: entry.memo,
            tags: [],
            links: entry.link ? [entry.link] : [],
            memo: null,
          },
          {
            account: entry.currency === 'XYZ' ? 'Assets:Wallet:Cash' : 'Assets:Bank:CMB',
            amount: `-${entry.amount}`,
            currency: entry.currency,
            payee: entry.memo,
            tags: [],
            links: [],
            memo: null,
          },
        ],
      });
    }

    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    flushSync();
    await tick();

    // 1. Multi-currency native breakdown uses flex-wrap instead of single-line truncate
    const nativeEl = target.querySelector<HTMLElement>(
      '[data-testid="dashboard-hero-native-breakdown"]',
    );
    expect(nativeEl).toBeTruthy();
    expect(nativeEl!.className).toContain('flex-wrap');
    expect(nativeEl!.className).not.toContain('truncate');
    expect(nativeEl!.textContent).toContain('CNY');
    expect(nativeEl!.textContent).toContain('USD');

    // 2. Clipped Upcoming Expenses memo slip, partial FX valuation stamp, & unified Audit Stamps alert badge
    const board = target.querySelector<HTMLElement>('[data-testid="upcoming-expenses-board"]');
    expect(board).toBeTruthy();
    const note = target.querySelector<HTMLElement>('[data-testid="upcoming-expenses-note"]');
    expect(note).toBeTruthy();
    expect(target.querySelector('[data-testid="upcoming-paperclip"]')).toBeTruthy();
    expect(
      target.querySelector('[data-testid="upcoming-valuation-stamp"]')?.textContent?.trim(),
    ).toBe('PARTIAL');
    expect(target.querySelector('[data-testid="upcoming-missing-fx"]')?.textContent).toContain(
      'Excluding unpriced: XYZ',
    );
    expect(note!.textContent).toContain('Fiber broadband');
    expect(note!.textContent).toContain('Mac Studio #3/12');
    expect(note!.textContent).not.toContain('Scheduled bill #12');

    const auditCard = target.querySelector<HTMLElement>('[data-testid="dashboard-audit-stamps"]');
    expect(auditCard).toBeTruthy();
    expect(auditCard!.className).toContain('bg-slip');
    expect(target.querySelector('[data-testid="audit-alert-badge"]')).toBeTruthy();

    // 3. Expansion count matches loaded hidden items (+7 more, not +9 more), and expanded shows "12 of 14" + Monthly runway
    const toggleBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="upcoming-toggle-more"]',
    );
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn!.textContent?.trim()).toBe('+7 more');
    toggleBtn!.click();
    flushSync();
    await tick();
    expect(target.querySelectorAll('[data-testid="upcoming-expenses-list"] button').length).toBe(
      12,
    );
    expect(
      target.querySelector('[data-testid="upcoming-loaded-summary"]')?.textContent?.trim(),
    ).toBe('12 of 14');
    expect(
      target.querySelector('[data-testid="upcoming-monthly-runway-link"]')?.textContent,
    ).toContain('Monthly runway');

    // 4. Clicking an upcoming item while filtered preserves active slice predicates
    await ledger.setFilter({ payee: 'Fiber broadband' });
    flushSync();
    await tick();
    const firstItemBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="upcoming-expenses-list"] button',
    );
    expect(firstItemBtn).toBeTruthy();
    firstItemBtn!.click();
    await new Promise((r) => setTimeout(r, 25));
    await tick();
    flushSync();
    expect(ledger.activePage).toBe('transactions');
    expect(ledger.filter.dateFrom).toBe(addDays(2));
    expect(ledger.filter.dateTo).toBe(addDays(2));
    expect(ledger.filter.payee).toBe('Fiber broadband');
    await ledger.resetFilter();
  });
});
