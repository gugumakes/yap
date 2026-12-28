import { afterEach, describe, expect, test } from 'bun:test';
import { flushSync, mount, tick, unmount } from 'svelte';
import { DemoLedgerBackend } from '../../api/mockBackend';
import type {
  BudgetCashActivityRequest,
  BudgetCashFlowRequest,
  BudgetOverviewDto,
  LedgerApi,
} from '../../api/types';
import App from '../../App.svelte';
import { todayIso } from '../../lib/date';
import { addWireDecimals, isZeroWire, negWireDecimal, subWireDecimals } from '../../lib/decimal';
import { LedgerStore, ledger } from '../../state/ledger.svelte';
import BudgetsPage from './BudgetsPage.svelte';
import EnvelopeActivity from './EnvelopeActivity.svelte';
import { groupActivityRows } from './budgetSeries';

const mountedApps: Record<string, unknown>[] = [];

function mountTarget(): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await tick();
    await new Promise((r) => setTimeout(r, 0));
  }
  flushSync();
}

function openEnvelope(target: HTMLElement, id: number) {
  target.querySelector<HTMLButtonElement>(`[data-testid="envelope-row-${id}"]`)!.click();
  flushSync();
  expect(target.querySelector('[data-testid="envelope-detail"]')).toBeTruthy();
}

// The chart mounts when both activity and projections arrive, which can
// take a different number of event-loop turns on each run.
async function envelopePlot(target: HTMLElement) {
  const plot = () =>
    target.querySelector<HTMLElement>('[data-testid="envelope-detail"] [role="slider"]');
  const deadline = performance.now() + 2000;
  while (!plot() && performance.now() < deadline) await flushAsync(1);
  expect(plot()).toBeTruthy();
  return plot()!;
}

function backToEnvelopes(target: HTMLElement) {
  target.querySelector<HTMLButtonElement>('[data-testid="envelope-back"]')!.click();
  flushSync();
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
  ledger.budgetModalOpen = false;
  ledger.selectedBudgetProject = null;
  ledger.selectedBudgetCurrency = null;
  ledger.activePage = 'dashboard';
  while ((await ledger.api.getWorkspaceSummary()).canUndo) {
    await ledger.api.undoLastAction();
  }
  await ledger.refreshAll();
  document.body.innerHTML = '';
});

