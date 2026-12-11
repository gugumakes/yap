/**
 * Unified API Client for Ledger Workbench.
 *
 * Automatically detects Tauri v2 (`window.__TAURI_INTERNALS__`) and dispatches typed IPC
 * commands to `src-tauri/`. When running standalone in Vite browser, lazily loads
 * `DemoLedgerBackend` in an async chunk so demo code is never bundled into desktop startup.
 */

import type { DemoHealthMode, DemoLedgerBackend } from './mockBackend';
import type {
  AccountRootType,
  AccountTreeNodeDto,
  ActivityAnalyticsDto,
  ActivityDimension,
  AutoBalanceOutcome,
  AutoBalanceRequest,
  AutocompleteCatalogDto,
  BatchMutationResultDto,
  CashflowAnalyticsDto,
  CreateBalanceAssertionInput,
  CreateTransactionsBatchInput,
  EntityId,
  FxHistoryDto,
  GitBackupSettingsDto,
  GitBackupStatusDto,
  GitResolutionAction,
  HierarchyBreakdownDto,
  IsoDate,
  LedgerApi,
  MutationResultDto,
  NetWorthAnalyticsDto,
  NetWorthGroupBy,
  OverviewDto,
  RegisterArchiveIndexDto,
  RegisterArchiveIndexRequest,
  RegisterFilter,
  RegisterFilterOptions,
  RegisterPageRequest,
  RegisterPageResponse,
  SnapshotPublishedEvent,
  SyncFxRatesResultDto,
  UndoRedoResultDto,
  UpsertTransactionInput,
  WorkspaceHealthDto,
  WorkspaceSummaryDto,
} from './types';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

export const TAURI_IPC_COMMANDS = {
  getWorkspaceSummary: 'get_workspace_summary',
  getOverview: 'get_overview',
  getAccountTree: 'get_account_tree',
  getCashflowAnalytics: 'get_cashflow_analytics',
  getHierarchyBreakdown: 'get_hierarchy_breakdown',
  getNetWorthAnalytics: 'get_net_worth_analytics',
  getActivityAnalytics: 'get_activity_analytics',
  getFxHistory: 'get_fx_history',
  queryRegister: 'query_register',
  getRegisterArchiveIndex: 'get_register_archive_index',
  getRegisterFilterOptions: 'get_register_filter_options',
  getAutocompleteCatalog: 'get_autocomplete_catalog',
  upsertTransaction: 'upsert_transaction',
  createTransactionsBatch: 'create_transactions_batch',
  deleteTransaction: 'delete_transaction',
  createBalanceAssertion: 'create_balance_assertion',
  deleteBalanceAssertion: 'delete_balance_assertion',
  undoLastAction: 'undo_last_action',
  redoLastAction: 'redo_last_action',
  reloadWorkspace: 'reload_workspace',
  switchWorkspace: 'switch_workspace',
  autoBalancePostings: 'auto_balance_postings',
  syncLatestFxRates: 'sync_latest_fx_rates',
  getGitBackupStatus: 'get_git_backup_status',
  initGitBackup: 'init_git_backup',
  updateGitBackupSettings: 'update_git_backup_settings',
  syncGitBackupNow: 'sync_git_backup_now',
  resolveGitConflict: 'resolve_git_conflict',
  openWorkspaceInTerminal: 'open_workspace_in_terminal',
  openWorkspaceInFolder: 'open_workspace_in_folder',
} as const;

export const TAURI_IPC_EVENTS = {
  snapshotPublished: 'ledger:snapshot-published',
  validityChanged: 'ledger:validity-changed',
  gitBackupStatusChanged: 'git-backup:status-changed',
} as const;

export class TauriLedgerClient implements LedgerApi {
  readonly mode = 'tauri' as const;

