import process from 'process';
import { AlertDialog } from 'nsh/base';
import { FileDialog } from 'nsh/desktop';
import * as native from 'yap-native';
import { t } from '../i18n';
import type * as Ledger from './types';
import * as budget from './budgetInput';

// The generated module uses number/string for these two domain-specific
// discriminants. Reject unexpected native values before the UI consumes them.
function cashSeries(value: number): 0 | 1 | 2 {
  if (value === 0 || value === 1 || value === 2) return value;
  throw Error(`Invalid cash series: ${value}`);
}

function resolutionStatus(value: string): Ledger.ResolutionStatus {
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

// The UI uses the same typed client as the integration tests.
export type LedgerApi = Omit<
  NativeLedgerClient,
  'init' | 'openAt' | 'reset' | 'takeRestoreWarning'
>;

export type TypedNativeModules = typeof native;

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

export function createNativeLedgerClient(config: NativeClientOptions = {}) {
  const client = new NativeLedgerClient({ ...native, ...config.modules }, config);
  const dataDir = config.dataDir === undefined ? (process.dataDir ?? null) : config.dataDir;
  client.init(dataDir, dataDir);
  return client;
}

export class NativeLedgerClient {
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

  getWorkspaceHealth = async () => this.modules.Workspace.getHealth();
  getWorkspaceSnapshotVersion = async () => this.modules.Workspace.getSnapshotVersion();
  getWorkspaceWritable = async () => this.modules.Workspace.getWritable();
  reloadWorkspace = async () => this.modules.Workspace.reload();
  openWorkspaceInTerminal = async () => this.modules.Workspace.openInTerminal();
  openWorkspaceInFolder = async () => this.modules.Workspace.openInFolder();

  async getWorkspaceSummary() {
    const warning = this.takeRestoreWarning();
    if (warning !== null)
      await (this.options.showAlert ?? showAlert)(t('Workspace restore warning'), warning);
    return this.modules.Workspace.getSummary();
  }

  async switchWorkspaceOutcome() {
    const path = await (this.options.pickFolder?.() ?? FileDialog.openFolder());
    return this.modules.Workspace.switchOutcome(path ?? null);
  }

  readDashboard = async (request?: native.DashboardReadRequestInput) =>
    this.modules.Dashboard.read(request);
  readCatalog = async (request?: native.CatalogReadRequestInput) =>
    this.modules.Catalog.read(request);
  setAccountFavourite = async (name: string, favourite: boolean, expectedVersion: number) =>
    this.modules.Catalog.setAccountFavourite({ name, favourite, expectedVersion });
  readCashflow = async (request?: native.CashflowAnalyticsRequestInput) =>
    this.modules.Analytics.readCashflow(request);
  readHierarchy = async (request: native.HierarchyBreakdownRequestInput) =>
    this.modules.Analytics.readHierarchy(request);
  readNetWorth = async (request: native.NetWorthAnalyticsRequestInput = { groupBy: 'category' }) =>
    this.modules.Analytics.readNetWorth(request);
  readActivity = async (request: native.ActivityAnalyticsRequestInput = { dimension: 'project' }) =>
    this.modules.Analytics.readActivity(request);
  readFxHistory = async (request: native.FxHistoryRequestInput) =>
    this.modules.Analytics.readFxHistory(request);
  queryRegister = async (request: Ledger.RegisterPageRequest) =>
    this.modules.Register.queryRegister(request);
  readRegisterWindow = async (request: native.RegisterWindowRequestInput) =>
    this.modules.Register.readWindow(request);

  upsertTransaction = async (input: Ledger.UpsertTransactionInput, expectedVersion: number) =>
    this.modules.Transactions.upsert({ expectedVersion, input });
  createTransactionsBatch = async (
    input: Ledger.CreateTransactionsBatchInput,
    expectedVersion: number,
  ) => this.modules.Transactions.createBatch({ expectedVersion, input });
  deleteTransaction = async (id: number, expectedVersion: number) =>
    this.modules.Transactions.delete({ expectedVersion, id });
  createBalanceAssertion = async (input: native.BalanceAssertionInput, expectedVersion?: number) =>
    this.modules.Transactions.createBalanceAssertion(input, expectedVersion);
  deleteBalanceAssertion = async (id: number, expectedVersion?: number) =>
    this.modules.Transactions.deleteBalanceAssertion({ id, expectedVersion });
  autoBalancePostings = async (req: native.AutoBalanceRequestInput) =>
    this.modules.Transactions.autoBalancePostings(req);
  undoLastAction = async () => this.modules.History.undo();
  redoLastAction = async () => this.modules.History.redo();

  syncLatestFxRates = async () => this.modules.FX.syncLatestRates();
  getGitBackupStatus = async () => this.modules.GitBackup.getStatus();
  initGitBackup = async (allowNested = false) => this.modules.GitBackup.init({ allowNested });
  updateGitBackupSettings = async (settings: native.GitBackupSettingsInput) =>
    this.modules.GitBackup.updateSettings(settings);
  syncGitBackupNow = async () => this.modules.GitBackup.syncNow();
  resolveGitConflict = async (action: native.GitResolutionAction) =>
    this.modules.GitBackup.resolveConflict({ action });

  readEnvelopeDetail = async (input: native.EnvelopeDetailRequestInput) =>
    this.modules.Budgets.readEnvelopeDetail(input);
  readPaymentBalance = async (input: native.PaymentBalanceRequestInput) =>
    this.modules.Budgets.readPaymentBalance(input).balance;
  getBudgetCashFlow = async (input: native.BudgetCashFlowRequestInput) =>
    this.modules.Budgets.getCashFlow(input);
  getBudgetCashActivity = async (input: native.BudgetCashActivityRequestInput) => {
    const result = await this.modules.Budgets.getCashActivity(input);
    return {
      ...result,
      rows: result.rows.map((row) => ({ ...row, series: cashSeries(row.series) })),
    };
  };
  getBudgetResolutionItems = async (input: Ledger.ResolutionFilter) => {
    const result = await this.modules.Budgets.getResolutionItems(input);
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        statuses: item.statuses.map(resolutionStatus),
      })),
    };
  };
  previewBudgetResolution = async (input: native.BudgetResolutionRequestInput) =>
    this.modules.Budgets.previewResolution(input);
  applyBudgetResolution = async (input: native.BudgetResolutionRequestInput) =>
    this.modules.Budgets.applyResolution(input);
  previewBudgetImpact = async (input: Ledger.BudgetImpact) =>
    this.modules.Budgets.previewImpact(input);
  getBudgetOverview = async (params?: native.BudgetOverviewRequestInput) =>
    this.modules.Budgets.readOverview(params);
  getBudgetAllocations = async (filter?: native.BudgetAllocationFilterInput | null) =>
    this.modules.Budgets.getAllocations(filter);

  upsertProject = async (input: Ledger.RawProjectDto, expectedVersion?: number) =>
    this.modules.Projects.upsert(budget.project(input), expectedVersion);
  upsertProjectWithCaps = async (
    input: Ledger.UpsertProjectWithCapsInputDto,
    expectedVersion?: number,
  ) => this.modules.Projects.upsertWithCaps(budget.projectWithCaps(input), expectedVersion);
  readPreviewCloseProject = async (input: native.PreviewCloseProjectInput) =>
    this.modules.Projects.readPreviewClose(budget.closing(input));
  closeProject = async (input: native.CloseProjectInput, expectedVersion: number) =>
    this.modules.Projects.close({
      expectedVersion,
      input: budget.closeProject(input),
    });
  upsertProjectBudgetCap = async (input: native.ProjectBudgetCapInput, expectedVersion?: number) =>
    this.modules.Projects.upsertBudgetCap(budget.cap(input), expectedVersion);
  deleteProjectBudgetCap = async (project: string, currency: string, expectedVersion?: number) =>
    this.modules.Projects.deleteBudgetCap({ project, currency, expectedVersion });

  setAccountsOnBudget = async (
    updates: native.AccountOnBudgetUpdateInput[],
    budgetStartDate: string | null | undefined,
    expectedVersion: number,
  ) =>
    this.modules.Budgets.setAccountsOnBudget({
      expectedVersion,
      updates: updates.map(budget.account),
      budgetStartDate: budgetStartDate ?? null,
    });
  setBudgetStartDate = async (startDate: string | null, expectedVersion: number) =>
    this.modules.Budgets.setStartDate({ expectedVersion, startDate });
  upsertBudgetEnvelope = async (input: Ledger.UpsertBudgetEnvelopeInput, expectedVersion: number) =>
    this.modules.Budgets.upsertEnvelope({ expectedVersion, input: budget.envelope(input) });
  deleteBudgetEnvelope = async (id: number, expectedVersion: number) =>
    this.modules.Budgets.deleteEnvelope({ expectedVersion, id });
  upsertBudgetAllocation = async (
    input: Ledger.UpsertBudgetAllocationInput,
    expectedVersion: number,
  ) => this.modules.Budgets.upsertAllocation({ expectedVersion, input: budget.allocation(input) });
  deleteBudgetAllocation = async (id: number, expectedVersion: number) =>
    this.modules.Budgets.deleteAllocation({ expectedVersion, id });
  createBudgetAllocationsBatch = async (
    {
      allocations,
      description,
    }: { allocations: Ledger.UpsertBudgetAllocationInput[]; description?: string | null },
    expectedVersion: number,
  ) =>
    this.modules.Budgets.createAllocationsBatch({
      expectedVersion,
      allocations: allocations.map(budget.allocation),
      description: description ?? null,
    });

  async subscribeEvents(handlers: {
    onSnapshotPublished?: (event: native.WorkspaceSnapshotPublishedEvent) => void;
    onValidityChanged?: (health: native.WorkspaceHealth) => void;
    onGitBackupStatusChanged?: (status: native.GitBackupStatus) => void;
  }) {
    let active = true;
    const id = this.modules.Workspace.subscribe((event) => {
      if (!active) return;
      if (event.type === 'snapshotPublished') handlers.onSnapshotPublished?.(event.payload);
      else if (event.type === 'validityChanged') handlers.onValidityChanged?.(event.payload);
      else if (event.type === 'gitBackupStatusChanged')
        handlers.onGitBackupStatusChanged?.(event.payload);
    });
    return () => {
      if (!active) return;
      active = false;
      this.modules.Workspace.unsubscribe(id);
    };
  }
}