describe('BudgetsPage & Zero-Based Project Lifecycle Svelte 5 UI tests', () => {
  test('navigates via G B shortcut, switches between General and Project scopes, and drills Activity into Transactions', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await flushAsync();

    // Press G then B go-chord shortcut to navigate to Budgets
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
    await flushAsync();

    expect(ledger.activePage).toBe('budgets');
    const budgetsPage = target.querySelector('[data-testid="budgets-page"]');
    expect(budgetsPage).toBeTruthy();

    // General scope is active by default and displays seeded General envelopes
    expect(ledger.selectedBudgetProject).toBeNull();
    expect(target.textContent).toContain('Housing & Rent');
    expect(target.textContent).toContain('Emergency Reserve');

    // Switch to active project "Home Renovation 2026"
    const projBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="scope-project-Home Renovation 2026"]',
    );
    expect(projBtn).toBeTruthy();
    projBtn!.click();
    flushSync();

    expect(ledger.selectedBudgetProject).toBe('Home Renovation 2026');
    const projHeader = target.querySelector('[data-testid="project-budget-header"]');
    expect(projHeader).toBeTruthy();
    expect(projHeader?.textContent).toContain('Home Renovation 2026');
    expect(projBtn!.getAttribute('aria-expanded')).toBe('false');
    projBtn!.click();
    flushSync();
    expect(target.textContent).toContain('Materials & Furnishings');
    openEnvelope(target, 2026090180000201);

    const tabs = () =>
      target.querySelectorAll<HTMLButtonElement>('[data-testid="envelope-detail"] .tabs button');
    tabs()[2]!.click();
    flushSync();
    // Click Activity link on Materials & Furnishings (id 2026090180000201) to drill into Transactions
    const activityBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="envelope-activity-2026090180000201"]',
    )!;
    activityBtn.click();
    await flushAsync();

    expect(ledger.activePage).toBe('transactions');
    expect(ledger.filter.project).toBe('Home Renovation 2026');
    expect(ledger.filter.accountPrefix).toBe('Expenses:Home:Supplies');

    await ledger.goBack();
    await flushAsync();
    expect(tabs()[2]!.getAttribute('aria-pressed')).toBe('true');
    expect(ledger.selectedBudgetProject).toBe('Home Renovation 2026');
    backToEnvelopes(target);

    // Switch back to General via nav-budgets and scope-general
    target.querySelector<HTMLButtonElement>('[data-testid="nav-budgets"]')!.click();
    await flushAsync();
    target.querySelector<HTMLButtonElement>('[data-testid="scope-general"]')!.click();
    flushSync();
    expect(ledger.selectedBudgetProject).toBeNull();
  });

  test('Activity shows the journal and matching posting details while retaining the envelope amount', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await flushAsync();
    await ledger.navigate('budgets');
    await ledger.setBudgetAsOfDate('2026-11-30');
    await flushAsync();
    const project = target.querySelector<HTMLButtonElement>(
      '[data-testid="scope-project-Home Renovation 2026"]',
    )!;
    project.click();
    flushSync();
    if (project.getAttribute('aria-expanded') === 'false') project.click();
    flushSync();
    openEnvelope(target, 2026090180000201);
    await flushAsync();
    const records = target.querySelector('[data-testid="envelope-records"]')!;
    records.querySelectorAll<HTMLButtonElement>('.tabs button')[1]!.click();
    await flushAsync();

    const row = records.querySelector('[data-transaction-id="2026112266800309"]')!;
    expect(row.textContent).toContain('@CraftWood Studio');
    expect(row.textContent).toContain('Custom walnut shelving installation');
    expect(row.textContent).toContain('Walnut boards');
    expect(row.textContent).toContain('#materials');
    expect(row.textContent).toContain('#shared/family');
    expect(row.textContent).not.toContain('Home Renovation 2026');
    expect(records.querySelectorAll('thead th')).toHaveLength(6);
    expect(row.querySelectorAll('td')).toHaveLength(6);
    expect(records.querySelector('[data-activity-posting]')).toBeNull();
    expect(row.textContent).toContain('4,650.00');
    expect(row.textContent).not.toContain('Freight delivery');
    expect(row.querySelector('[data-paid-from-account="Liabilities:Card:CMB"]')).toBeTruthy();
    const toggle = row.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    toggle.click();
    flushSync();
    expect(records.querySelector('[data-testid="balanced-journal-drawer"]')).toBeTruthy();
    toggle.click();
    flushSync();
    expect(records.querySelector('[data-testid="balanced-journal-drawer"]')).toBeNull();
    await ledger.setBudgetAsOfDate(todayIso());
  });

  test('Activity groups matching postings and counts a posting funded in parts only once', async () => {
    const target = mountTarget();
    const date = '2026-11-22';
    const base = {
      date,
      transactionId: 2026112266800309,
      series: 0 as const,
      paidFrom: 'Liabilities:Card:CMB',
      name: 'Expenses:Home:Supplies',
      expenseIndex: 1,
    };
    const rows = [
      { ...base, expenseIndex: 2, name: 'Expenses:Finance:Fees', amount: '200.00' },
      { ...base, amount: '4500.00' },
      { ...base, amount: '150.00' },
    ];
    const { snapshotVersion } = await ledger.api.getWorkspaceSummary();
    mountedApps.push(
      mount(EnvelopeActivity, {
        target,
        props: {
          rows,
          project: 'Home Renovation 2026',
          known: true,
          currency: 'CNY',
          expectedVersion: snapshotVersion,
          highlight: null,
          allowance: () => '12470',
          dayMap: new Map([[date, { date, values: ['7530', '20000', '0'] }]]),
        },
      }),
    );
    await flushAsync();
    const transactions = target.querySelectorAll('[data-statement-row="transaction"]');
    expect(transactions).toHaveLength(1);
    const summary = transactions[0]!;
    expect(summary.textContent).toContain('4,850.00');
    expect(summary.textContent).toContain('Custom walnut shelving installation');
    expect(summary.textContent).toContain('#materials');
    expect(summary.querySelectorAll('[data-paid-from-account]')).toHaveLength(1);
    const lines = target.querySelectorAll('[data-activity-posting]');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.textContent).toContain('Walnut boards');
    expect(lines[0]!.textContent).toContain('#shared/family');
    expect(lines[0]!.textContent).toContain('4,650.00');
    expect(lines[1]!.textContent).toContain('Freight delivery');
    expect(lines[1]!.textContent).toContain('200.00');
    summary.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    flushSync();
    expect(summary.getAttribute('data-selected-group')).toBe('start');
    expect(summary.className).not.toContain('outline');
    expect(lines[0]!.getAttribute('data-selected-group')).toBe('middle');
    expect(lines[1]!.getAttribute('data-selected-group')).toBe('end');
    expect(
      target.querySelector('[data-testid="balanced-journal-drawer"] td')?.getAttribute('colspan'),
    ).toBe('6');
    (lines[0] as HTMLElement).click();
    flushSync();
    expect(target.querySelector('[data-testid="balanced-journal-drawer"]')).toBeNull();
  });

  test('Activity keeps refunds signed and marks a partially known total pending', () => {
    const base = {
      date: '2026-11-22',
      name: 'Expenses:Home',
      series: 0 as const,
      transactionId: 1,
    };
    const groups = groupActivityRows([
      { ...base, expenseIndex: 2, name: 'Expenses:Home:Decor', amount: '-12.80' },
      { ...base, expenseIndex: 1, amount: '-45.50' },
      { ...base, transactionId: 2, expenseIndex: 1, amount: '20.00' },
      { ...base, transactionId: 2, expenseIndex: 2, amount: '0', pending: true },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.expenseIndex).toBe(1);
    expect(groups[0]!.name).toBe('Expenses:Home');
    expect(isZeroWire(addWireDecimals(groups[0]!.amount, '58.30'))).toBe(true);
    expect(groups[1]!.pending).toBe(true);
  });

  test('same-page Back reopens the envelope after loading, while normal navigation starts at the list', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await flushAsync();
    await ledger.navigate('budgets');
    await ledger.setBudgetAsOfDate('2026-11-15');
    await flushAsync();
    const id = 2026090180000102;
    openEnvelope(target, id);
    await flushAsync();
    const detail = () => target.querySelector<HTMLElement>('[data-back-scroll="detail"]');
    detail()!.scrollTop = 420;
    await ledger.setFilter({ payee: 'ChinaAMC' });
    backToEnvelopes(target);

    const original = ledger.api.getBudgetAllocations;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => (release = resolve));
    let requests = 0;
    ledger.api.getBudgetAllocations = async (filter) => {
      if (filter?.envelopeId === id) {
        requests++;
        await loading;
      }
      return original.call(ledger.api, filter);
    };
    try {
      await ledger.goBack();
      expect(ledger.openBudgetEnvelope).toBe(id);
      expect(requests).toBe(1);
      // Simulate the browser clamping scrollTop on the shorter loading placeholder.
      detail()!.scrollTop = 0;
      release();
      // The scroll offset is restored after the activity and projection requests finish.
      await envelopePlot(target);
      expect(detail()!.scrollTop).toBe(420);

      await ledger.navigate('dashboard');
      await tick();
      expect(ledger.openBudgetEnvelope).toBeNull();
      await ledger.navigate('budgets');
      await flushAsync();
      expect(detail()).toBeNull();
      expect(requests).toBe(1);
    } finally {
      release();
      ledger.api.getBudgetAllocations = original;
    }
  });

  test('the budget chart only consumes unmodified arrows and lets Cmd+Left go back', async () => {
    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await flushAsync();
    await ledger.navigate('budgets');
    await ledger.setBudgetAsOfDate('2026-11-15');
    await flushAsync();
    openEnvelope(target, 2026090180000102);
    const plot = await envelopePlot(target);
    const left = (options: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        bubbles: true,
        cancelable: true,
        ...options,
      });
      plot.dispatchEvent(event);
      flushSync();
      return event.defaultPrevented;
    };
    const current = plot.getAttribute('aria-valuetext');
    expect(left({})).toBe(true);
    expect(plot.getAttribute('aria-valuetext')).not.toBe(current);
    expect(left({ altKey: true })).toBe(false);
    expect(ledger.activePage).toBe('budgets');
    expect(left({ metaKey: true })).toBe(true);
    await flushAsync();
    expect(ledger.activePage).toBe('dashboard');
  });

  test('creates a Project with cap, creates an Envelope, allocates funds, and closes Project with balance sweep', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    const target = mountTarget();
    const inst = mount(BudgetsPage, { target });
    mountedApps.push(inst);
    await flushAsync();

    const cnyPoolBefore = ledger.budgetOverview!.pools.find((p) => p.currency === 'CNY')!;
    const readyBefore = cnyPoolBefore.readyToAssign;

    // 1. Create a new Project "Spring Retreat 2027" with a 10,000 CNY cap
    target.querySelector<HTMLButtonElement>('[data-testid="new-project-btn"]')!.click();
    flushSync();

    const projNameInput = document.querySelector<HTMLInputElement>(
      '[data-testid="project-name-input"]',
    )!;
    projNameInput.value = 'Spring Retreat 2027';
    projNameInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="add-project-cap-btn"]')!.click();
    flushSync();
    const capCcyInput = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-currency-0"]',
    )!;
    capCcyInput.value = 'CNY';
    capCcyInput.dispatchEvent(new Event('input', { bubbles: true }));
    const capTargetInput = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-target-0"]',
    )!;
    capTargetInput.value = '10000.00';
    capTargetInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
    await flushAsync();

    expect(ledger.selectedBudgetProject).toBe('Spring Retreat 2027');
    expect(target.querySelector('[data-testid="project-budget-header"]')?.textContent).toContain(
      'Spring Retreat 2027',
    );

    // 2. Create a new Envelope inside "Spring Retreat 2027"
    target.querySelector<HTMLButtonElement>('[data-testid="new-envelope-btn"]')!.click();
    flushSync();

    const envNameInput = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-name-input"]',
    )!;
    envNameInput.value = 'Retreat Lodging';
    envNameInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="envelope-mode-catchall"]')!.click();
    flushSync();

    const envTargetInput = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-target-input"]',
    )!;
    envTargetInput.value = '6000.00';
    envTargetInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-envelope-btn"]')!.click();
    await flushAsync();

    const createdEnv = ledger.budgetOverview!.envelopes.find(
      (e) => e.project === 'Spring Retreat 2027' && e.name === 'Retreat Lodging',
    );
    expect(createdEnv).toBeTruthy();
    expect(isZeroWire(createdEnv!.available)).toBe(true);

    openEnvelope(target, createdEnv!.id);
    // 3. Record an Allocation of 4,500.00 CNY to Retreat Lodging and verify ReadyToAssign & Available update immediately
    target
      .querySelector<HTMLButtonElement>(`[data-testid="envelope-allocate-${createdEnv!.id}"]`)!
      .click();
    flushSync();

    const allocAmtInput = document.querySelector<HTMLInputElement>(
      '[data-testid="allocation-amount-input"]',
    )!;
    allocAmtInput.value = '4500.00';
    allocAmtInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-allocation-btn"]')!.click();
    await flushAsync();

    const updatedEnv = ledger.budgetOverview!.envelopes.find((e) => e.id === createdEnv!.id)!;
    expect(updatedEnv.available).toBe('4500.00');
    const cnyPoolAfterAlloc = ledger.budgetOverview!.pools.find((p) => p.currency === 'CNY')!;
    expect(
      isZeroWire(
        subWireDecimals(cnyPoolAfterAlloc.readyToAssign, subWireDecimals(readyBefore, '4500.00')),
      ),
    ).toBe(true);

    backToEnvelopes(target);
    // Open Allocation History Drawer and confirm the recorded allocation appears
    target
      .querySelector<HTMLButtonElement>('[data-testid="toggle-allocation-history-btn"]')!
      .click();
    await flushAsync();
    const drawer = target.querySelector('[data-testid="allocation-history-drawer"]');
    expect(drawer).toBeTruthy();
    expect(drawer?.textContent).toContain('Retreat Lodging');
    expect(drawer?.textContent).toContain('4,500.00');

    // 4. Close "Spring Retreat 2027" with balance sweep and verify 4,500.00 CNY returns to ReadyToAssign
    target.querySelector<HTMLButtonElement>('[data-testid="close-project-btn"]')!.click();
    await flushAsync();

    const sweepCheckbox = document.querySelector<HTMLInputElement>(
      '[data-testid="sweep-balances-checkbox"]',
    )!;
    expect(sweepCheckbox.checked).toBe(true);

    document.querySelector<HTMLButtonElement>('[data-testid="confirm-close-project-btn"]')!.click();
    await flushAsync();

    const closedProj = ledger.budgetOverview!.projects.find(
      (p) => p.name === 'Spring Retreat 2027',
    )!;
    expect(closedProj.status).toBe('completed');
    const sweptEnv = ledger.budgetOverview!.envelopes.find((e) => e.id === createdEnv!.id)!;
    expect(sweptEnv.archived).toBe(true);
    expect(isZeroWire(sweptEnv.available)).toBe(true);

    const cnyPoolAfterSweep = ledger.budgetOverview!.pools.find((p) => p.currency === 'CNY')!;
    expect(
      isZeroWire(
        subWireDecimals(
          cnyPoolAfterSweep.readyToAssign,
          addWireDecimals(cnyPoolAfterAlloc.readyToAssign, '4500.00'),
        ),
      ),
    ).toBe(true);
  });

  test('opens OnBudgetAccountsModal, toggles an account on-budget, and updates currency pools', async () => {
    const isolatedStore = new LedgerStore(new DemoLedgerBackend());
    await isolatedStore.init();
    expect(isolatedStore.budgetOverview).toBeNull();

    // Also test global store + mounted OnBudgetAccountsModal flow
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    const target = mountTarget();
    const inst = mount(BudgetsPage, { target });
    mountedApps.push(inst);
    await flushAsync();

    expect(ledger.budgetOverview!.onBudgetAccounts).not.toContain('Assets:Cash:EUR');

    target.querySelector<HTMLButtonElement>('[data-testid="open-on-budget-accounts-btn"]')!.click();
    flushSync();

    const modal = document.querySelector('[data-testid="on-budget-accounts-modal"]');
    expect(modal).toBeTruthy();

    const eurCheckbox = document.querySelector<HTMLInputElement>(
      '[data-testid="on-budget-checkbox-Assets:Cash:EUR"]',
    )!;
    expect(eurCheckbox.checked).toBe(false);
    eurCheckbox.click();
    flushSync();

    document
      .querySelector<HTMLButtonElement>('[data-testid="save-on-budget-accounts-btn"]')!
      .click();
    await flushAsync();

    expect(ledger.budgetOverview!.onBudgetAccounts).toContain('Assets:Cash:EUR');
    const eurPool = ledger.budgetOverview!.pools.find((p) => p.currency === 'EUR');
    expect(eurPool).toBeTruthy();
    expect(eurPool?.cashPool).toBe('620.00');
  });

  test('LedgerStore drops stale out-of-order getBudgetOverview responses by snapshotVersion', async () => {
    const base = new DemoLedgerBackend();
    let resolveStale!: (dto: BudgetOverviewDto) => void;
    let callCount = 0;

    const controlledApi: LedgerApi = {
      mode: 'demo',
      getWorkspaceSummary: () => base.getWorkspaceSummary(),
      getOverview: (p) => base.getOverview(p),
      getAccountTree: (p) => base.getAccountTree(p),
      getCashflowAnalytics: (p) => base.getCashflowAnalytics(p),
      getHierarchyBreakdown: (p) => base.getHierarchyBreakdown(p),
      getNetWorthAnalytics: (p) => base.getNetWorthAnalytics(p),
      getActivityAnalytics: (p) => base.getActivityAnalytics(p),
      getFxHistory: (p) => base.getFxHistory(p),
      queryRegister: (r) => base.queryRegister(r),
      getRegisterArchiveIndex: (r) => base.getRegisterArchiveIndex(r),
      getRegisterFilterOptions: (f, d) => base.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => base.getAutocompleteCatalog(),
      upsertTransaction: base.upsertTransaction.bind(base),
      createTransactionsBatch: base.createTransactionsBatch.bind(base),
      deleteTransaction: base.deleteTransaction.bind(base),
      createBalanceAssertion: (i) => base.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => base.deleteBalanceAssertion(id),
      undoLastAction: () => base.undoLastAction(),
      redoLastAction: () => base.redoLastAction(),
      reloadWorkspace: () => base.reloadWorkspace(),
      autoBalancePostings: (r) => base.autoBalancePostings(r),
      syncLatestFxRates: () => base.syncLatestFxRates(),
      getGitBackupStatus: () => base.getGitBackupStatus(),
      initGitBackup: (a) => base.initGitBackup(a),
      updateGitBackupSettings: (s) => base.updateGitBackupSettings(s),
      syncGitBackupNow: () => base.syncGitBackupNow(),
      resolveGitConflict: (a) => base.resolveGitConflict(a),
      openWorkspaceInTerminal: () => base.openWorkspaceInTerminal(),
      openWorkspaceInFolder: () => base.openWorkspaceInFolder(),
      getBudgetOverview: (p) => {
        callCount++;
        if (callCount === 1) {
          return new Promise<BudgetOverviewDto>((resolve) => {
            resolveStale = resolve;
          });
        }
        return base.getBudgetOverview(p);
      },
      getBudgetAllocations: (f) => base.getBudgetAllocations(f),
      upsertProject: (i) => base.upsertProject(i),
      upsertProjectWithCaps: (i) => base.upsertProjectWithCaps(i),
      previewCloseProject: (i) => base.previewCloseProject(i),
      closeProject: base.closeProject.bind(base),
      setAccountsOnBudget: base.setAccountsOnBudget.bind(base),
      setBudgetStartDate: base.setBudgetStartDate.bind(base),
      upsertBudgetEnvelope: base.upsertBudgetEnvelope.bind(base),
      deleteBudgetEnvelope: base.deleteBudgetEnvelope.bind(base),
      upsertProjectBudgetCap: (i) => base.upsertProjectBudgetCap(i),
      deleteProjectBudgetCap: (p, c) => base.deleteProjectBudgetCap(p, c),
      upsertBudgetAllocation: base.upsertBudgetAllocation.bind(base),
      deleteBudgetAllocation: base.deleteBudgetAllocation.bind(base),
      createBudgetAllocationsBatch: base.createBudgetAllocationsBatch.bind(base),
      subscribeEvents: (h) => base.subscribeEvents(h),
    };

    const store = new LedgerStore(controlledApi);
    await store.init();
    const staleSnap = await base.getBudgetOverview({ asOfDate: store.budgetAsOfDate });

    // Start slow initial load (callCount === 1)
    const firstLoad = store.navigate('budgets');

    // Mutate backend to bump snapshotVersion and trigger a newer refreshBudgetOverview (callCount === 2)
    await base.upsertProject({
      name: 'Version Guard Project',
      status: 'active',
      startDate: null,
      endDate: null,
      description: null,
    });
    await store.refreshBudgetOverview();
    const newerVersion = store.budgetOverview!.snapshotVersion;
    expect(newerVersion).toBeGreaterThan(staleSnap.snapshotVersion);

    // Resolve delayed stale response; store must NOT regress to staleSnap
    resolveStale(staleSnap);
    await firstLoad;

    expect(store.budgetOverview!.snapshotVersion).toBe(newerVersion);
    expect(store.budgetOverview!.projects.some((p) => p.name === 'Version Guard Project')).toBe(
      true,
    );
    store.destroy();
  });

  test('renders onboarding banner when zero on-budget accounts, funds an envelope with live warning, and triggers New Project from Command Palette', async () => {
    const target = mountTarget();
    const inst = mount(App, { target });
    mountedApps.push(inst);
    await flushAsync();

    // Trigger Command Palette -> "New Project"
    ledger.openCommandPalette();
    flushSync();
    const paletteInput = document.querySelector<HTMLInputElement>(
      '[aria-label="Command Palette"] input',
    )!;
    paletteInput.value = 'New Project';
    paletteInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    paletteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushAsync();

    expect(ledger.activePage).toBe('budgets');
    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeTruthy();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeNull();

    // Create a funding gap by spending more than Food & Dining's available balance
    await ledger.setBudgetAsOfDate('2026-12-10');
    await ledger.saveTransaction({
      id: null,
      date: '2026-12-09',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Holiday banquet',
      postings: [
        {
          account: 'Expenses:Food:Dining',
          amount: '6000.00',
          currency: 'CNY',
          payee: 'Banquet Hall',
          tags: [],
          memo: null,
        },
        {
          account: 'Liabilities:Card:CMB',
          amount: '-6000.00',
          currency: 'CNY',
          payee: 'Banquet Hall',
          tags: [],
          memo: null,
        },
      ],
    });
    await flushAsync();

    // Food & Dining (2026090180000102) can be funded with one allocation
    const foodWithGap = ledger.budgetOverview!.envelopes.find((e) => e.id === 2026090180000102)!;
    const expectedDeficit = foodWithGap.underfunded;
    expect(expectedDeficit).toBe('1374.80');

    openEnvelope(target, 2026090180000102);
    const coverBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="envelope-allocate-2026090180000102"]',
    )!;
    expect(coverBtn.textContent?.trim()).toBe('Allocate');
    coverBtn.click();
    flushSync();

    const allocAmtInput = document.querySelector<HTMLInputElement>(
      '[data-testid="allocation-amount-input"]',
    )!;
    // Prefilled with exact positive deficit
    expect(allocAmtInput.value).toBe(expectedDeficit);

    // Typing an amount exceeding Ready to Assign shows live warning banner
    allocAmtInput.value = '9999999.00';
    allocAmtInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(document.querySelector('[data-testid="allocation-live-warning"]')).toBeTruthy();

    // Click quick fill button to restore exact deficit and save
    document
      .querySelector<HTMLButtonElement>('[data-testid="quick-fill-underfunded-btn"]')!
      .click();
    flushSync();
    expect(allocAmtInput.value).toBe(expectedDeficit);
    document.querySelector<HTMLButtonElement>('[data-testid="save-allocation-btn"]')!.click();
    await flushAsync();

    const coveredFood = ledger.budgetOverview!.envelopes.find((e) => e.id === 2026090180000102)!;
    expect(isZeroWire(coveredFood.available)).toBe(true);

    backToEnvelopes(target);
    // Clear all on-budget accounts via store action and verify onboarding banner appears
    const allClear = ledger.budgetOverview!.onBudgetAccounts.map((name) => ({
      name,
      onBudget: false,
    }));
    await ledger.setAccountsOnBudget(allClear);
    await flushAsync();
    expect(target.querySelector('[data-testid="budgets-onboarding-banner"]')).toBeTruthy();

    // Undo restores on-budget accounts cleanly
    await ledger.undo();
    await flushAsync();
    expect(target.querySelector('[data-testid="budgets-onboarding-banner"]')).toBeNull();
  });

  test('P1 #6, P1 #8, P1 #9, P2 #15: periodic cadenceCount editing, exact txIds drill-down & FilterBar pill, Total lifetime sub-label, and offsetting unbudgeted inspector', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await flushAsync();

    // 1. P1 #6: Edit a periodic interval to 14 days without crashing on cadenceCount.trim()
    // Pure savings envelope Emergency Reserve (id 2026090180000104) also verifies P1 #8 disabled Activity click!
    openEnvelope(target, 2026090180000104);
    const emergencyActBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="envelope-activity-2026090180000104"]',
    )!;
    expect(emergencyActBtn.disabled).toBe(true);
    backToEnvelopes(target);

    target.querySelector<HTMLButtonElement>('[data-testid="new-envelope-btn"]')!.click();
    flushSync();

    const nameInput = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-name-input"]',
    )!;
    nameInput.value = 'Biweekly Multi-Cat';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="envelope-mode-catchall"]')!.click();
    flushSync();

    const cadenceSelect = document.querySelector<HTMLSelectElement>('#env-cadence-kind')!;
    cadenceSelect.value = 'days';
    cadenceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const countInput = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-cadence-count-input"]',
    )!;
    countInput.value = '7';
    countInput.dispatchEvent(new Event('input', { bubbles: true }));

    const anchorInput = document.querySelector<HTMLInputElement>('#env-cadence-anchor')!;
    anchorInput.value = '2026-11-17';
    anchorInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-envelope-btn"]')!.click();
    await flushAsync();

    const createdEnv = ledger.budgetOverview!.envelopes.find(
      (e) => e.name === 'Biweekly Multi-Cat',
    )!;
    expect(createdEnv).toBeTruthy();

    openEnvelope(target, createdEnv.id);
    // Re-open in edit mode and edit periodic interval to 14
    target
      .querySelector<HTMLButtonElement>(`[data-testid="envelope-edit-${createdEnv.id}"]`)!
      .click();
    flushSync();

    const editCountInput = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-cadence-count-input"]',
    )!;
    editCountInput.value = '14';
    editCountInput.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-envelope-btn"]')!.click();
    await flushAsync();

    const biweeklyEnv = ledger.budgetOverview!.envelopes.find(
      (e) => e.name === 'Biweekly Multi-Cat',
    )!;
    expect(biweeklyEnv).toBeTruthy();
    expect(biweeklyEnv.cadence).toEqual({ kind: 'days', count: 14, anchor: '2026-11-17' });

    // Record an unmatched expenditure in the [2026-11-17, 2026-11-30] window so catch-all absorbs it
    await ledger.saveTransaction({
      id: null,
      date: '2026-11-22',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Catchall biweekly spend',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-188.00',
          currency: 'CNY',
          payee: 'Store',
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Travel:Hotels',
          amount: '188.00',
          currency: 'CNY',
          payee: 'Store',
          tags: [],
          memo: null,
        },
      ],
    });
    await flushAsync();

    const refreshedBiweekly = ledger.budgetOverview!.envelopes.find(
      (e) => e.id === biweeklyEnv.id,
    )!;
    expect(refreshedBiweekly.periodActivityTxIds.length).toBeGreaterThan(0);

    // 2. P1 #8: Drill catch-all Activity -> exact txIds filter & removable FilterBar pill
    target
      .querySelector<HTMLButtonElement>(`[data-testid="envelope-activity-${biweeklyEnv.id}"]`)!
      .click();
    await flushAsync();

    expect(ledger.activePage).toBe('transactions');
    expect(ledger.filter.txIds).toEqual(refreshedBiweekly.periodActivityTxIds);
    const sliceChip = target.querySelector<HTMLButtonElement>(
      '[data-testid="active-txids-filter-chip"]',
    );
    expect(sliceChip).toBeTruthy();
    expect(sliceChip?.textContent).toContain('Budget slice');

    // Clicking the chip clears txIds
    sliceChip!.click();
    await flushAsync();
    expect(ledger.filter.txIds).toBeNull();
    expect(target.querySelector('[data-testid="active-txids-filter-chip"]')).toBeNull();

    // 3. P1 #9 & P2 #15: Switch back to Budgets, delete catch-all so unbudgeted items appear,
    // verify offsetting unbudgeted items (+50 and -50 across two USD accounts) show inspector,
    // and verify Total envelope evaluated after periodEnd renders lifetime sub-label!
    await ledger.navigate('budgets');
    await flushAsync();
    await ledger.deleteBudgetEnvelope(biweeklyEnv.id, biweeklyEnv.name);

    // Create a bounded Total envelope [2026-10-01..2026-10-31] with post-window November spend
    await ledger.upsertBudgetEnvelope({
      id: null,
      name: 'Oct Promo Window',
      project: null,
      currency: 'USD',
      categories: ['Expenses:Tech:Cloud'],
      matchAllOutflows: false,
      cadence: { kind: 'total', start: '2026-10-01', end: '2026-10-31' },
      target: '200.00',
      archived: false,
    });
    await ledger.saveTransaction({
      id: null,
      date: '2026-10-15',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Oct cloud bill',
      postings: [
        {
          account: 'Assets:Bank:USD',
          amount: '-40.00',
          currency: 'USD',
          payee: 'CloudCo',
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Tech:Cloud',
          amount: '40.00',
          currency: 'USD',
          payee: 'CloudCo',
          tags: [],
          memo: null,
        },
      ],
    });
    await ledger.saveTransaction({
      id: null,
      date: '2026-11-15',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Nov post-window cloud bill',
      postings: [
        {
          account: 'Assets:Bank:USD',
          amount: '-25.00',
          currency: 'USD',
          payee: 'CloudCo',
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Tech:Cloud',
          amount: '25.00',
          currency: 'USD',
          payee: 'CloudCo',
          tags: [],
          memo: null,
        },
      ],
    });

    await flushAsync();

    // Offsetting unbudgeted USD items on two distinct accounts so net USD unbudgetedOutflowTotal == 0!
    const usdPoolBefore = ledger.budgetOverview!.pools.find((p) => p.currency === 'USD')!;
    const existingNetUsdUnbudgeted = usdPoolBefore.unbudgetedOutflowTotal;
    // Add +60 on Expenses:Travel:Lodging and -(60 + existingNetUsdUnbudgeted) on Expenses:Travel:Flights so net is 0.00
    const offsetB = addWireDecimals('60.00', existingNetUsdUnbudgeted);
    expect(
      await ledger.saveTransaction({
        id: null,
        date: '2026-11-18',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Unbudgeted USD hotel spend',
        postings: [
          {
            account: 'Expenses:Travel:Lodging',
            amount: '60.00',
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:USD',
            amount: '-60.00',
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      }),
    ).toBe(true);
    expect(
      await ledger.saveTransaction({
        id: null,
        date: '2026-11-19',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Unbudgeted USD flight refund',
        postings: [
          {
            account: 'Expenses:Travel:Flights',
            amount: negWireDecimal(offsetB),
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:USD',
            amount: offsetB,
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      }),
    ).toBe(true);
    await flushAsync();

    const octEnv = ledger.budgetOverview!.envelopes.find((e) => e.name === 'Oct Promo Window')!;
    openEnvelope(target, octEnv.id);
    const lifetimeEl = target.querySelector(
      `[data-testid="envelope-lifetime-activity-${octEnv.id}"]`,
    );
    expect(lifetimeEl).toBeTruthy();
    expect(lifetimeEl?.textContent).toContain('lifetime');
    backToEnvelopes(target);

    const usdPoolNow = ledger.budgetOverview!.pools.find((p) => p.currency === 'USD')!;
    // The refund stays unlinked until its original payment is confirmed.
    expect(ledger.budgetOverview!.pendingCounts.needsSplit).toBeGreaterThan(0);
    expect(isZeroWire(usdPoolNow.unbudgetedOutflowTotal)).toBe(false);
    expect(usdPoolNow.unbudgetedItems.length).toBeGreaterThanOrEqual(1);

    const usdUnbudgetedBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="pool-unbudgeted-btn-USD"]',
    );
    expect(usdUnbudgetedBtn).toBeTruthy();
    expect(usdUnbudgetedBtn?.textContent).toContain(
      `Unbudgeted Outflow (${usdPoolNow.unbudgetedItems.length})`,
    );
    usdUnbudgetedBtn!.click();
    flushSync();
    expect(target.querySelector('[data-testid="unbudgeted-outflow-inspector"]')).toBeTruthy();
  });

  test('P1 #7, P1 #10, P1 #11: CloseProjectModal live closeDate preview & future warning, stale snapshot safety & version guard, and ProjectFormModal duplicate/cap-failure handling', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    // 1. P1 #7: Add a December allocation to Home Renovation 2026, open CloseProjectModal at 2026-11-30,
    // verify future warning banner, then edit closeDate to 2026-08-15 (before Sep allocations) and verify preview updates!
    const materialsEnv = ledger.budgetOverview!.envelopes.find((e) => e.id === 2026090180000201)!;
    await ledger.upsertBudgetAllocation({
      id: null,
      date: '2026-12-20',
      currency: 'CNY',
      fromEnvelope: null,
      toEnvelope: materialsEnv.id,
      amount: '500.00',
      memo: 'Future Dec top-up',
    });

    const target = mountTarget();
    mountedApps.push(mount(BudgetsPage, { target }));
    await flushAsync();

    target
      .querySelector<HTMLButtonElement>('[data-testid="scope-project-Home Renovation 2026"]')!
      .click();
    flushSync();

    target.querySelector<HTMLButtonElement>('[data-testid="close-project-btn"]')!.click();
    await flushAsync();

    const futureWarn = document.querySelector('[data-testid="close-project-future-warning"]');
    expect(futureWarn).toBeTruthy();
    expect(futureWarn?.textContent).toContain('after 2026-11-30');
    expect(
      document.querySelector('[data-testid="close-project-sweep-preview"]')?.textContent,
    ).toContain('1,300.00');

    // Change closeDate inside modal to 2026-08-15 (before any project allocations)
    const closeDateInput = document.querySelector<HTMLInputElement>(
      '[data-testid="close-project-date-input"]',
    )!;
    closeDateInput.value = '2026-08-15';
    closeDateInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Confirm button is disabled while preview for edited closeDate is loading
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid="confirm-close-project-btn"]')!
        .disabled,
    ).toBe(true);

    await flushAsync();
    expect(document.querySelector('[data-testid="close-project-sweep-preview"]')).toBeNull();
    expect(document.body.textContent).toContain(
      'No positive envelope balances remain in this project as of 2026-08-15.',
    );

    // Close modal
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();

    // 2. ProjectFormModal duplicate rejection in create mode + atomic upsertProjectWithCaps rollback & retry
    target.querySelector<HTMLButtonElement>('[data-testid="new-project-btn"]')!.click();
    flushSync();

    const projNameInput = document.querySelector<HTMLInputElement>(
      '[data-testid="project-name-input"]',
    )!;
    projNameInput.value = 'home renovation 2026';
    projNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
    await flushAsync();

    // Rejected inline as duplicate; modal remains open in create mode
    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeTruthy();
    expect(document.body.textContent).toContain('already exists');
    expect(projNameInput.disabled).toBe(false);

    // Enter a fresh project name with 2 caps, simulate transient atomic write failure once, then retry
    projNameInput.value = 'Autumn Audit 2027';
    projNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="add-project-cap-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="add-project-cap-btn"]')!.click();
    flushSync();
    const capCcy0 = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-currency-0"]',
    )!;
    capCcy0.value = 'CNY';
    capCcy0.dispatchEvent(new Event('input', { bubbles: true }));
    const capTarget0 = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-target-0"]',
    )!;
    capTarget0.value = '8800.00';
    capTarget0.dispatchEvent(new Event('input', { bubbles: true }));
    const capCcy1 = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-currency-1"]',
    )!;
    capCcy1.value = 'USD';
    capCcy1.dispatchEvent(new Event('input', { bubbles: true }));
    const capTarget1 = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-target-1"]',
    )!;
    capTarget1.value = '1200.00';
    capTarget1.dispatchEvent(new Event('input', { bubbles: true }));

    const versionBeforeProjectCreate = ledger.summary!.snapshotVersion;
    const origUpsertProjectWithCaps = ledger.api.upsertProjectWithCaps.bind(ledger.api);
    let failOnce = true;
    ledger.api.upsertProjectWithCaps = async (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated disk busy on atomic project write');
      }
      return origUpsertProjectWithCaps(input);
    };
    try {
      document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
      await flushAsync();

      // Atomic rollback: project was NOT partially created, modal remains open in create mode!
      expect(document.querySelector('[data-testid="project-form-modal"]')).toBeTruthy();
      expect(projNameInput.disabled).toBe(false);
      expect(ledger.summary!.snapshotVersion).toBe(versionBeforeProjectCreate);
      expect(ledger.budgetOverview!.projects.some((p) => p.name === 'Autumn Audit 2027')).toBe(
        false,
      );

      // Retry saving -> commits project + both caps in EXACTLY 1 snapshotVersion bump and closes modal!
      document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
      await flushAsync();
      expect(document.querySelector('[data-testid="project-form-modal"]')).toBeNull();
      expect(ledger.summary!.snapshotVersion).toBe(versionBeforeProjectCreate + 1);
      expect(
        ledger.budgetOverview!.projectCaps.filter((c) => c.project === 'Autumn Audit 2027').length,
      ).toBe(2);
    } finally {
      ledger.api.upsertProjectWithCaps = origUpsertProjectWithCaps;
    }

    // 3. P1 #10: Failed budget read keeps loaded asOfDate on pool header, shows stale banner,
    // disables date-dependent mutations, and Reset Date recovers; plus older snapshotVersion is dropped across asOfDate change!
    const origGetBudgetOverview = ledger.api.getBudgetOverview.bind(ledger.api);
    try {
      ledger.api.getBudgetOverview = async (params) => {
        if (params?.asOfDate === '2026-12-01') {
          throw new Error('simulated RPC read failure');
        }
        return origGetBudgetOverview(params);
      };

      await ledger.setBudgetAsOfDate('2026-12-01');
      await flushAsync();

      expect(ledger.budgetSnapshotStale).toBe(true);
      expect(target.querySelector('[data-testid="pool-strip-loaded-asof"]')?.textContent).toContain(
        '2026-11-30',
      );
      expect(target.querySelector('[data-testid="budget-stale-banner"]')).toBeTruthy();
      expect(
        target.querySelector<HTMLButtonElement>('[data-testid="open-allocate-btn"]')!.disabled,
      ).toBe(true);

      // Reset Date restores 2026-11-30 and re-enables mutations!
      target
        .querySelector<HTMLButtonElement>('[data-testid="budget-stale-reset-date-btn"]')!
        .click();
      await flushAsync();
      expect(ledger.budgetSnapshotStale).toBe(false);
      expect(ledger.budgetAsOfDate).toBe('2026-11-30');
      expect(
        target.querySelector<HTMLButtonElement>('[data-testid="open-allocate-btn"]')!.disabled,
      ).toBe(false);
    } finally {
      ledger.api.getBudgetOverview = origGetBudgetOverview;
    }

    // Verify isolated LedgerStore drops older snapshotVersion unconditionally across asOfDate change
    const demo = new DemoLedgerBackend();
    const currentOv = await demo.getBudgetOverview({ asOfDate: '2026-11-30' });
    let returnOlderVersion = false;
    const wrappedApi: LedgerApi = {
      ...demo,
      mode: 'demo',
      getWorkspaceSummary: () => demo.getWorkspaceSummary(),
      getOverview: (p) => demo.getOverview(p),
      getAccountTree: (p) => demo.getAccountTree(p),
      getCashflowAnalytics: (p) => demo.getCashflowAnalytics(p),
      getHierarchyBreakdown: (p) => demo.getHierarchyBreakdown(p),
      getNetWorthAnalytics: (p) => demo.getNetWorthAnalytics(p),
      getActivityAnalytics: (p) => demo.getActivityAnalytics(p),
      getFxHistory: (p) => demo.getFxHistory(p),
      queryRegister: (r) => demo.queryRegister(r),
      getRegisterArchiveIndex: (r) => demo.getRegisterArchiveIndex(r),
      getRegisterFilterOptions: (f, d) => demo.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => demo.getAutocompleteCatalog(),
      upsertTransaction: demo.upsertTransaction.bind(demo),
      createTransactionsBatch: demo.createTransactionsBatch.bind(demo),
      deleteTransaction: demo.deleteTransaction.bind(demo),
      createBalanceAssertion: (i) => demo.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => demo.deleteBalanceAssertion(id),
      undoLastAction: () => demo.undoLastAction(),
      redoLastAction: () => demo.redoLastAction(),
      reloadWorkspace: () => demo.reloadWorkspace(),
      autoBalancePostings: (r) => demo.autoBalancePostings(r),
      syncLatestFxRates: () => demo.syncLatestFxRates(),
      getGitBackupStatus: () => demo.getGitBackupStatus(),
      initGitBackup: (a) => demo.initGitBackup(a),
      updateGitBackupSettings: (s) => demo.updateGitBackupSettings(s),
      syncGitBackupNow: () => demo.syncGitBackupNow(),
      resolveGitConflict: (a) => demo.resolveGitConflict(a),
      openWorkspaceInTerminal: () => demo.openWorkspaceInTerminal(),
      openWorkspaceInFolder: () => demo.openWorkspaceInFolder(),
      getBudgetOverview: async (p) => {
        const res = await demo.getBudgetOverview(p);
        if (returnOlderVersion) {
          return {
            ...res,
            snapshotVersion: Math.max(0, currentOv.snapshotVersion - 1),
          } as BudgetOverviewDto;
        }
        return { ...res, snapshotVersion: currentOv.snapshotVersion + 5 };
      },
      getBudgetAllocations: (f) => demo.getBudgetAllocations(f),
      upsertProject: (i) => demo.upsertProject(i),
      upsertProjectWithCaps: (i) => demo.upsertProjectWithCaps(i),
      previewCloseProject: (i) => demo.previewCloseProject(i),
      closeProject: demo.closeProject.bind(demo),
      setAccountsOnBudget: demo.setAccountsOnBudget.bind(demo),
      setBudgetStartDate: demo.setBudgetStartDate.bind(demo),
      upsertBudgetEnvelope: demo.upsertBudgetEnvelope.bind(demo),
      deleteBudgetEnvelope: demo.deleteBudgetEnvelope.bind(demo),
      upsertProjectBudgetCap: (i) => demo.upsertProjectBudgetCap(i),
      deleteProjectBudgetCap: (p, c) => demo.deleteProjectBudgetCap(p, c),
      upsertBudgetAllocation: demo.upsertBudgetAllocation.bind(demo),
      deleteBudgetAllocation: demo.deleteBudgetAllocation.bind(demo),
      createBudgetAllocationsBatch: demo.createBudgetAllocationsBatch.bind(demo),
      subscribeEvents: (h) => demo.subscribeEvents(h),
    };
    const isolatedStore = new LedgerStore(wrappedApi);
    await isolatedStore.init();
    await isolatedStore.navigate('budgets');
    await isolatedStore.setBudgetAsOfDate('2026-11-30');
    expect(isolatedStore.budgetOverview?.snapshotVersion).toBe(currentOv.snapshotVersion + 5);
    expect(isolatedStore.budgetOverview?.asOfDate).toBe('2026-11-30');

    returnOlderVersion = true;
    await isolatedStore.setBudgetAsOfDate('2026-12-05');
    // Stale snapshotVersion response was rejected; budgetOverview retains newer version & marks snapshot stale!
    expect(isolatedStore.budgetOverview?.snapshotVersion).toBe(currentOv.snapshotVersion + 5);
    expect(isolatedStore.budgetOverview?.asOfDate).toBe('2026-11-30');
    expect(isolatedStore.budgetSnapshotStale).toBe(true);

    // P1 #10 recheck: Same-date budget snapshot lagging behind workspace summary.snapshotVersion is also stale!
    const behindWorkspaceApi: LedgerApi = {
      ...wrappedApi,
      getWorkspaceSummary: async () => {
        const s = await demo.getWorkspaceSummary();
        return { ...s, snapshotVersion: currentOv.snapshotVersion + 10 };
      },
      getBudgetOverview: async (p) => {
        const res = await demo.getBudgetOverview(p);
        return { ...res, snapshotVersion: currentOv.snapshotVersion + 1 };
      },
    };
    const behindStore = new LedgerStore(behindWorkspaceApi);
    await behindStore.init();
    await behindStore.navigate('budgets');
    await behindStore.refreshBudgetOverview();
    expect(behindStore.budgetOverview?.asOfDate).toBe(behindStore.budgetAsOfDate);
    expect(behindStore.budgetLoading).toBe(false);
    expect(behindStore.budgetSnapshotStale).toBe(true);
  });

  test('OnBudgetAccountsModal preserves untouched external edits and shows unfiltered balances at budget asOfDate even when global filter is active', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    // Apply a restrictive global register filter (Home Renovation 2026) so ledger.accountTree is filtered!
    await ledger.setFilter({ project: 'Home Renovation 2026' });
    await ledger.navigate('budgets');

    const target = mountTarget();
    mountedApps.push(mount(BudgetsPage, { target }));
    await flushAsync();

    // Open OnBudgetAccountsModal while global project filter is active
    target.querySelector<HTMLButtonElement>('[data-testid="open-on-budget-accounts-btn"]')!.click();
    await flushAsync();

    const modal = document.querySelector('[data-testid="on-budget-accounts-modal"]')!;
    expect(modal).toBeTruthy();

    // Item #2: Assets:Bank:CMB must display its true unfiltered balance at 2026-11-30 (228,005.00 CNY), NOT 0.00!
    const cmbCheckbox = modal.querySelector<HTMLInputElement>(
      '[data-testid="on-budget-checkbox-Assets:Bank:CMB"]',
    )!;
    const cmbRowText = cmbCheckbox.closest('label')?.textContent ?? '';
    expect(cmbRowText).toContain('228,005.00 CNY');
    expect(cmbRowText).not.toBe('Assets:Bank:CMB 0.00');

    // Item #1: While modal is open, externally mark untouched `Assets:Cash:EUR` onBudget: true and publish catalog
    expect(
      modal.querySelector<HTMLInputElement>('[data-testid="on-budget-checkbox-Assets:Cash:EUR"]')!
        .checked,
    ).toBe(false);
    await ledger.api.setAccountsOnBudget(
      [{ name: 'Assets:Cash:EUR', onBudget: true }],
      undefined,
      (await ledger.api.getWorkspaceSummary()).snapshotVersion,
    );
    await ledger.refreshAll();
    await flushAsync();

    // Live catalog update reflects immediately on untouched checkbox!
    expect(
      modal.querySelector<HTMLInputElement>('[data-testid="on-budget-checkbox-Assets:Cash:EUR"]')!
        .checked,
    ).toBe(true);

    // Toggle a DIFFERENT account (`Assets:Cash:JPY`) on-budget and click Save
    const jpyCheckbox = modal.querySelector<HTMLInputElement>(
      '[data-testid="on-budget-checkbox-Assets:Cash:JPY"]',
    )!;
    expect(jpyCheckbox.checked).toBe(false);
    jpyCheckbox.click();
    flushSync();

    modal.querySelector<HTMLButtonElement>('[data-testid="save-on-budget-accounts-btn"]')!.click();
    await flushAsync();

    // BOTH external edit (`Assets:Cash:EUR`) AND explicitly toggled account (`Assets:Cash:JPY`) are preserved!
    expect(ledger.budgetOverview!.onBudgetAccounts).toContain('Assets:Cash:EUR');
    expect(ledger.budgetOverview!.onBudgetAccounts).toContain('Assets:Cash:JPY');

    // Also verify error fallback shows '—' instead of false '0.00' when getAccountTree fails
    const origGetTree = ledger.api.getAccountTree.bind(ledger.api);
    ledger.api.getAccountTree = async () => {
      throw new Error('simulated tree RPC failure');
    };
    try {
      target
        .querySelector<HTMLButtonElement>('[data-testid="open-on-budget-accounts-btn"]')!
        .click();
      await flushAsync();
      const errModal = document.querySelector('[data-testid="on-budget-accounts-modal"]')!;
      const errCmbRow =
        errModal
          .querySelector<HTMLInputElement>('[data-testid="on-budget-checkbox-Assets:Bank:CMB"]')
          ?.closest('label')?.textContent ?? '';
      expect(errCmbRow).toContain('—');
      expect(errCmbRow).not.toContain('0.00');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      flushSync();
    } finally {
      ledger.api.getAccountTree = origGetTree;
    }

    await ledger.setFilter({ project: null });
  });

  test('ProjectFormModal atomic 2-cap edit uses 1 Undo step and inline modals reject inverted effective Total cadence bounds', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    const target = mountTarget();
    mountedApps.push(mount(BudgetsPage, { target }));
    await flushAsync();

    // Select Home Renovation 2026 and edit project description + endDate + 2 caps in ONE save
    target
      .querySelector<HTMLButtonElement>('[data-testid="scope-project-Home Renovation 2026"]')!
      .click();
    flushSync();

    const v0 = ledger.summary!.snapshotVersion;
    target.querySelector<HTMLButtonElement>('[data-testid="edit-project-btn"]')!.click();
    flushSync();

    const endInput = document.querySelector<HTMLInputElement>('#proj-end-input')!;
    endInput.value = '2026-12-31';
    endInput.dispatchEvent(new Event('input', { bubbles: true }));
    const descInput = document.querySelector<HTMLInputElement>(
      '[data-testid="project-description-input"]',
    )!;
    descInput.value = 'Atomic 2-cap update';
    descInput.dispatchEvent(new Event('input', { bubbles: true }));

    const cap0Target = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-target-0"]',
    )!;
    cap0Target.value = '40000.00';
    cap0Target.dispatchEvent(new Event('input', { bubbles: true }));
    const cap1Target = document.querySelector<HTMLInputElement>(
      '[data-testid="project-cap-target-1"]',
    )!;
    cap1Target.value = '1500.00';
    cap1Target.dispatchEvent(new Event('input', { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
    await flushAsync();

    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeNull();
    // Exactly ONE snapshot version bump!
    expect(ledger.summary!.snapshotVersion).toBe(v0 + 1);

    // Single Undo reverts BOTH project fields AND both caps atomically!
    await ledger.undo();
    await flushAsync();
    const revertedProj = ledger.budgetOverview!.projects.find(
      (p) => p.name === 'Home Renovation 2026',
    )!;
    expect(revertedProj.endDate).toBeNull();
    expect(revertedProj.description).not.toBe('Atomic 2-cap update');
    expect(
      ledger
        .budgetOverview!.projectCaps.filter((c) => c.project === 'Home Renovation 2026')
        .map((c) => `${c.currency}:${c.target}`),
    ).toEqual(['CNY:30000.00', 'USD:1000.00']);

    await ledger.redo();
    await flushAsync();

    // EnvelopeFormModal inline check: project ends 2026-12-31 -> Total envelope starting 2027-02-01 (blank end) is rejected inline!
    target.querySelector<HTMLButtonElement>('[data-testid="new-envelope-btn"]')!.click();
    flushSync();
    const envName = document.querySelector<HTMLInputElement>(
      '[data-testid="envelope-name-input"]',
    )!;
    envName.value = 'Post-End Phase';
    envName.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="envelope-mode-savings"]')!.click();
    flushSync();
    const winStart = document.querySelector<HTMLInputElement>('#env-total-start')!;
    winStart.value = '2027-02-01';
    winStart.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="save-envelope-btn"]')!.click();
    await flushAsync();

    expect(document.querySelector('[data-testid="envelope-form-modal"]')).toBeTruthy();
    expect(document.body.textContent).toContain('2027-02-01');
    expect(document.body.textContent).toContain('2026-12-31');

    // Change Window Start to 2026-12-01 (<= 2026-12-31) -> succeeds!
    winStart.value = '2026-12-01';
    winStart.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="save-envelope-btn"]')!.click();
    await flushAsync();
    expect(document.querySelector('[data-testid="envelope-form-modal"]')).toBeNull();

    // ProjectFormModal inline check: shortening project endDate to 2026-11-15 (< 2026-12-01 envelope start) is rejected inline!
    target.querySelector<HTMLButtonElement>('[data-testid="edit-project-btn"]')!.click();
    flushSync();
    const editEnd = document.querySelector<HTMLInputElement>('#proj-end-input')!;
    editEnd.value = '2026-11-15';
    editEnd.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
    await flushAsync();

    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeTruthy();
    expect(document.body.textContent).toContain('Post-End Phase');
    expect(document.body.textContent).toContain('2026-12-01');
    expect(document.body.textContent).toContain('2026-11-15');
  });

  test('Hunt review P1: ProjectFormModal preserves concurrent external cap additions when saving untouched caps', async () => {
    await ledger.init();
    await ledger.setBudgetAsOfDate('2026-11-30');
    await ledger.navigate('budgets');

    // Create a project with CNY and USD caps
    await ledger.upsertProjectWithCaps({
      project: {
        name: 'Concurrent Caps Trip',
        status: 'active',
        startDate: '2026-11-01',
        endDate: '2026-12-31',
        description: 'Initial note',
      },
      caps: [
        { project: 'Concurrent Caps Trip', currency: 'CNY', target: '10000' },
        { project: 'Concurrent Caps Trip', currency: 'USD', target: '1500' },
      ],
    });
    await flushAsync();

    const target = mountTarget();
    mountedApps.push(mount(App, { target }));
    await flushAsync();

    // Select the project and open Edit Project modal
    target
      .querySelector<HTMLButtonElement>('[data-testid="scope-project-Concurrent Caps Trip"]')!
      .click();
    await flushAsync();
    target.querySelector<HTMLButtonElement>('[data-testid="edit-project-btn"]')!.click();
    flushSync();

    // While the modal is open, externally add an NZD cap and refresh budgetOverview
    await ledger.api.upsertProjectBudgetCap({
      project: 'Concurrent Caps Trip',
      currency: 'NZD',
      target: '800',
    });
    await ledger.refreshBudgetOverview();
    await flushAsync();

    // User edits only description and clicks Save
    const descInput = document.querySelector<HTMLTextAreaElement>('#proj-desc-input')!;
    descInput.value = 'Updated description only';
    descInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="save-project-btn"]')!.click();
    await flushAsync();

    expect(document.querySelector('[data-testid="project-form-modal"]')).toBeNull();
    const updatedProj = ledger.budgetOverview!.projects.find(
      (p) => p.name === 'Concurrent Caps Trip',
    )!;
    expect(updatedProj.description).toBe('Updated description only');

    const capsAfter = ledger
      .budgetOverview!.projectCaps.filter((c) => c.project === 'Concurrent Caps Trip')
      .map((c) => `${c.currency}:${c.target}`)
      .sort();
    expect(capsAfter).toEqual(['CNY:10000', 'NZD:800', 'USD:1500']);
  });

  test('onboarding defaults budgetStartDate to today atomically (Unbudgeted Outflow = 0), and CurrencyPoolStrip edits/clears budgetStartDate with Undo/Redo', async () => {
    await ledger.init();
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    await ledger.setBudgetAsOfDate(todayStr);

    // Prepare a clean pre-budget ledger that already has prior historical outflows on Assets:Cash:EUR
    const initialOv = await ledger.api.getBudgetOverview({ asOfDate: todayStr });
    for (const alloc of await ledger.api.getBudgetAllocations()) {
      await ledger.api.deleteBudgetAllocation(
        alloc.id,
        (await ledger.api.getWorkspaceSummary()).snapshotVersion,
      );
    }
    for (const env of initialOv.envelopes) {
      await ledger.api.deleteBudgetEnvelope(
        env.id,
        (await ledger.api.getWorkspaceSummary()).snapshotVersion,
      );
    }
    await ledger.api.setAccountsOnBudget(
      initialOv.onBudgetAccounts.map((name) => ({ name, onBudget: false })),
      undefined,
      (await ledger.api.getWorkspaceSummary()).snapshotVersion,
    );
    // Record a prior historical EUR expense so Assets:Cash:EUR (initially 620.00 EUR) has 500.00 EUR remaining
    await ledger.api.upsertTransaction(
      {
        id: null,
        date: '2026-10-15',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Historical EUR cafe spend',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '120.00',
            currency: 'EUR',
            payee: 'Bistro',
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Cash:EUR',
            amount: '-120.00',
            currency: 'EUR',
            payee: 'Bistro',
            tags: [],
            memo: null,
          },
        ],
      },
      (await ledger.api.getWorkspaceSummary()).snapshotVersion,
    );
    await ledger.refreshAll();
    await ledger.navigate('budgets');

    const target = mountTarget();
    mountedApps.push(mount(BudgetsPage, { target }));
    await flushAsync();

    // 1. Onboarding banner appears; opening OnBudgetAccountsModal pre-fills Budget Start Date with todayIso()
    expect(target.querySelector('[data-testid="budgets-onboarding-banner"]')).toBeTruthy();
    target
      .querySelector<HTMLButtonElement>('[data-testid="onboarding-choose-accounts-btn"]')!
      .click();
    await flushAsync();

    const onboardingStartSection = document.querySelector(
      '[data-testid="onboarding-budget-start-section"]',
    );
    expect(onboardingStartSection).toBeTruthy();
    const initialStartInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Initial budget start date"]',
    )!;
    expect(initialStartInput.value).toBe(todayStr);

    const versionBeforeSave = ledger.summary!.snapshotVersion;

    // Enable Assets:Cash:EUR and save: submits BOTH account flag and budgetStartDate in ONE atomic commit!
    document
      .querySelector<HTMLInputElement>('[data-testid="on-budget-checkbox-Assets:Cash:EUR"]')!
      .click();
    flushSync();
    document
      .querySelector<HTMLButtonElement>('[data-testid="save-on-budget-accounts-btn"]')!
      .click();
    await flushAsync();

    expect(ledger.summary!.snapshotVersion).toBe(versionBeforeSave + 1);
    expect(ledger.budgetOverview!.budgetStartDate).toBe(todayStr);
    expect(ledger.budgetOverview!.onBudgetAccounts).toEqual(['Assets:Cash:EUR']);
    const eurPool0 = ledger.budgetOverview!.pools.find((p) => p.currency === 'EUR')!;
    expect(eurPool0.cashPool).toBe('500.00');
    expect(eurPool0.readyToAssign).toBe('500.00');
    expect(eurPool0.unbudgetedOutflowTotal).toBe('0');
    expect(target.querySelector('[data-testid="pool-unbudgeted-btn-EUR"]')).toBeNull();

    // Single Undo reverts BOTH on-budget account flag AND budgetStartDate!
    await ledger.undo();
    await flushAsync();
    expect(ledger.budgetOverview!.onBudgetAccounts).toEqual([]);
    expect(ledger.budgetOverview!.budgetStartDate).toBeNull();

    await ledger.redo();
    await flushAsync();
    expect(ledger.budgetOverview!.onBudgetAccounts).toEqual(['Assets:Cash:EUR']);
    expect(ledger.budgetOverview!.budgetStartDate).toBe(todayStr);

    // 2. Viewing an asOfDate earlier than budgetStartDate shows subtle info notice
    await ledger.setBudgetAsOfDate('2026-11-01');
    await flushAsync();
    const notice = target.querySelector('[data-testid="budget-before-start-notice"]');
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain(todayStr);

    await ledger.setBudgetAsOfDate(todayStr);
    await flushAsync();
    expect(target.querySelector('[data-testid="budget-before-start-notice"]')).toBeNull();

    // 3. Edit Start date in CurrencyPoolStrip earlier to 2026-10-01 -> historical 120 EUR outflow becomes Unbudgeted Outflow
    target.querySelector<HTMLButtonElement>('[aria-label="Budget settings"]')!.click();
    flushSync();
    const stripStartInput = target.querySelector<HTMLInputElement>(
      'input[aria-label="Budget start date"]',
    )!;
    expect(stripStartInput.value).toBe(todayStr);
    stripStartInput.value = '2026-10-01';
    stripStartInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAsync();

    expect(ledger.budgetOverview!.budgetStartDate).toBe('2026-10-01');
    const eurPoolOct = ledger.budgetOverview!.pools.find((p) => p.currency === 'EUR')!;
    expect(eurPoolOct.unbudgetedOutflowTotal).toBe('120.00');
    expect(target.querySelector('[data-testid="pool-unbudgeted-btn-EUR"]')).toBeTruthy();

    // Clear Start date via Clear button -> evaluates full history (placeholder "All history")
    target.querySelector<HTMLButtonElement>('[data-testid="budget-start-clear-btn"]')!.click();
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBeNull();
    expect(target.querySelector('[data-testid="budget-start-control"]')?.textContent).toContain(
      'All history',
    );

    // Undo restores 2026-10-01; Undo again restores todayStr (zero unbudgeted outflows); Redo reapplies 2026-10-01
    await ledger.undo();
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBe('2026-10-01');

    await ledger.undo();
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBe(todayStr);
    expect(
      ledger.budgetOverview!.pools.find((p) => p.currency === 'EUR')!.unbudgetedOutflowTotal,
    ).toBe('0');

    await ledger.redo();
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBe('2026-10-01');
    expect(
      ledger.budgetOverview!.pools.find((p) => p.currency === 'EUR')!.unbudgetedOutflowTotal,
    ).toBe('120.00');

    // 4. Focusing an empty Start field in CurrencyPoolStrip must NOT silently persist Today
    target.querySelector<HTMLButtonElement>('[data-testid="budget-start-clear-btn"]')!.click();
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBeNull();
    const emptyStartInput = target.querySelector<HTMLInputElement>(
      'input[aria-label="Budget start date"]',
    )!;
    emptyStartInput.dispatchEvent(new Event('focus', { bubbles: true }));
    await flushAsync();
    expect(ledger.budgetOverview!.budgetStartDate).toBeNull();

    // 5. Onboarding modal preserves an external budgetStartDate edit made while the modal is open
    await ledger.setAccountsOnBudget(
      ledger.budgetOverview!.onBudgetAccounts.map((name) => ({ name, onBudget: false })),
    );
    await flushAsync();
    expect(ledger.budgetOverview!.onBudgetAccounts).toEqual([]);
    expect(ledger.budgetOverview!.budgetStartDate).toBeNull();

    target
      .querySelector<HTMLButtonElement>('[data-testid="onboarding-choose-accounts-btn"]')!
      .click();
    await flushAsync();
    expect(document.querySelector('[data-testid="onboarding-budget-start-section"]')).toBeTruthy();

    // Select an account, then externally set start_date and refresh while modal stays open
    const cmbCheckbox = document.querySelector<HTMLInputElement>(
      '[data-testid="on-budget-checkbox-Assets:Bank:CMB"]',
    )!;
    cmbCheckbox.click();
    flushSync();

    await ledger.api.setBudgetStartDate(
      '2026-10-15',
      (await ledger.api.getWorkspaceSummary()).snapshotVersion,
    );
    await ledger.refreshBudgetOverview();
    await flushAsync();

    // Save without touching Start Date -> must preserve external 2026-10-15!
    document
      .querySelector<HTMLButtonElement>('[data-testid="save-on-budget-accounts-btn"]')!
      .click();
    await flushAsync();
    expect(document.querySelector('[data-testid="on-budget-accounts-modal"]')).toBeNull();
    expect(ledger.budgetOverview!.onBudgetAccounts).toContain('Assets:Bank:CMB');
    expect(ledger.budgetOverview!.budgetStartDate).toBe('2026-10-15');
  });
});

