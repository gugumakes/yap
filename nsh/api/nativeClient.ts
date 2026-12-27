import process from 'process';
import { LedgerBridge } from 'yap-native';
import { AlertDialog } from 'nsh/base';
import { FileDialog } from 'nsh/desktop';
import {
  Register,
  type AppEvent,
  type NativeBridgeModule,
  type NativeRegisterModule,
  type WorkspaceSwitchOutcome,
} from './bridge';
import { currentLocale, t } from '../i18n';
import type {
  BudgetCashActivityRequest,
  BudgetCashActivityResponse,
  BudgetCashFlowRequest,
  BudgetCashFlowResponse,
  BudgetImpact,
  BudgetPreview,
  ResolutionFilter,
  ResolutionPage,
  ResolutionRequest,
  AccountOnBudgetUpdateDto,
  AccountRootType,
  AccountTreeNodeDto,
  ActivityAnalyticsDto,
  ActivityDimension,
  AutoBalanceOutcome,
  AutoBalanceRequest,
  AutocompleteCatalogDto,
  BatchMutationResultDto,
  BudgetAllocationDto,
  BudgetAllocationFilterDto,
  BudgetCadence,
  BudgetEnvelopeEvaluationDto,
  BudgetOverviewDto,
  CashflowAnalyticsDto,
  CloseProjectInputDto,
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
  LedgerStoreApi,
  MutationResultDto,
  NetWorthAnalyticsDto,
  NetWorthGroupBy,
  OverviewDto,
  PreviewCloseProjectInputDto,
  ProjectBudgetCapDto,
  RawProjectDto,
  RegisterArchiveIndexDto,
  RegisterArchiveIndexRequest,
  RegisterFilter,
  RegisterFilterOptions,
  RegisterPageRequest,
  RegisterPageResponse,
  RegisterWindowRequest,
  RegisterWindowResponse,
  SyncFxRatesResultDto,
  UndoRedoResultDto,
  UpsertBudgetAllocationInput,
  UpsertBudgetEnvelopeInput,
  UpsertProjectWithCapsInputDto,
  UpsertTransactionInput,
  WorkspaceSummaryDto,
} from './types';

type CommandMethod = Exclude<keyof LedgerApi, 'subscribeEvents'>;

export const NATIVE_COMMANDS = {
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
  getBudgetCashFlow: 'get_budget_cash_flow',
  getBudgetCashActivity: 'get_budget_cash_activity',
  getBudgetResolutionItems: 'get_budget_resolution_items',
  previewBudgetResolution: 'preview_budget_resolution',
  applyBudgetResolution: 'apply_budget_resolution',
  previewBudgetImpact: 'preview_budget_impact',
  getBudgetOverview: 'get_budget_overview',
  getBudgetAllocations: 'get_budget_allocations',
  upsertProject: 'upsert_project',
  upsertProjectWithCaps: 'upsert_project_with_caps',
  previewCloseProject: 'preview_close_project',
  closeProject: 'close_project',
  setAccountsOnBudget: 'set_accounts_on_budget',
  setBudgetStartDate: 'set_budget_start_date',
  upsertBudgetEnvelope: 'upsert_budget_envelope',
  deleteBudgetEnvelope: 'delete_budget_envelope',
  upsertProjectBudgetCap: 'upsert_project_budget_cap',
  deleteProjectBudgetCap: 'delete_project_budget_cap',
  upsertBudgetAllocation: 'upsert_budget_allocation',
  deleteBudgetAllocation: 'delete_budget_allocation',
  createBudgetAllocationsBatch: 'create_budget_allocations_batch',
} as const satisfies Record<CommandMethod, string>;

type CommandName = (typeof NATIVE_COMMANDS)[CommandMethod];

const asyncCommands = new Set<CommandName>([
  'sync_latest_fx_rates',
  'get_git_backup_status',
  'init_git_backup',
  'update_git_backup_settings',
  'sync_git_backup_now',
  'resolve_git_conflict',
]);

interface NativeClientOptions {
  register?: NativeRegisterModule;
  useLegacyRegisterRead?: boolean;
  pickFolder?: () => Promise<string | null | undefined>;
  showAlert?: (title: string, message: string) => Promise<void>;
  dataDir?: string | null;
}