  private async invokeCmd<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, args);
  }

  getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getWorkspaceSummary);
  }

  getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getOverview, {
      asOfDate: params?.asOfDate ?? null,
      month: params?.month ?? null,
      filter: params?.filter ?? null,
      rangeMonths: params?.rangeMonths ?? null,
    });
  }

  getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getAccountTree, {
      asOfDate: params?.asOfDate ?? null,
      filter: params?.filter ?? null,
    });
  }

  getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getCashflowAnalytics, {
      asOfDate: params?.asOfDate ?? null,
      filter: params?.filter ?? null,
      rangeMonths: params?.rangeMonths ?? null,
      sankeyDepth: params?.sankeyDepth ?? null,
    });
  }

  getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getHierarchyBreakdown, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      rootType: params.rootType,
    });
  }

  getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getNetWorthAnalytics, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      rangeMonths: params.rangeMonths ?? null,
      groupBy: params.groupBy,
    });
  }

  getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getActivityAnalytics, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      year: params.year ?? null,
      dimension: params.dimension,
      selectedProject: params.selectedProject ?? null,
      upcomingMonths: params.upcomingMonths ?? null,
    });
  }

  getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getFxHistory, {
      currency: params.currency,
      asOfDate: params.asOfDate ?? null,
      rangeMonths: params.rangeMonths ?? null,
    });
  }

  queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.queryRegister, { request });
  }

  getRegisterArchiveIndex(request: RegisterArchiveIndexRequest): Promise<RegisterArchiveIndexDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getRegisterArchiveIndex, { request });
  }

  getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getRegisterFilterOptions, { filter, asOfDate });
  }

  getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getAutocompleteCatalog);
  }

  upsertTransaction(input: UpsertTransactionInput): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.upsertTransaction, { input });
  }

  createTransactionsBatch(input: CreateTransactionsBatchInput): Promise<BatchMutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.createTransactionsBatch, { input });
  }

  deleteTransaction(id: EntityId): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.deleteTransaction, { id });
  }

  createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.createBalanceAssertion, { input });
  }

  deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.deleteBalanceAssertion, { id });
  }

  undoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.undoLastAction);
  }

  redoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.redoLastAction);
  }

  reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.reloadWorkspace);
  }

  switchWorkspace(): Promise<boolean> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.switchWorkspace);
  }

  autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.autoBalancePostings, { request });
  }

  syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.syncLatestFxRates);
  }

  getGitBackupStatus(): Promise<GitBackupStatusDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getGitBackupStatus);
  }

  initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.initGitBackup, { allowNested });
  }

  updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.updateGitBackupSettings, { settings });
  }

  syncGitBackupNow(): Promise<GitBackupStatusDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.syncGitBackupNow);
  }

  resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.resolveGitConflict, { action });
  }

  openWorkspaceInTerminal(): Promise<void> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.openWorkspaceInTerminal);
  }

  openWorkspaceInFolder(): Promise<void> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.openWorkspaceInFolder);
  }

  async subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
    onGitBackupStatusChanged?: (status: GitBackupStatusDto) => void;
  }): Promise<() => void> {
    const { listen } = await import('@tauri-apps/api/event');
    const unsubs: (() => void)[] = [];

    if (handlers.onSnapshotPublished) {
      const u = await listen<SnapshotPublishedEvent>(TAURI_IPC_EVENTS.snapshotPublished, (ev) => {
        handlers.onSnapshotPublished?.(ev.payload);
      });
      unsubs.push(u);
    }

    if (handlers.onValidityChanged) {
      const u = await listen<WorkspaceHealthDto>(TAURI_IPC_EVENTS.validityChanged, (ev) => {
        handlers.onValidityChanged?.(ev.payload);
      });
      unsubs.push(u);
    }

    if (handlers.onGitBackupStatusChanged) {
      const u = await listen<GitBackupStatusDto>(TAURI_IPC_EVENTS.gitBackupStatusChanged, (ev) => {
        handlers.onGitBackupStatusChanged?.(ev.payload);
      });
      unsubs.push(u);
    }

    return () => {
      for (const u of unsubs) u();
    };
  }
}

export class LazyDemoLedgerClient implements LedgerApi {
  readonly mode = 'demo' as const;
  private instance: DemoLedgerBackend | null = null;
  private loadingPromise: Promise<DemoLedgerBackend> | null = null;
  private readonly loader: () => Promise<DemoLedgerBackend>;

  constructor(
    loader: () => Promise<DemoLedgerBackend> = () =>
      import('./mockBackend').then(({ DemoLedgerBackend: Ctor }) => new Ctor()),
  ) {
    this.loader = loader;
  }

  private load(): Promise<DemoLedgerBackend> {
    if (this.instance) return Promise.resolve(this.instance);
    if (!this.loadingPromise) {
      const pending = this.loader()
        .then((backend) => {
          this.instance = backend;
          this.loadingPromise = null;
          return backend;
        })
        .catch((err) => {
          if (this.loadingPromise === pending) {
            this.loadingPromise = null;
          }
          throw err;
        });
      this.loadingPromise = pending;
    }
    return this.loadingPromise;
  }