test('a payment with an explicit CNY expense needs no confirmation in the envelope details', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-12-10');
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  await ledger.saveTransaction({
    id: null,
    date: '2026-12-09',
    kind: 'exchange',
    status: 'cleared',
    project: null,
    tags: [],
    memo: 'Dinner',
    postings: [
      {
        account: 'Assets:Bank:USD',
        amount: '-6',
        currency: 'USD',
        payee: null,
        tags: [],
        memo: null,
      },
      {
        account: 'Expenses:Food:Dining',
        amount: '40',
        currency: 'CNY',
        payee: null,
        tags: [],
        memo: null,
      },
    ],
  });
  await flushAsync();
  openEnvelope(target, 2026090180000102);
  target
    .querySelector<HTMLButtonElement>('[data-testid="envelope-payments-2026090180000102"]')!
    .click();
  await flushAsync(10);
  expect(document.querySelector('[data-testid="automatic-settlement"]')?.textContent).toContain(
    'Auto-settled',
  );
  expect(
    document.querySelector('[data-testid="settlement-modal"] time')?.getAttribute('datetime'),
  ).toBe('2026-12-09');
  expect(document.querySelector('[data-testid="settlement-modal"] input[type=date]')).toBeNull();
  expect(document.querySelector('[data-testid="payment-balance"]')?.textContent).toContain('→');
  const details = document.querySelector('[aria-label="Payment details"]')!;
  expect(
    details.querySelector('[data-testid="payment-expense"]')?.textContent?.replace(/\s+/g, ' '),
  ).toContain('40.00 CNY');
  expect(details.textContent).toContain('Expenses:Food:Dining');
  expect([...details.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
    'View transaction →',
  ]);
  expect(document.querySelector('[data-testid="settlement-confirm"]')).toBeNull();
  expect(
    document.querySelector('[data-testid="settlement-modal"] input[type=checkbox]'),
  ).toBeNull();
});

