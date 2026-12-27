import process from 'process';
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
  type WorkspaceAppEvent,
  type WorkspaceSwitchOutcome,
} from './bridge';
import { t } from '../i18n';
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
  optionsOrUnused?: NativeClientOptions,
  options: NativeClientOptions = {},
) {
  const config = optionsOrUnused ?? options;
  const client = new NativeLedgerClient({ ...nativeModules, ...config.modules }, config);
  const dataDir = config.dataDir === undefined ? (process.dataDir ?? null) : config.dataDir;
  client.init(dataDir, dataDir);
  return client;
}

export class NativeLedgerClient implements LedgerStoreApi {
  constructor(
    private readonly modules: TypedNativeModules,
    private readonly options: NativeClientOptions,
  ) {}

  init(dataDir?: string | null, configDir?: string | null) {
    this.modules.Workspace.init(dataDir, configDir);
  }

  openAt(root: string, defaultCurrency?: string | null, preferencePath?: string | null) {
    this.modules.Workspace.openAt(root, defaultCurrency, preferencePath);
  }

  reset() {
    this.modules.Workspace.reset();
  }

  takeRestoreWarning() {
    return this.modules.Workspace.takeRestoreWarning();
  }

  async getWorkspaceHealth() {
    return this.modules.Workspace.getHealth();
  }
  async getWorkspaceSnapshotVersion() {
    return this.modules.Workspace.getSnapshotVersion();
  }
  async getWorkspaceWritable() {
    return this.modules.Workspace.getWritable();
  }

  async readDashboard(req?: Parameters<TypedNativeModules['Dashboard']['read']>[0]) {
    return this.modules.Dashboard.read(req);
  }

  async readCatalog(req?: Parameters<TypedNativeModules['Catalog']['read']>[0]) {
    return this.modules.Catalog.read(req);
  }

