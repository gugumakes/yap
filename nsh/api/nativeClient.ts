import process from 'process';
import { LedgerBridge } from 'yap-native';
import { AlertDialog } from 'nsh/base';
import { FileDialog } from 'nsh/desktop';
import {
  Analytics,
  Budgets,
  Catalog,
  Dashboard,
  FX,
  GitBackup,
  History,
  Projects,
  Register,
  Transactions,
  Workspace,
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
  ResolutionStatus,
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

// The generated module uses number/string for these two domain-specific
// discriminants. Reject unexpected native values before the UI consumes them.
function cashSeries(value: number): 0 | 1 | 2 {
  if (value === 0 || value === 1 || value === 2) return value;
  throw Error(`Invalid cash series: ${value}`);
}

function resolutionStatus(value: string): ResolutionStatus {
  switch (value) {
    case 'direct':
    case 'unbudgeted':
    case 'needsSplit':
    case 'needsValue':
    case 'settled':
    case 'needsReview':
    case 'refund':
    case 'refunded':
      return value;
    default:
      throw Error(`Invalid resolution status: ${value}`);
  }
}

const nativeModules = {
  Analytics,
  Budgets,
  Catalog,
  Dashboard,
  FX,
  GitBackup,
  History,
  Projects,
  Register,
  Transactions,
  Workspace,
};
export type TypedNativeModules = typeof nativeModules;

export interface NativeClientOptions {
  modules?: Partial<TypedNativeModules>;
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
  // A bridge-only mock owns an independent session. Never mix its reads or
  // writes with the live workspace. Explicit module overrides select typed mode.
  const legacy = bridge && bridge !== LedgerBridge && !options.modules ? bridge : undefined;
  const modules = { ...nativeModules, ...options.modules };
  const client = new NativeLedgerClient(modules, options, legacy);
  if (!bridge || options.dataDir !== undefined) {
    const dataDir = options.dataDir === undefined ? (process.dataDir ?? null) : options.dataDir;
    client.init(dataDir, dataDir);
  }
  return client;
}

export class NativeLedgerClient implements LedgerStoreApi {
  readonly readRegisterWindow?: (request: RegisterWindowRequest) => Promise<RegisterWindowResponse>;

  constructor(
    private readonly modules: TypedNativeModules,
    private readonly options: NativeClientOptions,
    private readonly legacy?: NativeBridgeModule,
  ) {
    const register = options.register ?? (!legacy ? modules.Register : undefined);
    if (register) this.readRegisterWindow = async (request) => register.readWindow(request);
  }

  init(dataDir?: string | null, configDir?: string | null) {
    (this.legacy ?? this.modules.Workspace).init(dataDir, configDir);
  }

  openAt(root: string, defaultCurrency?: string | null, preferencePath?: string | null) {
    this.typed.Workspace.openAt(root, defaultCurrency, preferencePath);
  }

  reset() {
    this.typed.Workspace.reset();
  }

  takeRestoreWarning() {
    return (this.legacy ?? this.modules.Workspace).takeRestoreWarning();
  }

  private get typed() {
    if (this.legacy) throw Error('Typed modules required for this operation');
    return this.modules;
  }

  async getWorkspaceHealth() {
    return this.typed.Workspace.getHealth();
  }
  async getWorkspaceSnapshotVersion() {
    return this.typed.Workspace.getSnapshotVersion();
  }
  async getWorkspaceWritable() {
    return this.typed.Workspace.getWritable();
  }

  async readDashboard(req?: Parameters<TypedNativeModules['Dashboard']['read']>[0]) {
    return this.typed.Dashboard.read(req);
  }

  async readCatalog(req?: Parameters<TypedNativeModules['Catalog']['read']>[0]) {
    return this.typed.Catalog.read(req);
  }

  async readFxHistoryVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readFxHistory']>[0],
  ) {
    return this.typed.Analytics.readFxHistory(req);
  }

  async readActivityAnalyticsVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readActivity']>[0] = { dimension: 'project' },
  ) {
    return this.typed.Analytics.readActivity(req);
  }

  async readNetWorthAnalyticsVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readNetWorth']>[0] = { groupBy: 'category' },
  ) {
    return this.typed.Analytics.readNetWorth(req);
  }

  async readHierarchyBreakdownVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readHierarchy']>[0],
  ) {
    return this.typed.Analytics.readHierarchy(req);
  }

  async readCashflowAnalyticsVersioned(
    req?: Parameters<TypedNativeModules['Analytics']['readCashflow']>[0],
  ) {
    return this.typed.Analytics.readCashflow(req);
  }

  private async invokeCmd<T>(
    cmd: Exclude<CommandName, 'switch_workspace'>,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const bridge = this.legacy ?? LedgerBridge;
    const json = JSON.stringify(args);
    // NSH test modules can deliver even synchronous exports over a promise.
    const result = asyncCommands.has(cmd)
      ? bridge.callAsync(cmd, json)
      : bridge.callSync(cmd, json);
    return JSON.parse(await result) as T;
  }

  async getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    const warning = this.takeRestoreWarning();
    if (warning !== null)
      await (this.options.showAlert ?? showAlert)(t('Workspace restore warning'), warning);
    if (!this.legacy) return this.modules.Workspace.getSummary();
    return this.invokeCmd(NATIVE_COMMANDS.getWorkspaceSummary, { locale: currentLocale() });
  }

  async getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto> {
    if (!this.legacy) return (await this.readDashboard(params)).overview;
    return this.invokeCmd(NATIVE_COMMANDS.getOverview, {
      asOfDate: params?.asOfDate ?? null,
      month: params?.month ?? null,
      filter: params?.filter ?? null,
      rangeMonths: params?.rangeMonths ?? null,
    });
  }

  async getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    if (!this.legacy) {
      const result = (await this.readDashboard({ ...params, includeAccountTree: true }))
        .accountTree;
      if (!result) throw Error('Missing requested accountTree');
      return result;
    }
    return this.invokeCmd(NATIVE_COMMANDS.getAccountTree, {
      asOfDate: params?.asOfDate ?? null,
      filter: params?.filter ?? null,
    });
  }

  async getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto> {
    if (!this.legacy) return (await this.readCashflowAnalyticsVersioned(params)).data;
    return this.invokeCmd(NATIVE_COMMANDS.getCashflowAnalytics, {
      asOfDate: params?.asOfDate ?? null,
      filter: params?.filter ?? null,
      rangeMonths: params?.rangeMonths ?? null,
      sankeyDepth: params?.sankeyDepth ?? null,
    });
  }

  async getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto> {
    if (!this.legacy) return (await this.readHierarchyBreakdownVersioned(params)).data;
    return this.invokeCmd(NATIVE_COMMANDS.getHierarchyBreakdown, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      rootType: params.rootType,
    });
  }

  async getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto> {
    if (!this.legacy) return (await this.readNetWorthAnalyticsVersioned(params)).data;
    return this.invokeCmd(NATIVE_COMMANDS.getNetWorthAnalytics, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      rangeMonths: params.rangeMonths ?? null,
      groupBy: params.groupBy,
    });
  }

  async getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto> {
    if (!this.legacy) return (await this.readActivityAnalyticsVersioned(params)).data;
    return this.invokeCmd(NATIVE_COMMANDS.getActivityAnalytics, {
      asOfDate: params.asOfDate ?? null,
      filter: params.filter ?? null,
      year: params.year ?? null,
      dimension: params.dimension,
      selectedProject: params.selectedProject ?? null,
      upcomingMonths: params.upcomingMonths ?? null,
    });
  }

  async getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto> {
    if (!this.legacy) return (await this.readFxHistoryVersioned(params)).data;
    return this.invokeCmd(NATIVE_COMMANDS.getFxHistory, {
      currency: params.currency,
      asOfDate: params.asOfDate ?? null,
      rangeMonths: params.rangeMonths ?? null,
    });
  }

  async queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    if (this.options.useLegacyRegisterRead || (this.legacy && !this.options.register))
      return this.invokeCmd<RegisterPageResponse>(NATIVE_COMMANDS.queryRegister, { request });
    return (this.options.register ?? this.modules.Register).queryRegister(request);
  }

  async getRegisterArchiveIndex(
    request: RegisterArchiveIndexRequest,
  ): Promise<RegisterArchiveIndexDto> {
    if (this.readRegisterWindow) {
      const result = (
        await this.readRegisterWindow({ ...request, limit: 0, includeArchiveIndex: true })
      ).archiveIndex;
      if (!result) throw Error('Missing requested archiveIndex');
      return result;
    }
    return this.invokeCmd(NATIVE_COMMANDS.getRegisterArchiveIndex, { request });
  }

  async getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    if (!this.legacy) {
      const result = (await this.readCatalog({ filter, asOfDate, includeFilterOptions: true }))
        .filterOptions;
      if (!result) throw Error('Missing requested filterOptions');
      return result;
    }
    return this.invokeCmd(NATIVE_COMMANDS.getRegisterFilterOptions, { filter, asOfDate });
  }

  async getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    if (!this.legacy) {
      const result = (await this.readCatalog({ includeAutocompleteCatalog: true }))
        .autocompleteCatalog;
      if (!result) throw Error('Missing requested autocompleteCatalog');
      return result;
    }
    return this.invokeCmd(NATIVE_COMMANDS.getAutocompleteCatalog);
  }

  async upsertTransaction(
    input: UpsertTransactionInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Transactions.upsert({ expectedVersion, input });
    return this.invokeCmd(NATIVE_COMMANDS.upsertTransaction, {
      expectedVersion,
      input,
    });
  }

  async createTransactionsBatch(
    input: CreateTransactionsBatchInput,
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    if (!this.legacy) return this.modules.Transactions.createBatch({ expectedVersion, input });
    return this.invokeCmd(NATIVE_COMMANDS.createTransactionsBatch, {
      expectedVersion,
      input,
    });
  }

  async deleteTransaction(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Transactions.delete({ expectedVersion, id });
    return this.invokeCmd(NATIVE_COMMANDS.deleteTransaction, {
      expectedVersion,
      id,
    });
  }

  async createBalanceAssertion(
    input: CreateBalanceAssertionInput,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
    if (!this.legacy)
      return this.modules.Transactions.createBalanceAssertion(input, expectedVersion);
    return this.invokeCmd(NATIVE_COMMANDS.createBalanceAssertion, { input });
  }

  async deleteBalanceAssertion(id: EntityId, expectedVersion?: number): Promise<MutationResultDto> {
    if (!this.legacy)
      return this.modules.Transactions.deleteBalanceAssertion({ id, expectedVersion });
    return this.invokeCmd(NATIVE_COMMANDS.deleteBalanceAssertion, { id });
  }

  async undoLastAction(): Promise<UndoRedoResultDto> {
    if (!this.legacy) return this.modules.History.undo();
    return this.invokeCmd(NATIVE_COMMANDS.undoLastAction);
  }

  async redoLastAction(): Promise<UndoRedoResultDto> {
    if (!this.legacy) return this.modules.History.redo();
    return this.invokeCmd(NATIVE_COMMANDS.redoLastAction);
  }

  async reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    if (!this.legacy) return this.modules.Workspace.reload();
    return this.invokeCmd(NATIVE_COMMANDS.reloadWorkspace);
  }

  async switchWorkspaceOutcome(): Promise<WorkspaceSwitchOutcome> {
    const path = await (this.options.pickFolder?.() ?? FileDialog.openFolder());
    if (!this.legacy) return this.modules.Workspace.switchOutcome(path ?? null);
    if (this.legacy.switchWorkspaceOutcome) return this.legacy.switchWorkspaceOutcome(path ?? null);
    if (path == null) return 'cancelled';
    return (await this.legacy.switchWorkspace(path)) ? 'switched' : 'same_root';
  }

  async switchWorkspace(): Promise<boolean> {
    return (await this.switchWorkspaceOutcome()) === 'switched';
  }

  async autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    if (!this.legacy) return this.modules.Transactions.autoBalancePostings(request);
    return this.invokeCmd(NATIVE_COMMANDS.autoBalancePostings, { request });
  }

  async syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    if (!this.legacy) return this.modules.FX.syncLatestRates();
    return this.invokeCmd(NATIVE_COMMANDS.syncLatestFxRates);
  }

  async getGitBackupStatus(): Promise<GitBackupStatusDto> {
    if (!this.legacy) return this.modules.GitBackup.getStatus();
    return this.invokeCmd(NATIVE_COMMANDS.getGitBackupStatus);
  }

  async initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    if (!this.legacy) return this.modules.GitBackup.init({ allowNested });
    return this.invokeCmd(NATIVE_COMMANDS.initGitBackup, { allowNested });
  }

  async updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    if (!this.legacy) return this.modules.GitBackup.updateSettings(settings);
    return this.invokeCmd(NATIVE_COMMANDS.updateGitBackupSettings, { settings });
  }

  async syncGitBackupNow(): Promise<GitBackupStatusDto> {
    if (!this.legacy) return this.modules.GitBackup.syncNow();
    return this.invokeCmd(NATIVE_COMMANDS.syncGitBackupNow);
  }

  async resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    if (!this.legacy) return this.modules.GitBackup.resolveConflict({ action });
    return this.invokeCmd(NATIVE_COMMANDS.resolveGitConflict, { action });
  }

  async openWorkspaceInTerminal(): Promise<void> {
    if (!this.legacy) return this.modules.Workspace.openInTerminal();
    await this.invokeCmd(NATIVE_COMMANDS.openWorkspaceInTerminal);
  }

  async openWorkspaceInFolder(): Promise<void> {
    if (!this.legacy) return this.modules.Workspace.openInFolder();
    await this.invokeCmd(NATIVE_COMMANDS.openWorkspaceInFolder);
  }

  async getBudgetCashFlow(input: BudgetCashFlowRequest): Promise<BudgetCashFlowResponse> {
    if (!this.legacy) return this.modules.Budgets.getCashFlow(input);
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetCashFlow, { input });
  }
  async getBudgetCashActivity(
    input: BudgetCashActivityRequest,
  ): Promise<BudgetCashActivityResponse> {
    if (!this.legacy) {
      const result = await this.modules.Budgets.getCashActivity(input);
      return {
        ...result,
        rows: result.rows.map((row) => ({ ...row, series: cashSeries(row.series) })),
      };
    }
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetCashActivity, { input });
  }
  async getBudgetResolutionItems(input: ResolutionFilter): Promise<ResolutionPage> {
    if (!this.legacy) {
      const result = await this.modules.Budgets.getResolutionItems(input);
      return {
        ...result,
        items: result.items.map((item) => ({
          ...item,
          statuses: item.statuses.map(resolutionStatus),
        })),
      };
    }
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetResolutionItems, { input });
  }
  async previewBudgetResolution(input: ResolutionRequest): Promise<BudgetPreview> {
    if (!this.legacy) return this.modules.Budgets.previewResolution(input);
    return this.invokeCmd(NATIVE_COMMANDS.previewBudgetResolution, { input });
  }
  async applyBudgetResolution(input: ResolutionRequest): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Budgets.applyResolution(input);
    return this.invokeCmd(NATIVE_COMMANDS.applyBudgetResolution, { input });
  }
  async previewBudgetImpact(input: BudgetImpact): Promise<BudgetPreview> {
    if (!this.legacy) return this.modules.Budgets.previewImpact(input);
    return this.invokeCmd(NATIVE_COMMANDS.previewBudgetImpact, { input });
  }
  async getBudgetOverview(params?: { asOfDate?: IsoDate | null }): Promise<BudgetOverviewDto> {
    if (!this.legacy) return this.modules.Budgets.readOverview(params);
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetOverview, {
      asOfDate: params?.asOfDate ?? null,
    });
  }

  async getBudgetAllocations(
    filter?: BudgetAllocationFilterDto | null,
  ): Promise<BudgetAllocationDto[]> {
    if (!this.legacy) return this.modules.Budgets.getAllocations(filter);
    return this.invokeCmd(NATIVE_COMMANDS.getBudgetAllocations, {
      filter: filter ?? null,
    });
  }

  async upsertProject(input: RawProjectDto, expectedVersion?: number): Promise<MutationResultDto> {
    const cleanInput: RawProjectDto = {
      name: input.name,
      status: input.status,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
      description: input.description ?? null,
    };
    if (!this.legacy) return this.modules.Projects.upsert(cleanInput, expectedVersion);
    return this.invokeCmd(NATIVE_COMMANDS.upsertProject, { input: cleanInput });
  }

  async upsertProjectWithCaps(
    input: UpsertProjectWithCapsInputDto,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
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
    if (!this.legacy) return this.modules.Projects.upsertWithCaps(cleanInput, expectedVersion);
    return this.invokeCmd(NATIVE_COMMANDS.upsertProjectWithCaps, { input: cleanInput });
  }

  async readPreviewCloseProject(input: PreviewCloseProjectInputDto) {
    return this.typed.Projects.readPreviewClose({
      name: input.name,
      closeDate: input.closeDate,
      endDate: input.endDate ?? null,
    });
  }

  async previewCloseProject(
    input: PreviewCloseProjectInputDto,
  ): Promise<BudgetEnvelopeEvaluationDto[]> {
    const cleanInput: PreviewCloseProjectInputDto = {
      name: input.name,
      closeDate: input.closeDate,
      endDate: input.endDate ?? null,
    };
    if (!this.legacy) return this.modules.Projects.previewClose(cleanInput);
    return this.invokeCmd(NATIVE_COMMANDS.previewCloseProject, { input: cleanInput });
  }

  async closeProject(
    input: CloseProjectInputDto,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    const cleanInput: CloseProjectInputDto = {
      name: input.name,
      status: input.status,
      endDate: input.endDate ?? null,
      closeDate: input.closeDate,
      sweepRemainingBalances: input.sweepRemainingBalances ?? false,
    };
    if (!this.legacy) return this.modules.Projects.close({ expectedVersion, input: cleanInput });
    return this.invokeCmd(NATIVE_COMMANDS.closeProject, {
      expectedVersion,
      input: cleanInput,
    });
  }

  async setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    budgetStartDate: IsoDate | null | undefined,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    const cleanUpdates: AccountOnBudgetUpdateDto[] = updates.map((u) => ({
      name: u.name,
      onBudget: u.onBudget,
    }));
    if (!this.legacy)
      return this.modules.Budgets.setAccountsOnBudget({
        expectedVersion,
        updates: cleanUpdates,
        budgetStartDate: budgetStartDate ?? null,
      });
    return this.invokeCmd(NATIVE_COMMANDS.setAccountsOnBudget, {
      expectedVersion,
      updates: cleanUpdates,
      budgetStartDate: budgetStartDate ?? null,
    });
  }

  async setBudgetStartDate(
    startDate: IsoDate | null,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Budgets.setStartDate({ expectedVersion, startDate });
    return this.invokeCmd(NATIVE_COMMANDS.setBudgetStartDate, {
      expectedVersion,
      startDate: startDate ?? null,
    });
  }

  async upsertBudgetEnvelope(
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
    if (!this.legacy)
      return this.modules.Budgets.upsertEnvelope({ expectedVersion, input: cleanInput });
    return this.invokeCmd(NATIVE_COMMANDS.upsertBudgetEnvelope, {
      expectedVersion,
      input: cleanInput,
    });
  }

  async deleteBudgetEnvelope(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Budgets.deleteEnvelope({ expectedVersion, id });
    return this.invokeCmd(NATIVE_COMMANDS.deleteBudgetEnvelope, {
      expectedVersion,
      id,
    });
  }

  async upsertProjectBudgetCap(
    input: ProjectBudgetCapDto,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
    const cleanInput: ProjectBudgetCapDto = {
      project: input.project,
      currency: input.currency,
      target: input.target,
    };
    if (!this.legacy) return this.modules.Projects.upsertBudgetCap(cleanInput, expectedVersion);
    return this.invokeCmd(NATIVE_COMMANDS.upsertProjectBudgetCap, { input: cleanInput });
  }

  async deleteProjectBudgetCap(
    project: string,
    currency: string,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
    if (!this.legacy)
      return this.modules.Projects.deleteBudgetCap({ project, currency, expectedVersion });
    return this.invokeCmd(NATIVE_COMMANDS.deleteProjectBudgetCap, { project, currency });
  }

  async upsertBudgetAllocation(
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
    if (!this.legacy)
      return this.modules.Budgets.upsertAllocation({ expectedVersion, input: cleanInput });
    return this.invokeCmd(NATIVE_COMMANDS.upsertBudgetAllocation, {
      expectedVersion,
      input: cleanInput,
    });
  }

  async deleteBudgetAllocation(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    if (!this.legacy) return this.modules.Budgets.deleteAllocation({ expectedVersion, id });
    return this.invokeCmd(NATIVE_COMMANDS.deleteBudgetAllocation, {
      expectedVersion,
      id,
    });
  }

  async createBudgetAllocationsBatch(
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
    if (!this.legacy)
      return this.modules.Budgets.createAllocationsBatch({
        expectedVersion,
        allocations: cleanAllocations,
        description: params.description ?? null,
      });
    return this.invokeCmd(NATIVE_COMMANDS.createBudgetAllocationsBatch, {
      expectedVersion,
      allocations: cleanAllocations,
      description: params.description ?? null,
    });
  }

  async subscribeEvents(handlers: Parameters<LedgerApi['subscribeEvents']>[0]) {
    let active = true;
    const deliver = (event: AppEvent) => {
      if (!active) return;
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
    };
    const id = this.legacy
      ? this.legacy.subscribe((json) => deliver(JSON.parse(json)))
      : this.modules.Workspace.subscribe(deliver);
    return () => {
      if (!active) return;
      active = false;
      (this.legacy ?? this.modules.Workspace).unsubscribe(id);
    };
  }
}