test('pricing a foreign payment settles it in a single confirmation', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-11-30');
  await ledger.refreshBudgetOverview();
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  await flushAsync();
  const queue = target.querySelector('[data-testid="budget-resolution-queue"]')!;
  queue.querySelector('summary')!.click();
  const button = [...queue.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Price'),
  )!;
  button.click();
  await flushAsync(10);
  const amount = document.querySelector<HTMLInputElement>(
    '[data-testid="settlement-target-amount"]',
  )!;
  expect(amount.value).toBe('');
  const review = document.querySelector<HTMLButtonElement>('[data-testid="settlement-review"]')!;
  expect(review.disabled).toBe(true);
  const quote = { currency: 'USD', rate: '7.2450', quoteDate: todayIso(), isStale: false };
  ledger.overview = { ...ledger.overview!, asOfDate: todayIso(), fxQuotes: [quote] };
  await flushAsync();
  const fill = document.querySelector<HTMLButtonElement>('[data-testid="settlement-fill-rate"]')!;
  expect(fill.textContent?.replace(/\s+/g, ' ')).toContain('289.80 CNY');
  expect(amount.value).toBe('');
  fill.click();
  flushSync();
  expect(amount.value).toBe('289.80');
  expect(review.disabled).toBe(false);
  expect(document.querySelector('[data-testid="settlement-confirm"]')).toBeNull();
  ledger.overview = { ...ledger.overview, fxQuotes: [{ ...quote, rate: null, quoteDate: null }] };
  await flushAsync();
  expect(document.querySelector('[data-testid="settlement-fill-rate"]')).toBeNull();
  expect(amount.value).toBe('289.80');
  amount.value = '280';
  amount.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(document.querySelector('[data-testid="settlement-modal"] output')?.textContent).toContain(
    '1 USD = 7 CNY',
  );
  expect(document.querySelector('[data-testid="settlement-confirm"]')).toBeNull();
  review.click();
  flushSync();
  const effective = document.querySelector<HTMLInputElement>(
    '[data-testid="settlement-modal"] input[type=date]',
  )!;
  effective.value = '2026-12-13';
  effective.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(
    document.querySelector('[data-testid="settlement-modal"] input[type=checkbox]'),
  ).toBeNull();
  const confirm = document.querySelector<HTMLButtonElement>('[data-testid="settlement-confirm"]')!;
  expect(confirm.disabled).toBe(true);
  await new Promise((r) => setTimeout(r, 160));
  await flushAsync();
  expect(document.querySelector('[data-testid="settlement-preview"]')?.textContent).toContain(
    'Ready CNY',
  );
  expect(confirm.disabled).toBe(false);
  confirm.click();
  await flushAsync(12);
  expect(document.querySelector('[data-testid="settlement-modal"]')).toBeNull();
  expect(
    (await ledger.api.getBudgetOverview({ asOfDate: '2026-12-12' })).pendingCounts.needsValue,
  ).toBe(1);
  expect(
    (await ledger.api.getBudgetOverview({ asOfDate: '2026-12-13' })).pendingCounts.needsValue,
  ).toBeUndefined();
});

