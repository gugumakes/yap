import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  LazyDemoLedgerClient,
  TAURI_IPC_COMMANDS,
  TAURI_IPC_EVENTS,
  TauriLedgerClient,
} from './client';
import { DemoLedgerBackend } from './mockBackend';
import { EMPTY_REGISTER_FILTER } from './types';

function assertCamelCaseKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((v, idx) => assertCamelCaseKeys(v, `${path}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      expect(key).not.toContain('_');
      assertCamelCaseKeys(val, `${path}.${key}`);
    }
  }
}

describe('P2.6: IPC JSON Serialization Contract & Production Tauri Envelopes', () => {
  test('declares exact snake_case Tauri commands matching the Rust command registry and 3 event channels', () => {
    const expectedCommands = [
      'apply_budget_resolution',
      'auto_balance_postings',
      'close_project',
      'create_balance_assertion',
      'create_budget_allocations_batch',
      'create_transactions_batch',
      'delete_balance_assertion',
      'delete_budget_allocation',
      'delete_budget_envelope',
      'delete_project_budget_cap',
      'delete_transaction',
      'get_account_tree',
      'get_activity_analytics',
      'get_autocomplete_catalog',
      'get_budget_allocations',
      'get_budget_cash_activity',
      'get_budget_cash_flow',
      'get_budget_overview',
      'get_budget_resolution_items',
      'get_cashflow_analytics',
      'get_fx_history',
      'get_git_backup_status',
      'get_hierarchy_breakdown',
      'get_net_worth_analytics',
      'get_overview',
      'get_register_archive_index',
      'get_register_filter_options',
      'get_workspace_summary',
      'init_git_backup',
      'open_workspace_in_folder',
      'open_workspace_in_terminal',
      'preview_budget_impact',
      'preview_budget_resolution',
      'preview_close_project',
      'query_register',
      'redo_last_action',
      'reload_workspace',
      'resolve_git_conflict',
      'set_accounts_on_budget',
      'set_budget_start_date',
      'switch_workspace',
      'sync_git_backup_now',
      'sync_latest_fx_rates',
      'undo_last_action',
      'update_git_backup_settings',
      'upsert_budget_allocation',
      'upsert_budget_envelope',
      'upsert_project',
      'upsert_project_budget_cap',
      'upsert_project_with_caps',
      'upsert_transaction',
    ];
    expect(Object.values(TAURI_IPC_COMMANDS).sort()).toEqual(expectedCommands);
    for (const [method, command] of Object.entries(TAURI_IPC_COMMANDS)) {
      expect(command).toBe(method.replace(/[A-Z]/g, (letter) => '_' + letter.toLowerCase()));
    }

    const rust = (path: string) => readFileSync(resolve(import.meta.dir, '../..', path), 'utf8');
    const host = rust('src-tauri/src/desktop.rs');
    const service = rust('crates/ledger-app/src/service.rs');
    const commands = /^host_commands!\s*\{([\s\S]*?)^\}/m.exec(service)![1]!;
    // The two local dialogs and both groups from ledger_commands! must be registered.
    const collect = /collect_commands!\[([\s\S]*?)\]/.exec(host)![1]!;
    expect(collect).toContain('commands::$sync');
    expect(collect).toContain('commands::$async');
    const names = [
      ...collect.matchAll(/commands::([a-z0-9_]+)/g),
      ...commands.matchAll(/^\s+([a-z0-9_]+)\([^()]*\)\s*->/gm),
    ];
    expect(names.map((match) => match[1]!).sort()).toEqual(expectedCommands);

    expect(TAURI_IPC_EVENTS).toEqual({
      snapshotPublished: 'ledger:snapshot-published',
      validityChanged: 'ledger:validity-changed',
      gitBackupStatusChanged: 'git-backup:status-changed',
    });
  });

  test('TauriLedgerClient dispatches exact production invoke envelopes and event channels', async () => {
    const invokeCalls: { cmd: string; args: unknown }[] = [];
    const listenCalls: string[] = [];

    mock.module('@tauri-apps/api/core', () => ({
      invoke: async (cmd: string, args?: unknown) => {
        invokeCalls.push({ cmd, args });
        return {};
      },
    }));

    mock.module('@tauri-apps/api/event', () => ({
      listen: async (event: string, _cb: unknown) => {
        listenCalls.push(event);
        return () => {};
      },
    }));

    const client = new TauriLedgerClient();

    await client.getWorkspaceSummary();
    await client.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    await client.getAccountTree({ asOfDate: '2026-11-29' });
    const req = {
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 50,
      sortDirection: 'desc' as const,
    };
    await client.queryRegister(req);
    const archiveReq = {
      filter: EMPTY_REGISTER_FILTER,
      sortDirection: 'desc' as const,
    };
    await client.getRegisterArchiveIndex(archiveReq);
    await client.getRegisterFilterOptions(req.filter, null);
    await client.getAutocompleteCatalog();
    const txInput = {
      id: null,
      date: '2026-11-29',
      kind: 'standard' as const,
      status: 'cleared' as const,
      project: null,
      tags: ['daily'],
      memo: 'Wire test',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-10.00',
          currency: 'CNY',
          payee: 'Shop',
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '10.00',
          currency: 'CNY',
          payee: 'Shop',
          tags: [],
          memo: null,
        },
      ],
    };
    await client.upsertTransaction(txInput, 3);
    const batchInput = {
      sourceTxUpdate: null,
      transactions: [txInput],
      description: 'Installment plan',
    };
    await client.createTransactionsBatch(batchInput, 3);
    await client.deleteTransaction(2026112912345001, 3);
    const balInput = {
      date: '2026-11-29',
      account: 'Assets:Bank:CMB',
      amount: '1000.00',
      currency: 'CNY',
    };
    await client.createBalanceAssertion(balInput);
    await client.deleteBalanceAssertion(2026112912345002);
    await client.undoLastAction();
    await client.redoLastAction();
    await client.reloadWorkspace();
    await client.switchWorkspace();
    const abReq = {
      postings: [
        { amount: '22.3 + 22.4', currency: 'AUD' },
        { amount: '', currency: '' },
      ],
      targetIndex: 1,
      kind: 'standard' as const,
    };
    await client.autoBalancePostings(abReq);
    await client.syncLatestFxRates();
    await client.getCashflowAnalytics({
      asOfDate: '2026-11-29',
      rangeMonths: 12,
      sankeyDepth: 2,
    });
    await client.getHierarchyBreakdown({
      asOfDate: '2026-11-29',
      rootType: 'expenses',
    });
    await client.getNetWorthAnalytics({
      asOfDate: '2026-11-29',
      rangeMonths: 12,
      groupBy: 'category',
    });
    await client.getActivityAnalytics({
      asOfDate: '2026-11-29',
      year: 2026,
      dimension: 'project',
      selectedProject: 'Tokyo Autumn Trip',
      upcomingMonths: 6,
    });
    await client.getFxHistory({
      currency: 'USD',
      asOfDate: '2026-11-29',
      rangeMonths: 12,
    });
    await client.getGitBackupStatus();
    await client.initGitBackup();
    await client.initGitBackup(true);
    const gitSettings = {
      enabled: true,
      autoCommitDebounceSeconds: 15,
      autoSyncIntervalMinutes: 5,
    };
    await client.updateGitBackupSettings(gitSettings);
    await client.syncGitBackupNow();
    await client.resolveGitConflict('merge');
    await client.openWorkspaceInTerminal();
    await client.openWorkspaceInFolder();
    const detail = { asOfDate: '2026-11-30', status: 'needsValue' as const, limit: 50 };
    const { items } = await new DemoLedgerBackend().getBudgetResolutionItems(detail);
    const item = items[0]!;
    const request = {
      expectedVersion: 3,
      asOfDate: detail.asOfDate,
      changes: [
        {
          transactionId: item.transactionId,
          sourceHash: item.sourceHash,
          effectiveDate: detail.asOfDate,
          parts: item.parts,
        },
      ],
    };
    const impact = {
      expectedVersion: 3,
      asOfDate: detail.asOfDate,
      kind: 'startDate' as const,
      payload: { startDate: null },
    };
    assertCamelCaseKeys(request);
    expect(request.changes[0]!.parts[0]!.targetAmount).toBeNull();
    expect(request.changes[0]!.parts[0]!.paidAmount).toBe('40.00');
    const cashFlow = { asOfDate: detail.asOfDate, expectedVersion: 3, horizon: 90 };
    const activity = { ...cashFlow, currency: 'USD', offset: 100, limit: 100 };
    await client.getBudgetCashFlow(cashFlow);
    await client.getBudgetCashActivity(activity);
    await client.getBudgetResolutionItems(detail);
    await client.previewBudgetResolution(request);
    await client.applyBudgetResolution(request);
    await client.previewBudgetImpact(impact);
    await client.getBudgetOverview({ asOfDate: '2026-11-29' });
    const allocFilter = { generalOnly: true, currency: 'CNY' };
    await client.getBudgetAllocations(allocFilter);
    const projectInput = {
      name: 'Home Renovation 2026',
      status: 'active' as const,
      startDate: '2026-09-01',
      endDate: null,
      description: 'Kitchen & study upgrades',
    };
    await client.upsertProject(projectInput);
    const projectWithCapsInput = {
      project: projectInput,
      caps: [{ project: 'Home Renovation 2026', currency: 'CNY', target: '25000.00' }],
    };
    await client.upsertProjectWithCaps(projectWithCapsInput);
    const previewCloseProjectInput = {
      name: 'Home Renovation 2026',
      closeDate: '2026-11-30',
      endDate: '2026-11-30',
    };
    await client.previewCloseProject(previewCloseProjectInput);
    const closeProjectInput = {
      name: 'Home Renovation 2026',
      status: 'completed' as const,
      endDate: '2026-11-30',
      closeDate: '2026-11-30',
      sweepRemainingBalances: true,
    };
    await client.closeProject(closeProjectInput, 3);
    const onBudgetUpdates = [{ name: 'Assets:Bank:CMB', onBudget: true }];
    await client.setAccountsOnBudget(onBudgetUpdates, undefined, 3);
    await client.setAccountsOnBudget(onBudgetUpdates, '2026-12-11', 3);
    await client.setBudgetStartDate('2026-11-01', 3);
    const envelopeInput = {
      id: null,
      name: 'Dining Out',
      project: null,
      currency: 'CNY',
      categories: ['Expenses:Food:Dining'],
      matchAllOutflows: false,
      cadence: { kind: 'months' as const, count: 1, anchor: '2026-11-01' },
      target: '2000.00',
      autoAllocateRules: [
        { from: '2026-11-01', target: '1800.25' },
        { from: '2027-01-01', target: null },
      ],
      archived: false,
    };
    await client.upsertBudgetEnvelope(envelopeInput, 3);
    await client.deleteBudgetEnvelope(2026112912345099, 3);
    const capInput = {
      project: 'Home Renovation 2026',
      currency: 'CNY',
      target: '25000.00',
    };
    await client.upsertProjectBudgetCap(capInput);
    await client.deleteProjectBudgetCap('Home Renovation 2026', 'CNY');
    const allocInput = {
      id: null,
      date: '2026-11-01',
      currency: 'CNY',
      fromEnvelope: null,
      toEnvelope: 2026110112345001,
      amount: '2000.00',
      memo: 'Monthly dining funding',
    };
    await client.upsertBudgetAllocation(allocInput, 3);
    await client.deleteBudgetAllocation(2026110112345002, 3);
    await client.createBudgetAllocationsBatch(
      {
        allocations: [allocInput],
        description: 'Fund November targets',
      },
      3,
    );

    const unsub = await client.subscribeEvents({
      onSnapshotPublished: () => {},
      onValidityChanged: () => {},
      onGitBackupStatusChanged: () => {},
    });
    unsub();

    expect(invokeCalls).toEqual([
      { cmd: 'get_workspace_summary', args: { locale: 'en-US' } },
      {
        cmd: 'get_overview',
        args: { asOfDate: '2026-11-29', month: '2026-11', filter: null, rangeMonths: null },
      },
      { cmd: 'get_account_tree', args: { asOfDate: '2026-11-29', filter: null } },
      { cmd: 'query_register', args: { request: req } },
      { cmd: 'get_register_archive_index', args: { request: archiveReq } },
      { cmd: 'get_register_filter_options', args: { filter: req.filter, asOfDate: null } },
      { cmd: 'get_autocomplete_catalog', args: undefined },
      { cmd: 'upsert_transaction', args: { expectedVersion: 3, input: txInput } },
      { cmd: 'create_transactions_batch', args: { expectedVersion: 3, input: batchInput } },
      { cmd: 'delete_transaction', args: { expectedVersion: 3, id: 2026112912345001 } },
      { cmd: 'create_balance_assertion', args: { input: balInput } },
      { cmd: 'delete_balance_assertion', args: { id: 2026112912345002 } },
      { cmd: 'undo_last_action', args: undefined },
      { cmd: 'redo_last_action', args: undefined },
      { cmd: 'reload_workspace', args: undefined },
      { cmd: 'switch_workspace', args: { locale: 'en-US' } },
      { cmd: 'auto_balance_postings', args: { request: abReq } },
      { cmd: 'sync_latest_fx_rates', args: undefined },
      {
        cmd: 'get_cashflow_analytics',
        args: {
          asOfDate: '2026-11-29',
          filter: null,
          rangeMonths: 12,
          sankeyDepth: 2,
        },
      },
      {
        cmd: 'get_hierarchy_breakdown',
        args: {
          asOfDate: '2026-11-29',
          filter: null,
          rootType: 'expenses',
        },
      },
      {
        cmd: 'get_net_worth_analytics',
        args: {
          asOfDate: '2026-11-29',
          filter: null,
          rangeMonths: 12,
          groupBy: 'category',
        },
      },
      {
        cmd: 'get_activity_analytics',
        args: {
          asOfDate: '2026-11-29',
          filter: null,
          year: 2026,
          dimension: 'project',
          selectedProject: 'Tokyo Autumn Trip',
          upcomingMonths: 6,
        },
      },
      {
        cmd: 'get_fx_history',
        args: {
          currency: 'USD',
          asOfDate: '2026-11-29',
          rangeMonths: 12,
        },
      },
      { cmd: 'get_git_backup_status', args: undefined },
      { cmd: 'init_git_backup', args: { allowNested: false } },
      { cmd: 'init_git_backup', args: { allowNested: true } },
      { cmd: 'update_git_backup_settings', args: { settings: gitSettings } },
      { cmd: 'sync_git_backup_now', args: undefined },
      { cmd: 'resolve_git_conflict', args: { action: 'merge' } },
      { cmd: 'open_workspace_in_terminal', args: undefined },
      { cmd: 'open_workspace_in_folder', args: undefined },
      { cmd: 'get_budget_cash_flow', args: { input: cashFlow } },
      { cmd: 'get_budget_cash_activity', args: { input: activity } },
      { cmd: 'get_budget_resolution_items', args: { input: detail } },
      { cmd: 'preview_budget_resolution', args: { input: request } },
      { cmd: 'apply_budget_resolution', args: { input: request } },
      { cmd: 'preview_budget_impact', args: { input: impact } },
      { cmd: 'get_budget_overview', args: { asOfDate: '2026-11-29' } },
      { cmd: 'get_budget_allocations', args: { filter: allocFilter } },
      { cmd: 'upsert_project', args: { input: projectInput } },
      { cmd: 'upsert_project_with_caps', args: { input: projectWithCapsInput } },
      { cmd: 'preview_close_project', args: { input: previewCloseProjectInput } },
      { cmd: 'close_project', args: { expectedVersion: 3, input: closeProjectInput } },
      {
        cmd: 'set_accounts_on_budget',
        args: { expectedVersion: 3, updates: onBudgetUpdates, budgetStartDate: null },
      },
      {
        cmd: 'set_accounts_on_budget',
        args: { expectedVersion: 3, updates: onBudgetUpdates, budgetStartDate: '2026-12-11' },
      },
      { cmd: 'set_budget_start_date', args: { expectedVersion: 3, startDate: '2026-11-01' } },
      { cmd: 'upsert_budget_envelope', args: { expectedVersion: 3, input: envelopeInput } },
      { cmd: 'delete_budget_envelope', args: { expectedVersion: 3, id: 2026112912345099 } },
      { cmd: 'upsert_project_budget_cap', args: { input: capInput } },
      {
        cmd: 'delete_project_budget_cap',
        args: { project: 'Home Renovation 2026', currency: 'CNY' },
      },
      { cmd: 'upsert_budget_allocation', args: { expectedVersion: 3, input: allocInput } },
      { cmd: 'delete_budget_allocation', args: { expectedVersion: 3, id: 2026110112345002 } },
      {
        cmd: 'create_budget_allocations_batch',
        args: {
          expectedVersion: 3,
          allocations: [allocInput],
          description: 'Fund November targets',
        },
      },
    ]);

    expect(listenCalls).toEqual([
      'ledger:snapshot-published',
      'ledger:validity-changed',
      'git-backup:status-changed',
    ]);
  });

  test('serialized JSON payloads preserve camelCase keys, WireDecimal strings, and safe-int IDs', async () => {
    const api = new DemoLedgerBackend();

    const summary = JSON.parse(JSON.stringify(await api.getWorkspaceSummary()));
    const overview = JSON.parse(
      JSON.stringify(await api.getOverview({ asOfDate: '2026-11-29', month: '2026-11' })),
    );
    const tree = JSON.parse(JSON.stringify(await api.getAccountTree({ asOfDate: '2026-11-29' })));
    const register = JSON.parse(
      JSON.stringify(
        await api.queryRegister({
          filter: EMPTY_REGISTER_FILTER,
          offset: 0,
          limit: 50,
          sortDirection: 'desc',
        }),
      ),
    );
    const archiveIndex = JSON.parse(
      JSON.stringify(
        await api.getRegisterArchiveIndex({
          filter: EMPTY_REGISTER_FILTER,
          sortDirection: 'desc',
        }),
      ),
    );
    const catalog = JSON.parse(JSON.stringify(await api.getAutocompleteCatalog()));
    const abRes = JSON.parse(
      JSON.stringify(
        await api.autoBalancePostings({
          postings: [
            { amount: '22.3 + 22.4', currency: 'AUD' },
            { amount: '', currency: '' },
          ],
          targetIndex: 1,
          kind: 'standard',
        }),
      ),
    );

    const fxSyncRes = JSON.parse(JSON.stringify(await api.syncLatestFxRates()));
    const cashflowAnalytics = JSON.parse(
      JSON.stringify(
        await api.getCashflowAnalytics({
          asOfDate: '2026-11-29',
          rangeMonths: 12,
          sankeyDepth: 2,
        }),
      ),
    );
    const hierarchyBreakdown = JSON.parse(
      JSON.stringify(
        await api.getHierarchyBreakdown({
          asOfDate: '2026-11-29',
          rootType: 'expenses',
        }),
      ),
    );
    const netWorthAnalytics = JSON.parse(
      JSON.stringify(
        await api.getNetWorthAnalytics({
          asOfDate: '2026-11-29',
          rangeMonths: 12,
          groupBy: 'category',
        }),
      ),
    );
    const activityAnalytics = JSON.parse(
      JSON.stringify(
        await api.getActivityAnalytics({
          asOfDate: '2026-11-29',
          year: 2026,
          dimension: 'project',
          selectedProject: 'Tokyo Autumn Trip',
          upcomingMonths: 6,
        }),
      ),
    );
    const fxHistory = JSON.parse(
      JSON.stringify(
        await api.getFxHistory({
          currency: 'USD',
          asOfDate: '2026-11-29',
          rangeMonths: 12,
        }),
      ),
    );
    const gitInitial = JSON.parse(JSON.stringify(await api.getGitBackupStatus()));
    const gitInited = JSON.parse(JSON.stringify(await api.initGitBackup()));
    const gitUpdated = JSON.parse(
      JSON.stringify(
        await api.updateGitBackupSettings({
          enabled: true,
          autoCommitDebounceSeconds: 45,
          autoSyncIntervalMinutes: 15,
        }),
      ),
    );
    const gitSynced = JSON.parse(JSON.stringify(await api.syncGitBackupNow()));
    api.setDemoGitDivergence('diverged-mergeable');
    const gitDiverged = JSON.parse(JSON.stringify(await api.getGitBackupStatus()));
    const gitResolved = JSON.parse(JSON.stringify(await api.resolveGitConflict('merge')));
    const budgetOverview = JSON.parse(
      JSON.stringify(await api.getBudgetOverview({ asOfDate: '2026-11-29' })),
    );
    const budgetAllocations = JSON.parse(JSON.stringify(await api.getBudgetAllocations(null)));

    assertCamelCaseKeys(summary);
    assertCamelCaseKeys(overview);
    assertCamelCaseKeys(tree);
    assertCamelCaseKeys(register);
    assertCamelCaseKeys(archiveIndex);
    assertCamelCaseKeys(catalog);
    assertCamelCaseKeys(abRes);
    assertCamelCaseKeys(fxSyncRes);
    assertCamelCaseKeys(cashflowAnalytics);
    assertCamelCaseKeys(hierarchyBreakdown);
    assertCamelCaseKeys(netWorthAnalytics);
    assertCamelCaseKeys(activityAnalytics);
    assertCamelCaseKeys(fxHistory);
    assertCamelCaseKeys(gitInitial);
    assertCamelCaseKeys(gitInited);
    assertCamelCaseKeys(gitUpdated);
    assertCamelCaseKeys(gitSynced);
    assertCamelCaseKeys(gitDiverged);
    assertCamelCaseKeys(gitResolved);
    assertCamelCaseKeys(budgetOverview);
    assertCamelCaseKeys(budgetAllocations);

    expect(gitInitial.phase).toBe('disabled');
    expect(Number.isSafeInteger(gitInitial.statusVersion)).toBe(true);
    expect(gitInitial.statusVersion).toBeGreaterThanOrEqual(1);
    expect(gitInited.repoInitialized).toBe(true);
    expect(gitInited.statusVersion).toBeGreaterThan(gitInitial.statusVersion);
    expect(gitUpdated.settings.autoCommitDebounceSeconds).toBe(45);
    expect(gitUpdated.settings.autoSyncIntervalMinutes).toBe(15);
    expect(gitUpdated.statusVersion).toBeGreaterThan(gitInited.statusVersion);
    expect(gitSynced.phase).toBe('local-only');
    expect(gitSynced.statusVersion).toBeGreaterThan(gitUpdated.statusVersion);
    expect(gitDiverged.phase).toBe('diverged-mergeable');
    expect(gitDiverged.mutationsLocked).toBe(true);
    expect(gitDiverged.divergence.canAutoMerge).toBe(true);
    expect(gitDiverged.statusVersion).toBeGreaterThan(gitSynced.statusVersion);
    expect(gitResolved.mutationsLocked).toBe(false);
    expect(gitResolved.lastBackupBranch).toMatch(/^yap-backup\/local-/);
    expect(gitResolved.statusVersion).toBeGreaterThan(gitDiverged.statusVersion);

    expect(typeof cashflowAnalytics.totalIncome.amount).toBe('string');
    expect(typeof cashflowAnalytics.totalExpenses.amount).toBe('string');
    expect(Array.isArray(cashflowAnalytics.sankeyNodes)).toBe(true);
    expect(Array.isArray(cashflowAnalytics.sankeyLinks)).toBe(true);
    expect(typeof hierarchyBreakdown.root.total.amount).toBe('string');
    expect(Array.isArray(hierarchyBreakdown.currencyExposure)).toBe(true);
    expect(Array.isArray(netWorthAnalytics.assetSeriesKeys)).toBe(true);
    expect(Array.isArray(netWorthAnalytics.points)).toBe(true);
    expect(Array.isArray(netWorthAnalytics.points[0]?.assetSlices)).toBe(true);
    expect(Array.isArray(activityAnalytics.dailyCalendar)).toBe(true);
    expect(Array.isArray(activityAnalytics.dimensionItems)).toBe(true);
    expect(activityAnalytics.projectDetail?.project).toBe('Tokyo Autumn Trip');
    expect(fxHistory.baseCurrency).toBe('USD');
    expect(Array.isArray(fxHistory.points)).toBe(true);
    expect(typeof fxHistory.points[0]?.rate).toBe('string');
    expect(Array.isArray(overview.fxQuotes)).toBe(true);
    expect(fxSyncRes.syncedCount).toBeGreaterThan(0);
    expect(fxSyncRes.priceFile).toMatch(/^prices\/\d{4}\.toml$/);
    expect(abRes).toEqual({ kind: 'filled', currency: 'AUD', amount: '-44.7' });
    expect('autofillCurrency' in catalog.accounts[0]).toBe(true);
    expect(typeof catalog.accounts[0].onBudget).toBe('boolean');
    expect(typeof tree[0].onBudget).toBe('boolean');
    expect(Number.isSafeInteger(budgetOverview.snapshotVersion)).toBe(true);
    expect(Array.isArray(budgetOverview.pools)).toBe(true);
    expect(budgetOverview.pools.length).toBeGreaterThan(0);
    expect(typeof budgetOverview.pools[0].readyToAssign).toBe('string');
    expect(Array.isArray(budgetOverview.envelopes)).toBe(true);
    expect(Array.isArray(budgetAllocations)).toBe(true);

    expect(Number.isSafeInteger(summary.snapshotVersion)).toBe(true);
    expect(summary.ownerMode).toBe(false);
    expect(Number.isSafeInteger(register.snapshotVersion)).toBe(true);
    expect(Number.isSafeInteger(archiveIndex.snapshotVersion)).toBe(true);
    expect(archiveIndex.totalCount).toBe(register.totalCount);
    expect(archiveIndex.years).toEqual([2026]);
    expect(archiveIndex.months.map((m: { yearMonth: string }) => m.yearMonth)).toEqual([
      '2026-11',
      '2026-10',
      '2026-09',
    ]);

    expect(typeof overview.assets.amount).toBe('string');
    expect(typeof overview.liabilities.amount).toBe('string');
    expect(typeof overview.netWorth.amount).toBe('string');
    for (const entry of overview.assets.nativeBreakdown) {
      expect(typeof entry.amount).toBe('string');
    }

    for (const row of register.rows) {
      if (row.kind === 'transaction') {
        expect(Number.isSafeInteger(row.transaction.id)).toBe(true);
        expect(row.transaction.id).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
        for (const p of row.transaction.postings) {
          expect(typeof p.amount).toBe('string');
        }
      } else if (row.kind === 'balance') {
        expect(Number.isSafeInteger(row.balanceAssertion.id)).toBe(true);
        expect(typeof row.balanceAssertion.expected).toBe('string');
        expect(typeof row.balanceAssertion.actual).toBe('string');
        expect(typeof row.balanceAssertion.difference).toBe('string');
      }
    }
  });
});

describe('LazyDemoLedgerClient cold-start lifecycle', () => {
  test('clears rejected load promise so subsequent retries recover cleanly', async () => {
    let attempts = 0;
    const client = new LazyDemoLedgerClient(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('transient chunk failure');
      }
      return new DemoLedgerBackend();
    });

    await expect(client.getWorkspaceSummary()).rejects.toThrow('transient chunk failure');
    expect(attempts).toBe(1);

    const summary = await client.getWorkspaceSummary();
    expect(attempts).toBe(2);
    expect(summary.health.mutationsLocked).toBe(false);
  });

  test('preserves call order between cold-start subscribeEvents and setDemoHealthMode', async () => {
    let resolveBackend!: (backend: DemoLedgerBackend) => void;
    const client = new LazyDemoLedgerClient(
      () =>
        new Promise<DemoLedgerBackend>((resolve) => {
          resolveBackend = resolve;
        }),
    );

    const receivedLocks: boolean[] = [];
    const unsubPromise = client.subscribeEvents({
      onValidityChanged: (health) => {
        receivedLocks.push(health.mutationsLocked);
      },
    });
    client.setDemoHealthMode('lkg-invalid');
    const summaryPromise = client.getWorkspaceSummary();

    resolveBackend(new DemoLedgerBackend());

    const [unsub, summary] = await Promise.all([unsubPromise, summaryPromise]);
    unsub();

    expect(receivedLocks).toEqual([true]);
    expect(summary.health.mutationsLocked).toBe(true);
  });
});