async function showAlert(title: string, description: string) {
  await AlertDialog.show({
    title,
    description,
    actions: [{ id: 'ok', label: t('OK'), role: 'cancel' }],
  });
}

export function createNativeLedgerClient(
  bridge?: NativeBridgeModule,
  options: NativeClientOptions = {},
) {
  const native = bridge ?? LedgerBridge;
  // An explicitly supplied bridge may already own a workspace opened with openAt.
  if (!bridge || options.dataDir !== undefined) {
    const dataDir = options.dataDir === undefined ? (process.dataDir ?? null) : options.dataDir;
    native.init(dataDir, dataDir);
  }
  return new NativeLedgerClient(native, options);
}

class NativeLedgerClient implements LedgerStoreApi {
  constructor(
    private readonly bridge: NativeBridgeModule,
    private readonly options: NativeClientOptions,
  ) {}

  private async invokeCmd<T>(
    cmd: Exclude<CommandName, 'switch_workspace'>,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const json = JSON.stringify(args);
    // NSH test modules can deliver even synchronous exports over a promise.
    const result = asyncCommands.has(cmd)
      ? this.bridge.callAsync(cmd, json)
      : this.bridge.callSync(cmd, json);
    return JSON.parse(await result) as T;
  }

  async getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    const warning = this.bridge.takeRestoreWarning();
    if (warning !== null)
      await (this.options.showAlert ?? showAlert)(t('Workspace restore warning'), warning);
    return this.invokeCmd(NATIVE_COMMANDS.getWorkspaceSummary, { locale: currentLocale() });
  }

  getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto> {
    return this.invokeCmd(NATIVE_COMMANDS.getOverview, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getAccountTree, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getCashflowAnalytics, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getHierarchyBreakdown, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getNetWorthAnalytics, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getActivityAnalytics, {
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
    return this.invokeCmd(NATIVE_COMMANDS.getFxHistory, {
      currency: params.currency,
      asOfDate: params.asOfDate ?? null,
      rangeMonths: params.rangeMonths ?? null,
    });
  }

  async queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    if (this.options.useLegacyRegisterRead === true)
      return this.invokeCmd<RegisterPageResponse>(NATIVE_COMMANDS.queryRegister, { request });
    return (this.options.register ?? Register).queryRegister(request);
  }

  async readRegisterWindow(request: RegisterWindowRequest): Promise<RegisterWindowResponse> {
    return (this.options.register ?? Register).readWindow(request);
  }

  getRegisterArchiveIndex(request: RegisterArchiveIndexRequest): Promise<RegisterArchiveIndexDto> {
    return this.invokeCmd(NATIVE_COMMANDS.getRegisterArchiveIndex, { request });
  }

  getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    return this.invokeCmd(NATIVE_COMMANDS.getRegisterFilterOptions, { filter, asOfDate });
  }

  getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    return this.invokeCmd(NATIVE_COMMANDS.getAutocompleteCatalog);
  }

  upsertTransaction(
    input: UpsertTransactionInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.upsertTransaction, {
      expectedVersion,
      input,
    });
  }

  createTransactionsBatch(
    input: CreateTransactionsBatchInput,
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.createTransactionsBatch, {
      expectedVersion,
      input,
    });
  }

  deleteTransaction(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.deleteTransaction, {
      expectedVersion,
      id,
    });
  }

  createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.createBalanceAssertion, { input });
  }

  deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.deleteBalanceAssertion, { id });
  }

  undoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.undoLastAction);
  }

  redoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.redoLastAction);
  }

  reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    return this.invokeCmd(NATIVE_COMMANDS.reloadWorkspace);
  }

  async switchWorkspaceOutcome(): Promise<WorkspaceSwitchOutcome> {
    const path = await (this.options.pickFolder?.() ?? FileDialog.openFolder());
    if (this.bridge.switchWorkspaceOutcome) return this.bridge.switchWorkspaceOutcome(path ?? null);
    if (path == null) return 'cancelled';
    return (await this.bridge.switchWorkspace(path)) ? 'switched' : 'same_root';
  }

  async switchWorkspace(): Promise<boolean> {
    return (await this.switchWorkspaceOutcome()) === 'switched';
  }

  autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return this.invokeCmd(NATIVE_COMMANDS.autoBalancePostings, { request });
  }

  syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.syncLatestFxRates);
  }

  getGitBackupStatus(): Promise<GitBackupStatusDto> {
    return this.invokeCmd(NATIVE_COMMANDS.getGitBackupStatus);
  }

  initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    return this.invokeCmd(NATIVE_COMMANDS.initGitBackup, { allowNested });
  }

  updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    return this.invokeCmd(NATIVE_COMMANDS.updateGitBackupSettings, { settings });
  }

  syncGitBackupNow(): Promise<GitBackupStatusDto> {
    return this.invokeCmd(NATIVE_COMMANDS.syncGitBackupNow);
  }

  resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    return this.invokeCmd(NATIVE_COMMANDS.resolveGitConflict, { action });
  }

  async openWorkspaceInTerminal(): Promise<void> {
    await this.invokeCmd(NATIVE_COMMANDS.openWorkspaceInTerminal);
  }

  async openWorkspaceInFolder(): Promise<void> {
    await this.invokeCmd(NATIVE_COMMANDS.openWorkspaceInFolder);
  }

  getBudgetCashFlow(input: BudgetCashFlowRequest): Promise<BudgetCashFlowResponse> {
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetCashFlow, { input });
  }
  getBudgetCashActivity(input: BudgetCashActivityRequest): Promise<BudgetCashActivityResponse> {
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetCashActivity, { input });
  }
  getBudgetResolutionItems(input: ResolutionFilter): Promise<ResolutionPage> {
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetResolutionItems, { input });
  }
  previewBudgetResolution(input: ResolutionRequest): Promise<BudgetPreview> {
    return this.invokeCmd(NATIVE_COMMANDS.previewBudgetResolution, { input });
  }
  applyBudgetResolution(input: ResolutionRequest): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.applyBudgetResolution, { input });
  }
  previewBudgetImpact(input: BudgetImpact): Promise<BudgetPreview> {
    return this.invokeCmd(NATIVE_COMMANDS.previewBudgetImpact, { input });
  }
  getBudgetOverview(params?: { asOfDate?: IsoDate | null }): Promise<BudgetOverviewDto> {
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetOverview, {
      asOfDate: params?.asOfDate ?? null,
    });
  }

  getBudgetAllocations(filter?: BudgetAllocationFilterDto | null): Promise<BudgetAllocationDto[]> {
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetAllocations, {
      filter: filter ?? null,
    });
  }

  upsertProject(input: RawProjectDto): Promise<MutationResultDto> {
    const cleanInput: RawProjectDto = {
      name: input.name,
      status: input.status,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
      description: input.description ?? null,
    };
    return this.invokeCmd(NATIVE_COMMANDS.upsertProject, { input: cleanInput });
  }

  upsertProjectWithCaps(input: UpsertProjectWithCapsInputDto): Promise<MutationResultDto> {
    const cleanInput: UpsertProjectWithCapsInputDto = {
      project: {
        name: input.project.name,
        status: input.project.status,
        startDate: input.project.startDate ?? null,
        endDate: input.project.endDate ?? null,
        description: input.project.description ?? null,
      },
      caps: input.caps.map((c) => ({
        project: c.project,
        currency: c.currency,
        target: c.target,
      })),
    };
    return this.invokeCmd(NATIVE_COMMANDS.upsertProjectWithCaps, { input: cleanInput });
  }

  previewCloseProject(input: PreviewCloseProjectInputDto): Promise<BudgetEnvelopeEvaluationDto[]> {
    const cleanInput: PreviewCloseProjectInputDto = {
      name: input.name,
      closeDate: input.closeDate,
      endDate: input.endDate ?? null,
    };
    return this.invokeCmd(NATIVE_COMMANDS.previewCloseProject, { input: cleanInput });
  }

  closeProject(input: CloseProjectInputDto, expectedVersion: number): Promise<MutationResultDto> {
    const cleanInput: CloseProjectInputDto = {
      name: input.name,
      status: input.status,
      endDate: input.endDate ?? null,
      closeDate: input.closeDate,
      sweepRemainingBalances: input.sweepRemainingBalances ?? false,
    };
    return this.invokeCmd(NATIVE_COMMANDS.closeProject, {
      expectedVersion,
      input: cleanInput,
    });
  }

  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    budgetStartDate: IsoDate | null | undefined,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    const cleanUpdates: AccountOnBudgetUpdateDto[] = updates.map((u) => ({
      name: u.name,
      onBudget: u.onBudget,
    }));
    return this.invokeCmd(NATIVE_COMMANDS.setAccountsOnBudget, {
      expectedVersion,
      updates: cleanUpdates,
      budgetStartDate: budgetStartDate ?? null,
    });
  }

  setBudgetStartDate(
    startDate: IsoDate | null,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.setBudgetStartDate, {
      expectedVersion,
      startDate: startDate ?? null,
    });
  }

  upsertBudgetEnvelope(
    input: UpsertBudgetEnvelopeInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    const cleanCadence: BudgetCadence =
      input.cadence.kind === 'total'
        ? {
            kind: 'total',
            start: input.cadence.start ?? null,
            end: input.cadence.end ?? null,
          }
        : {
            kind: input.cadence.kind,
            count: input.cadence.count,
            anchor: input.cadence.anchor,
          };
    const cleanInput: UpsertBudgetEnvelopeInput = {
      id: input.id ?? null,
      name: input.name,
      project: input.project ?? null,
      currency: input.currency,
      categories: [...input.categories],
      matchAllOutflows: input.matchAllOutflows,
      cadence: cleanCadence,
      target: input.target,
      ...(input.autoAllocateRules && {
        autoAllocateRules: input.autoAllocateRules.map(({ from, target }) => ({ from, target })),
      }),
      archived: input.archived,
      ...(input.archivedAt !== undefined && input.archivedAt !== null
        ? { archivedAt: input.archivedAt }
        : {}),
    };
    return this.invokeCmd(NATIVE_COMMANDS.upsertBudgetEnvelope, {
      expectedVersion,
      input: cleanInput,
    });
  }

  deleteBudgetEnvelope(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.deleteBudgetEnvelope, {
      expectedVersion,
      id,
    });
  }

  upsertProjectBudgetCap(input: ProjectBudgetCapDto): Promise<MutationResultDto> {
    const cleanInput: ProjectBudgetCapDto = {
      project: input.project,
      currency: input.currency,
      target: input.target,
    };
    return this.invokeCmd(NATIVE_COMMANDS.upsertProjectBudgetCap, { input: cleanInput });
  }

  deleteProjectBudgetCap(project: string, currency: string): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.deleteProjectBudgetCap, { project, currency });
  }

  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    const cleanInput: UpsertBudgetAllocationInput = {
      id: input.id ?? null,
      date: input.date,
      currency: input.currency,
      fromEnvelope: input.fromEnvelope ?? null,
      toEnvelope: input.toEnvelope ?? null,
      amount: input.amount,
      memo: input.memo ?? null,
    };
    return this.invokeCmd(NATIVE_COMMANDS.upsertBudgetAllocation, {
      expectedVersion,
      input: cleanInput,
    });
  }

  deleteBudgetAllocation(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.invokeCmd(NATIVE_COMMANDS.deleteBudgetAllocation, {
      expectedVersion,
      id,
    });
  }

  createBudgetAllocationsBatch(
    params: {
      allocations: UpsertBudgetAllocationInput[];
      description?: string | null;
    },
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    const cleanAllocations: UpsertBudgetAllocationInput[] = params.allocations.map((a) => ({
      id: a.id ?? null,
      date: a.date,
      currency: a.currency,
      fromEnvelope: a.fromEnvelope ?? null,
      toEnvelope: a.toEnvelope ?? null,
      amount: a.amount,
      memo: a.memo ?? null,
    }));
    return this.invokeCmd(NATIVE_COMMANDS.createBudgetAllocationsBatch, {
      expectedVersion,
      allocations: cleanAllocations,
      description: params.description ?? null,
    });
  }

  async subscribeEvents(handlers: Parameters<LedgerApi['subscribeEvents']>[0]) {
    let active = true;
    const id = this.bridge.subscribe((json) => {
      if (!active) return;
      const event: AppEvent = JSON.parse(json);
      switch (event.type) {
        case 'snapshotPublished':
          handlers.onSnapshotPublished?.(event.payload);
          break;
        case 'validityChanged':
          handlers.onValidityChanged?.(event.payload);
          break;
        case 'gitBackupStatusChanged':
          handlers.onGitBackupStatusChanged?.(event.payload);
          break;
      }
    });
    return () => {
      if (!active) return;
      active = false;
      this.bridge.unsubscribe(id);
    };
  }
}