test('finds envelopes across projects, preserves folded groups and returns from a keyboard-navigable detail', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-11-30');
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  await flushAsync();
  const general = target.querySelector<HTMLButtonElement>('[data-testid="scope-general"]')!;
  general.click();
  flushSync();
  expect(general.getAttribute('aria-expanded')).toBe('false');
  const search = target.querySelector<HTMLInputElement>('[aria-label="Find project or envelope"]')!;
  search.value = 'Food & Dining';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(target.querySelectorAll('[data-envelope-id]')).toHaveLength(1);
  openEnvelope(target, 2026090180000102);
  await flushAsync();
  expect(target.querySelector('[aria-label="Next envelope"]')?.hasAttribute('disabled')).toBe(true);
  expect(target.querySelector('[data-testid="envelope-detail"]')?.textContent).toContain(
    'Funding outlook',
  );
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await flushAsync();
  expect(target.querySelector('[data-testid="envelope-detail"]')).toBeNull();
  search.value = '';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(general.getAttribute('aria-expanded')).toBe('false');
  general.click();
  flushSync();
  openEnvelope(target, 2026090180000102);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await flushAsync();
  expect(target.querySelector('[data-testid="envelope-detail"] h1')?.textContent).toContain(
    'Commute',
  );
});

test('a foreign receipt stays pending until its payment shares balance and the review is confirmed', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-12-13');
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  expect(
    await ledger.saveTransaction({
      id: null,
      date: '2026-12-09',
      kind: 'exchange',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Supermarket',
      postings: [
        { account: 'Assets:Bank:USD', amount: '-42', currency: 'USD' },
        { account: 'Expenses:Food:Groceries', amount: '140', currency: 'CNY' },
        { account: 'Expenses:Housing:Cleaning', amount: '60', currency: 'CNY' },
      ].map((p) => ({ ...p, payee: null, tags: [], memo: null })),
    }),
  ).toBe(true);
  await flushAsync();
  const queue = target.querySelector('[data-testid="budget-resolution-queue"]')!;
  queue.querySelector('summary')!.click();
  [...queue.querySelectorAll('button')]
    .find((b) => b.textContent?.includes('All payments'))!
    .click();
  await flushAsync(10);
  const modal = document.querySelector('[data-testid="settlement-modal"]')!;
  function clickButton(name: string) {
    [...modal.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!.click();
    flushSync();
  }
  const page = await ledger.api.getBudgetResolutionItems({
    asOfDate: '2026-12-13',
    pending: true,
    limit: 1,
  });
  expect(page.pendingCount).toBe(2);
  expect(page.total).toBe(2);
  expect(page.memos[page.items[0]!.transactionId]).toBe('Supermarket');
  clickButton('Pending 2');
  await flushAsync(10);
  expect(modal.textContent).toContain('Expense (CNY)');
  expect(modal.textContent).toContain('Share (USD)');
  expect(modal.textContent).not.toContain('History');
  expect(
    modal.querySelector('[aria-label="Payment details"]')?.textContent?.match(/140\.00/g),
  ).toHaveLength(1);
  clickButton('Split payment');
  const shares = modal.querySelectorAll<HTMLInputElement>('table input');
  expect(shares.length).toBe(2);
  const review = modal.querySelector<HTMLButtonElement>('[data-testid="settlement-review"]')!;
  expect(review.disabled).toBe(true);
  clickButton('Split by cost');
  expect([...shares].map((s) => s.value)).toEqual(['29.40', '12.60']);
  expect(review.disabled).toBe(false);
  const enter = (value: string) => {
    shares[1]!.value = value;
    shares[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };
  enter('13');
  expect(modal.textContent?.replace(/\s+/g, ' ')).toContain('0.40 USD over');
  expect(review.disabled).toBe(true);
  enter('12');
  expect(modal.textContent?.replace(/\s+/g, ' ')).toContain('0.60 USD left');
  expect(review.disabled).toBe(true);
  enter('12.60');
  review.click();
  flushSync();
  clickButton('Edit split');
  expect(modal.querySelector<HTMLInputElement>('table input')!.value).toBe('29.40');
  clickButton('Review');
  const date = modal.querySelector<HTMLInputElement>('input[type=date]')!;
  date.value = '2026-12-13';
  date.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 160));
  await flushAsync();
  const lookup = async () =>
    (
      await ledger.api.getBudgetResolutionItems({
        asOfDate: '2026-12-13',
        transactionId: page.items[0]!.transactionId,
      })
    ).items[0]!;
  expect((await lookup()).history.length).toBe(0);
  clickButton('Confirm');
  await flushAsync(14);
  const result = await lookup();
  expect(result.statuses).toEqual(['settled', 'settled']);
  expect(result.history.length).toBe(1);
  expect(result.parts.map((p) => p.paidAmount)).toEqual(['29.40', '12.60']);
  expect(result.parts.map((p) => p.expenseAmount)).toEqual(['140', '60']);
});

