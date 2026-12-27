import type { AppEvent, NativeBridgeModule, WorkspaceSwitchOutcome } from '../api/bridge';
import { DemoLedgerBackend } from './mockBackend';
import { mockCashFlow, mockCashActivity } from './mockCash';

export function createMockNativeBridge(): Required<NativeBridgeModule> {
  let backend = new DemoLedgerBackend();
  let nextId = 0;
  const listeners = new Map<number, (json: string) => void>();
  function publish(event: AppEvent) {
    const json = JSON.stringify(event);
    for (const listener of listeners.values()) listener(json);
  }
  function connect() {
    return backend.subscribeEvents({
      onSnapshotPublished: (payload) => publish({ type: 'snapshotPublished', payload }),
      onValidityChanged: (payload) => publish({ type: 'validityChanged', payload }),
      onGitBackupStatusChanged: (payload) => publish({ type: 'gitBackupStatusChanged', payload }),
    });
  }
  let disconnect = connect();

  // Decode the wire keys independently of the client, including positional arguments.
  function dispatch(command: string, json: string) {
    const args = JSON.parse(json);
    switch (command) {
      case 'get_workspace_summary':
        return backend.getWorkspaceSummary();
      case 'get_overview':
        return backend.getOverview(args);
      case 'get_account_tree':
        return backend.getAccountTree(args);
      case 'get_cashflow_analytics':
        return backend.getCashflowAnalytics(args);
      case 'get_hierarchy_breakdown':
        return backend.getHierarchyBreakdown(args);
      case 'get_net_worth_analytics':
        return backend.getNetWorthAnalytics(args);
      case 'get_activity_analytics':
        return backend.getActivityAnalytics(args);
      case 'get_fx_history':
        return backend.getFxHistory(args);
      case 'query_register':
        return backend.queryRegister(args.request);
      case 'get_register_archive_index':
        return backend.getRegisterArchiveIndex(args.request);
      case 'get_register_filter_options':
        return backend.getRegisterFilterOptions(args.filter, args.asOfDate);
      case 'get_autocomplete_catalog':
        return backend.getAutocompleteCatalog();
      case 'upsert_transaction':
        return backend.upsertTransaction(args.input, args.expectedVersion);
      case 'create_transactions_batch':
        return backend.createTransactionsBatch(args.input, args.expectedVersion);
      case 'delete_transaction':
        return backend.deleteTransaction(args.id, args.expectedVersion);
      case 'create_balance_assertion':
        return backend.createBalanceAssertion(args.input);
      case 'delete_balance_assertion':
        return backend.deleteBalanceAssertion(args.id);
      case 'undo_last_action':
        return backend.undoLastAction();
      case 'redo_last_action':
        return backend.redoLastAction();
      case 'reload_workspace':
        return backend.reloadWorkspace();
      case 'auto_balance_postings':
        return backend.autoBalancePostings(args.request);
      case 'sync_latest_fx_rates':
        return backend.syncLatestFxRates();
      case 'get_git_backup_status':
        return backend.getGitBackupStatus();
      case 'init_git_backup':
        return backend.initGitBackup(args.allowNested);
      case 'update_git_backup_settings':
        return backend.updateGitBackupSettings(args.settings);
      case 'sync_git_backup_now':
        return backend.syncGitBackupNow();
      case 'resolve_git_conflict':
        return backend.resolveGitConflict(args.action);
      case 'open_workspace_in_terminal':
        return backend.openWorkspaceInTerminal();
      case 'open_workspace_in_folder':
        return backend.openWorkspaceInFolder();
      case 'get_budget_cash_flow':
        return mockCashFlow(backend, args.input);
      case 'get_budget_cash_activity':
        return mockCashActivity(backend, args.input);
      case 'get_budget_resolution_items':
        return backend.getBudgetResolutionItems(args.input);
      case 'preview_budget_resolution':
        return backend.previewBudgetResolution(args.input);
      case 'apply_budget_resolution':
        return backend.applyBudgetResolution(args.input);
      case 'preview_budget_impact':
        return backend.previewBudgetImpact(args.input);
      case 'get_budget_overview':
        return backend.getBudgetOverview(args);
      case 'get_budget_allocations':
        return backend.getBudgetAllocations(args.filter);
      case 'upsert_project':
        return backend.upsertProject(args.input);
      case 'upsert_project_with_caps':
        return backend.upsertProjectWithCaps(args.input);
      case 'preview_close_project':
        return backend.previewCloseProject(args.input);
      case 'close_project':
        return backend.closeProject(args.input, args.expectedVersion);
      case 'set_accounts_on_budget':
        return backend.setAccountsOnBudget(
          args.updates,
          args.budgetStartDate,
          args.expectedVersion,
        );
      case 'set_budget_start_date':
        return backend.setBudgetStartDate(args.startDate, args.expectedVersion);
      case 'upsert_budget_envelope':
        return backend.upsertBudgetEnvelope(args.input, args.expectedVersion);
      case 'delete_budget_envelope':
        return backend.deleteBudgetEnvelope(args.id, args.expectedVersion);
      case 'upsert_project_budget_cap':
        return backend.upsertProjectBudgetCap(args.input);
      case 'delete_project_budget_cap':
        return backend.deleteProjectBudgetCap(args.project, args.currency);
      case 'upsert_budget_allocation':
        return backend.upsertBudgetAllocation(args.input, args.expectedVersion);
      case 'delete_budget_allocation':
        return backend.deleteBudgetAllocation(args.id, args.expectedVersion);
      case 'create_budget_allocations_batch':
        return backend.createBudgetAllocationsBatch(
          { allocations: args.allocations, description: args.description },
          args.expectedVersion,
        );
      default:
        throw Error('Unknown native command ' + command);
    }
  }

  async function switchWorkspaceOutcome(path?: string | null): Promise<WorkspaceSwitchOutcome> {
    if (path == null) return 'cancelled';
    if (!path.trim()) throw Error('switch_workspace_outcome: workspace path cannot be empty');
    if (backend.workspacePath === path) return 'same_root';
    const next = new DemoLedgerBackend(path);
    disconnect();
    backend = next;
    disconnect = connect();
    if (path.endsWith('/locked')) backend.setDemoHealthMode('lkg-invalid');
    return 'switched';
  }

  return {
    init() {},
    callSync(command, json) {
      return JSON.stringify(dispatch(command, json) ?? null);
    },
    async callAsync(command, json) {
      return JSON.stringify(dispatch(command, json) ?? null);
    },
    switchWorkspaceOutcome,
    async switchWorkspace(path) {
      return (await switchWorkspaceOutcome(path)) === 'switched';
    },
    takeRestoreWarning: () => null,
    subscribe(listener) {
      listeners.set(++nextId, listener);
      return nextId;
    },
    unsubscribe(id) {
      listeners.delete(id);
    },
  };
}

// NSH passes module function arguments as JSON between the test and app VMs.
// Use constants for synchronous members that don't need a cross-VM callback.
export function mockLedgerModule() {
  const bridge = createMockNativeBridge();
  return {
    'LedgerBridge.init': null,
    'LedgerBridge.takeRestoreWarning': null,
    'LedgerBridge.callSync': bridge.callSync,
    'LedgerBridge.callAsync': bridge.callAsync,
    'LedgerBridge.switchWorkspace': bridge.switchWorkspace,
    'LedgerBridge.switchWorkspaceOutcome': bridge.switchWorkspaceOutcome,
    'LedgerBridge.subscribe': 1,
    'LedgerBridge.unsubscribe': null,
  };
}