  async readFxHistoryVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readFxHistory']>[0],
  ) {
    return this.modules.Analytics.readFxHistory(req);
  }

  async readActivityAnalyticsVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readActivity']>[0] = { dimension: 'project' },
  ) {
    return this.modules.Analytics.readActivity(req);
  }

  async readNetWorthAnalyticsVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readNetWorth']>[0] = { groupBy: 'category' },
  ) {
    return this.modules.Analytics.readNetWorth(req);
  }

  async readHierarchyBreakdownVersioned(
    req: Parameters<TypedNativeModules['Analytics']['readHierarchy']>[0],
  ) {
    return this.modules.Analytics.readHierarchy(req);
  }

  async readCashflowAnalyticsVersioned(
    req?: Parameters<TypedNativeModules['Analytics']['readCashflow']>[0],
  ) {
    return this.modules.Analytics.readCashflow(req);
  }

  async getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    const warning = this.takeRestoreWarning();
    if (warning !== null)
      await (this.options.showAlert ?? showAlert)(t('Workspace restore warning'), warning);
    return this.modules.Workspace.getSummary();
  }

  async getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto> {
    return (await this.readDashboard(params)).overview;
  }

  async getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    const result = (await this.readDashboard({ ...params, includeAccountTree: true })).accountTree;
    if (!result) throw Error('Missing requested accountTree');
    return result;
  }

  async getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto> {
    return (await this.readCashflowAnalyticsVersioned(params)).data;
  }

  async getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto> {
    return (await this.readHierarchyBreakdownVersioned(params)).data;
  }

  async getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto> {
    return (await this.readNetWorthAnalyticsVersioned(params)).data;
  }

  async getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto> {
    return (await this.readActivityAnalyticsVersioned(params)).data;
  }

  async getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto> {
    return (await this.readFxHistoryVersioned(params)).data;
  }

  async queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    return this.modules.Register.queryRegister(request);
  }

  // Store consumers can capture the reader before wrapping it for a refresh.
  readRegisterWindow = async (request: RegisterWindowRequest): Promise<RegisterWindowResponse> =>
    this.modules.Register.readWindow(request);

  async getRegisterArchiveIndex(
    request: RegisterArchiveIndexRequest,
  ): Promise<RegisterArchiveIndexDto> {
    const result = (
      await this.readRegisterWindow({ ...request, limit: 0, includeArchiveIndex: true })
    ).archiveIndex;
    if (!result) throw Error('Missing requested archiveIndex');
    return result;
  }

  async getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    const result = (await this.readCatalog({ filter, asOfDate, includeFilterOptions: true }))
      .filterOptions;
    if (!result) throw Error('Missing requested filterOptions');
    return result;
  }

  async getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    const result = (await this.readCatalog({ includeAutocompleteCatalog: true }))
      .autocompleteCatalog;
    if (!result) throw Error('Missing requested autocompleteCatalog');
    return result;
  }

  async upsertTransaction(
    input: UpsertTransactionInput,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    return this.modules.Transactions.upsert({ expectedVersion, input });
  }

  async createTransactionsBatch(
    input: CreateTransactionsBatchInput,
    expectedVersion: number,
  ): Promise<BatchMutationResultDto> {
    return this.modules.Transactions.createBatch({ expectedVersion, input });
  }

  async deleteTransaction(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.modules.Transactions.delete({ expectedVersion, id });
  }

  async createBalanceAssertion(
    input: CreateBalanceAssertionInput,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
    return this.modules.Transactions.createBalanceAssertion(input, expectedVersion);
  }

  async deleteBalanceAssertion(id: EntityId, expectedVersion?: number): Promise<MutationResultDto> {
    return this.modules.Transactions.deleteBalanceAssertion({ id, expectedVersion });
  }

  async undoLastAction(): Promise<UndoRedoResultDto> {
    return this.modules.History.undo();
  }

  async redoLastAction(): Promise<UndoRedoResultDto> {
    return this.modules.History.redo();
  }

  async reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    return this.modules.Workspace.reload();
  }

  async switchWorkspaceOutcome(): Promise<WorkspaceSwitchOutcome> {
    const path = await (this.options.pickFolder?.() ?? FileDialog.openFolder());
    return this.modules.Workspace.switchOutcome(path ?? null);
  }

  async switchWorkspace(): Promise<boolean> {
    return (await this.switchWorkspaceOutcome()) === 'switched';
  }

  async autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return this.modules.Transactions.autoBalancePostings(request);
  }

  async syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    return this.modules.FX.syncLatestRates();
  }

  async getGitBackupStatus(): Promise<GitBackupStatusDto> {
    return this.modules.GitBackup.getStatus();
  }

  async initGitBackup(allowNested = false): Promise<GitBackupStatusDto> {
    return this.modules.GitBackup.init({ allowNested });
  }

  async updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto> {
    return this.modules.GitBackup.updateSettings(settings);
  }

  async syncGitBackupNow(): Promise<GitBackupStatusDto> {
    return this.modules.GitBackup.syncNow();
  }

  async resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto> {
    return this.modules.GitBackup.resolveConflict({ action });
  }

  async openWorkspaceInTerminal(): Promise<void> {
    return this.modules.Workspace.openInTerminal();
  }

  async openWorkspaceInFolder(): Promise<void> {
    return this.modules.Workspace.openInFolder();
  }

  async getBudgetCashFlow(input: BudgetCashFlowRequest): Promise<BudgetCashFlowResponse> {
    return this.modules.Budgets.getCashFlow(input);
  }
  async getBudgetCashActivity(
    input: BudgetCashActivityRequest,
  ): Promise<BudgetCashActivityResponse> {
    const result = await this.modules.Budgets.getCashActivity(input);
    return {
      ...result,
      rows: result.rows.map((row) => ({ ...row, series: cashSeries(row.series) })),
    };
  }
  async getBudgetResolutionItems(input: ResolutionFilter): Promise<ResolutionPage> {
    const result = await this.modules.Budgets.getResolutionItems(input);
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        statuses: item.statuses.map(resolutionStatus),
      })),
    };
  }
  async previewBudgetResolution(input: ResolutionRequest): Promise<BudgetPreview> {
    return this.modules.Budgets.previewResolution(input);
  }
  async applyBudgetResolution(input: ResolutionRequest): Promise<MutationResultDto> {
    return this.modules.Budgets.applyResolution(input);
  }
  async previewBudgetImpact(input: BudgetImpact): Promise<BudgetPreview> {
    return this.modules.Budgets.previewImpact(input);
  }
  async getBudgetOverview(params?: { asOfDate?: IsoDate | null }): Promise<BudgetOverviewDto> {
    return this.modules.Budgets.readOverview(params);
  }

  async getBudgetAllocations(
    filter?: BudgetAllocationFilterDto | null,
  ): Promise<BudgetAllocationDto[]> {
    return this.modules.Budgets.getAllocations(filter);
  }

  async upsertProject(input: RawProjectDto, expectedVersion?: number): Promise<MutationResultDto> {
    const cleanInput: RawProjectDto = {
      name: input.name,
      status: input.status,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
      description: input.description ?? null,
    };
    return this.modules.Projects.upsert(cleanInput, expectedVersion);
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
    return this.modules.Projects.upsertWithCaps(cleanInput, expectedVersion);
  }

  async readPreviewCloseProject(input: PreviewCloseProjectInputDto) {
    return this.modules.Projects.readPreviewClose({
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
    return this.modules.Projects.previewClose(cleanInput);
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
    return this.modules.Projects.close({ expectedVersion, input: cleanInput });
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
    return this.modules.Budgets.setAccountsOnBudget({
      expectedVersion,
      updates: cleanUpdates,
      budgetStartDate: budgetStartDate ?? null,
    });
  }

  async setBudgetStartDate(
    startDate: IsoDate | null,
    expectedVersion: number,
  ): Promise<MutationResultDto> {
    return this.modules.Budgets.setStartDate({ expectedVersion, startDate });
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
    return this.modules.Budgets.upsertEnvelope({ expectedVersion, input: cleanInput });
  }

  async deleteBudgetEnvelope(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.modules.Budgets.deleteEnvelope({ expectedVersion, id });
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
    return this.modules.Projects.upsertBudgetCap(cleanInput, expectedVersion);
  }

  async deleteProjectBudgetCap(
    project: string,
    currency: string,
    expectedVersion?: number,
  ): Promise<MutationResultDto> {
    return this.modules.Projects.deleteBudgetCap({ project, currency, expectedVersion });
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
    return this.modules.Budgets.upsertAllocation({ expectedVersion, input: cleanInput });
  }

  async deleteBudgetAllocation(id: EntityId, expectedVersion: number): Promise<MutationResultDto> {
    return this.modules.Budgets.deleteAllocation({ expectedVersion, id });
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
    return this.modules.Budgets.createAllocationsBatch({
      expectedVersion,
      allocations: cleanAllocations,
      description: params.description ?? null,
    });
  }

  async subscribeEvents(handlers: Parameters<LedgerApi['subscribeEvents']>[0]) {
    let active = true;
    const deliver = (event: WorkspaceAppEvent) => {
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
    const id = this.modules.Workspace.subscribe(deliver);
    return () => {
      if (!active) return;
      active = false;
      this.modules.Workspace.unsubscribe(id);
    };
  }
}