test('projects overlapping the budget stay above folded out-of-period and closed projects', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-11-30');
  await ledger.setBudgetStartDate('2026-11-01');
  for (const [name, startDate, endDate] of [
    ['A future trip', '2026-12-01', null],
    ['A past trip', '2026-09-01', '2026-10-31'],
    ['First day', '2026-10-01', '2026-11-01'],
    ['Last day', '2026-11-30', null],
  ] as const) {
    await ledger.upsertProject({ name, startDate, endDate, status: 'active', description: null });
  }
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  await flushAsync();
  const scope = (name: string) =>
    target.querySelector<HTMLButtonElement>(`[data-testid="scope-project-${name}"]`)!;
  const order = () => [...target.querySelectorAll('[data-testid^="scope-project-"]')];
  for (const name of ['First day', 'Last day', 'Home Renovation 2026']) {
    expect(scope(name).getAttribute('aria-expanded')).toBe('true');
    expect(order().indexOf(scope(name))).toBeLessThan(order().indexOf(scope('A future trip')));
  }
  expect(order().at(-1)).toBe(scope('Tokyo Autumn Trip'));
  for (const name of ['A future trip', 'A past trip', 'Tokyo Autumn Trip']) {
    expect(scope(name).getAttribute('aria-expanded')).toBe('false');
  }
  const search = target.querySelector<HTMLInputElement>('[aria-label="Find project or envelope"]')!;
  for (const value of ['Tokyo', '']) {
    search.value = value;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(scope('Tokyo Autumn Trip').getAttribute('aria-expanded')).toBe(String(!!value));
  }
  scope('A past trip').click();
  flushSync();
  expect(scope('A past trip').getAttribute('aria-expanded')).toBe('true');
  await ledger.setBudgetAsOfDate('2026-12-01');
  await flushAsync();
  expect(scope('A future trip').getAttribute('aria-expanded')).toBe('true');
  expect(order().indexOf(scope('A future trip'))).toBeLessThan(
    order().indexOf(scope('A past trip')),
  );
});