  setDemoHealthMode(mode: DemoHealthMode): void {
    if (this.instance) {
      this.instance.setDemoHealthMode(mode);
      return;
    }
    void this.load()
      .then((backend) => {
        backend.setDemoHealthMode(mode);
      })
      .catch(() => {});
  }

  private call<T>(fn: (backend: DemoLedgerBackend) => Promise<T>): Promise<T> {
    if (this.instance) return fn(this.instance);
    return this.load().then(fn);
  }

  getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    return this.call((b) => b.getWorkspaceSummary());
  }

  getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto> {
    return this.call((b) => b.getOverview(params));
  }

  getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    return this.call((b) => b.getAccountTree(params));
  }

  getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto> {
    return this.call((b) => b.getCashflowAnalytics(params));
  }

  getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto> {
    return this.call((b) => b.getHierarchyBreakdown(params));
  }

  getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto> {
    return this.call((b) => b.getNetWorthAnalytics(params));
  }

  getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto> {
    return this.call((b) => b.getActivityAnalytics(params));
  }

  getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto> {
    return this.call((b) => b.getFxHistory(params));
  }

  queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    return this.call((b) => b.queryRegister(request));
  }

  getRegisterArchiveIndex(request: RegisterArchiveIndexRequest): Promise<RegisterArchiveIndexDto> {
    return this.call((b) => b.getRegisterArchiveIndex(request));
  }

  getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    return this.call((b) => b.getRegisterFilterOptions(filter, asOfDate));
  }

  getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    return this.call((b) => b.getAutocompleteCatalog());
  }

  upsertTransaction(input: UpsertTransactionInput): Promise<MutationResultDto> {
    return this.call((b) => b.upsertTransaction(input));
  }

  createTransactionsBatch(input: CreateTransactionsBatchInput): Promise<BatchMutationResultDto> {
    return this.call((b) => b.createTransactionsBatch(input));
  }

  deleteTransaction(id: EntityId): Promise<MutationResultDto> {
    return this.call((b) => b.deleteTransaction(id));
  }

  createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto> {
    return this.call((b) => b.createBalanceAssertion(input));
  }

  deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto> {
    return this.call((b) => b.deleteBalanceAssertion(id));
  }

  undoLastAction(): Promise<UndoRedoResultDto> {
    return this.call((b) => b.undoLastAction());
  }

  redoLastAction(): Promise<UndoRedoResultDto> {
    return this.call((b) => b.redoLastAction());
  }

  reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    return this.call((b) => b.reloadWorkspace());
  }

  autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return this.call((b) => b.autoBalancePostings(request));
  }

  syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    return this.call((b) => b.syncLatestFxRates());
  }

  getGitBackupStatus(): Promise<GitBackupStatusDto> {
    return this.call((b) => b.getGitBackupStatus());
  }

  initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    return this.call((b) => b.initGitBackup(allowNested));
  }

  updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    return this.call((b) => b.updateGitBackupSettings(settings));
  }

  syncGitBackupNow(): Promise<GitBackupStatusDto> {
    return this.call((b) => b.syncGitBackupNow());
  }

  resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    return this.call((b) => b.resolveGitConflict(action));
  }

  openWorkspaceInTerminal(): Promise<void> {
    return this.call((b) => b.openWorkspaceInTerminal());
  }

  openWorkspaceInFolder(): Promise<void> {
    return this.call((b) => b.openWorkspaceInFolder());
  }

  subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
    onGitBackupStatusChanged?: (status: GitBackupStatusDto) => void;
  }): Promise<() => void> {
    return this.call((b) => b.subscribeEvents(handlers));
  }
}

let cachedClient: LedgerApi | null = null;
let demoClientRef: LazyDemoLedgerClient | null = null;

export function getLedgerClient(): LedgerApi {
  if (!cachedClient) {
    if (isTauriRuntime()) {
      cachedClient = new TauriLedgerClient();
    } else {
      demoClientRef = new LazyDemoLedgerClient();
      cachedClient = demoClientRef;
    }
  }
  return cachedClient;
}

export function setDemoHealthMode(mode: DemoHealthMode): void {
  demoClientRef?.setDemoHealthMode(mode);
}