test('period navigation, calendar, targets and overviews stay local to the recurring envelope', async () => {
  await ledger.init();
  await ledger.navigate('budgets');
  await ledger.setBudgetAsOfDate('2026-11-15');
  const target = mountTarget();
  mountedApps.push(mount(BudgetsPage, { target }));
  await flushAsync();
  openEnvelope(target, 2026090180000102);
  await envelopePlot(target);
  const detail = target.querySelector('[data-testid="envelope-detail"]')!;
  const click = (name: string) => {
    const button = [...detail.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name,
    )!;
    expect(button.disabled).toBe(false);
    button.click();
    flushSync();
  };
  const dates = () => detail.querySelector('.dates')!.textContent;
  const balance = () =>
    detail.querySelector('[data-testid="envelope-available-2026090180000102"]')!.textContent;
  const chart = () => detail.querySelector('[role="slider"]')!.getAttribute('aria-valuetext');
  const current = chart();
  click('Targets');
  expect(detail.querySelectorAll('.periods tbody tr')).toHaveLength(4);
  click('Previous period');
  expect(dates()).toContain('Oct 1 – Oct 31');
  expect(balance()).toBe('0.00');
  expect(chart()).toContain('Oct 31, 2026');
  click('Next period');
  expect(chart()).toBe(current);
  click('Next period');
  expect(dates()).toContain('Dec 1 – Dec 31');
  expect(detail.querySelector('.metrics')!.textContent).toContain('4,625.20');
  expect(detail.querySelector('.outlook')!.textContent).toContain('Period forecast');
  click('To date');
  expect(dates()).toContain('Sep 1 – Nov 15');
  expect(chart()).toContain('Target 10,500.00');
  expect(detail.querySelectorAll('.periods tbody tr')).toHaveLength(3);
  click('All periods');
  expect(balance()).toBe('4,625.20');
  expect(detail.querySelector('.metrics')!.textContent).toContain('14,000.00');
  click('Sep 1 – Sep 30, 2026');
  expect(detail.querySelector('[aria-label="Previous period"]')!.hasAttribute('disabled')).toBe(
    true,
  );
  const calendar = detail.querySelector<HTMLInputElement>('[aria-label="Jump to period"]')!;
  calendar.value = '2027-02-14';
  calendar.dispatchEvent(new Event('change', { bubbles: true }));
  flushSync();
  expect(dates()).toContain('Feb 1 – Feb 28, 2027');
  click('Current');
  expect(chart()).toBe(current);
  expect(ledger.budgetAsOfDate).toBe('2026-11-15');
  expect(detail.querySelector('h1')!.textContent).toBe('Food & Dining');
});

test('Autoallocate edits are dated, virtual and reviewable from the dashboard cutoff', async () => {
  await ledger.init();
  const originalFilter = { ...ledger.filter };
  const originalBudgetDate = ledger.budgetAsOfDate;
  const date = '2026-11-15';
  await ledger.setFilter({ dateTo: date });
  await ledger.setBudgetAsOfDate(date);
  await ledger.navigate('budgets');
  const target = mountTarget();
  mountedApps.push(mount(App, { target }));
  await flushAsync();
  const button = (id: string) =>
    document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const fill = (id: string, value: string) => {
    const input = document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };
  try {
    ledger.selectedBudgetCurrency = 'CNY';
    flushSync();
    button('new-envelope-btn').click();
    flushSync();
    fill('envelope-name-input', 'Auto test');
    fill('envelope-target-input', '100000000');
    button('envelope-mode-savings').click();
    button('envelope-auto-allocate').click();
    flushSync();
    expect(button('auto-allocate-effective').textContent).toContain('2026-11-01');
    button('save-envelope-btn').click();
    await flushAsync();
    const created = ledger.budgetOverview!.envelopes.find((e) => e.name === 'Auto test')!;
    expect(created.autoAllocateRules).toEqual([{ from: '2026-11-01', target: '100000000' }]);
    expect(Number(created.autoAllocationShortfall)).toBeGreaterThan(0);
    expect(await ledger.api.getBudgetAllocations({ envelopeId: created.id })).toEqual([]);
    expect(button('envelope-row-' + created.id).textContent).toContain('Autoallocate shortfall');

    await ledger.setBudgetAsOfDate('2026-12-20');
    await ledger.navigate('dashboard');
    await flushAsync();
    const audit = 'dashboard-auto-allocate-' + created.id;
    expect(button(audit).textContent).toContain(date);
    button(audit).click();
    await flushAsync();
    expect(ledger.budgetAsOfDate).toEqual(date);
    expect(button('envelope-funding-notice').textContent).toContain('Autoallocate shortfall');

    await ledger.setBudgetAsOfDate('2026-12-20');
    await flushAsync();
    button('envelope-edit-' + created.id).click();
    flushSync();
    button('envelope-auto-allocate').click();
    flushSync();
    button('save-envelope-btn').click();
    await flushAsync();
    const updated = ledger.budgetOverview!.envelopes.find((e) => e.id === created.id)!;
    expect(updated.autoAllocateRules).toEqual([
      { from: '2026-11-01', target: '100000000' },
      { from: '2026-12-01', target: null },
    ]);
    expect(updated.autoAllocations).toEqual(created.autoAllocations);
    expect(isZeroWire(updated.autoAllocationShortfall!)).toBe(true);
    await ledger.navigate('dashboard');
    await ledger.setFilter({ dateTo: '2026-12-20' });
    await flushAsync();
    expect(button(audit)).toBeNull();
  } finally {
    await ledger.setFilter(originalFilter);
    await ledger.setBudgetAsOfDate(originalBudgetDate);
  }
});

test('cash activity loads one page on expansion and drops obsolete results on range change', async () => {
  await ledger.init();
  const asOfDate = '2026-11-30';
  await ledger.setBudgetAsOfDate(asOfDate);
  await ledger.navigate('budgets');
  const { snapshotVersion, pools } = ledger.budgetOverview!;
  const charts: BudgetCashFlowRequest[] = [];
  const pages: BudgetCashActivityRequest[] = [];
  const { getBudgetCashFlow, getBudgetCashActivity } = ledger.api;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => (release = resolve));
  try {
    ledger.api.getBudgetCashFlow = async (input) => {
      charts.push(input);
      return {
        asOfDate,
        snapshotVersion,
        series: pools.map(({ currency }) => ({
          currency,
          opening: '0',
          points: [{ date: asOfDate, values: ['0', '0', '0'] }],
        })),
      };
    };
    ledger.api.getBudgetCashActivity = async (input) => {
      pages.push(input);
      const { offset, horizon } = input;
      if (pages.length === 3) await delayed;
      return {
        asOfDate,
        snapshotVersion: pages.length === 5 ? snapshotVersion + 1 : snapshotVersion,
        total: 102,
        rows: Array.from({ length: offset === 0 ? 100 : 2 }, (_, i) => ({
          date: !offset && !i ? '2026-12-01' : asOfDate,
          name: 'Row ' + (i + offset) + ' / ' + horizon,
          amount: '1',
          transactionId: null,
          series: 1,
        })),
      };
    };
    const target = mountTarget();
    mountedApps.push(mount(BudgetsPage, { target }));
    await flushAsync();
    const initial = { asOfDate, expectedVersion: snapshotVersion, horizon: 90 };
    expect(charts).toEqual([initial]);
    expect(pages).toEqual([]);

    const pool = target.querySelector<HTMLElement>('#flow-CNY')!;
    pool.querySelector('button')!.click();
    await flushAsync();
    expect(pages).toEqual([{ ...initial, currency: 'CNY', offset: 0, limit: 100 }]);
    expect(pool.querySelectorAll('.move')).toHaveLength(100);
    expect(pool.textContent).toContain('Upcoming');
    expect(pool.textContent).toContain('Posted');
    const next = () => pool.querySelector<HTMLButtonElement>('nav button:last-child')!;
    next().click();
    await flushAsync();
    expect(pages[1]?.offset).toBe(100);
    expect(next().disabled).toBe(true);
    const rows = pool.querySelectorAll('.move');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Row 100 / 90');
    expect(rows[1]?.textContent).toContain('Row 101 / 90');

    pool.querySelector<HTMLButtonElement>('nav button')!.click();
    await flushAsync();
    const range = target.querySelector<HTMLSelectElement>('[aria-label="Cash flow range"]')!;
    range.value = '30';
    range.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAsync();
    release();
    await flushAsync();
    expect(pages[3]).toEqual({ ...initial, horizon: 30, currency: 'CNY', offset: 0, limit: 100 });
    expect(pool.textContent).toContain('Row 0 / 30');
    expect(pool.textContent).not.toContain('Row 0 / 90');

    next().click();
    await flushAsync();
    expect(pool.querySelector('[role="alert"]')?.textContent).toContain('Refresh');
    expect(pool.querySelectorAll('.move')).toHaveLength(0);
    pool.querySelector<HTMLButtonElement>('[role="alert"] + button')!.click();
    await flushAsync();
    expect(pool.textContent).toContain('Row 100 / 30');
  } finally {
    release();
    ledger.api.getBudgetCashFlow = getBudgetCashFlow;
    ledger.api.getBudgetCashActivity = getBudgetCashActivity;
  }
});
