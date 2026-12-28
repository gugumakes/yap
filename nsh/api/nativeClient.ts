import process from 'process';
import { AlertDialog } from 'nsh/base';
import { FileDialog } from 'nsh/desktop';
import * as nativeModules from 'yap-native';
import { t } from '../i18n';
import type { LedgerStoreApi, ResolutionStatus } from './types';
import * as budget from '../../src/api/budgetInput';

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

function requested<T, K extends keyof T & string>(result: T, key: K): NonNullable<T[K]> {
  const field = result[key];
  if (!field) throw Error(`Missing requested ${key}`);
  return field;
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

type API = Required<LedgerStoreApi>;

export class NativeLedgerClient implements API {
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

  async switchWorkspace() {
    return (await this.switchWorkspaceOutcome()) === 'switched';
  }

  readDashboard: API['readDashboard'] = async (req) => this.modules.Dashboard.read(req);
  readCatalog: API['readCatalog'] = async (req) => this.modules.Catalog.read(req);
  getOverview: API['getOverview'] = async (req) => (await this.readDashboard(req)).overview;
  getAccountTree: API['getAccountTree'] = async (params) =>
    requested(await this.readDashboard({ ...params, includeAccountTree: true }), 'accountTree');

  readCashflowAnalyticsVersioned: API['readCashflowAnalyticsVersioned'] = async (req) =>
    this.modules.Analytics.readCashflow(req);
  readHierarchyBreakdownVersioned: API['readHierarchyBreakdownVersioned'] = async (req) =>
    this.modules.Analytics.readHierarchy(req);
  readNetWorthAnalyticsVersioned: API['readNetWorthAnalyticsVersioned'] = async (
    req = { groupBy: 'category' },
  ) => this.modules.Analytics.readNetWorth(req);
  readActivityAnalyticsVersioned: API['readActivityAnalyticsVersioned'] = async (
    req = { dimension: 'project' },
  ) => this.modules.Analytics.readActivity(req);
  readFxHistoryVersioned: API['readFxHistoryVersioned'] = async (req) =>
    this.modules.Analytics.readFxHistory(req);

  getCashflowAnalytics: API['getCashflowAnalytics'] = async (req) =>
    (await this.readCashflowAnalyticsVersioned(req)).data;
  getHierarchyBreakdown: API['getHierarchyBreakdown'] = async (req) =>
    (await this.readHierarchyBreakdownVersioned(req)).data;
  getNetWorthAnalytics: API['getNetWorthAnalytics'] = async (req) =>
    (await this.readNetWorthAnalyticsVersioned(req)).data;
  getActivityAnalytics: API['getActivityAnalytics'] = async (req) =>
    (await this.readActivityAnalyticsVersioned(req)).data;
  getFxHistory: API['getFxHistory'] = async (req) => (await this.readFxHistoryVersioned(req)).data;

  queryRegister: API['queryRegister'] = async (req) => this.modules.Register.queryRegister(req);
  readRegisterWindow: API['readRegisterWindow'] = async (req) =>
    this.modules.Register.readWindow(req);

  getRegisterArchiveIndex: API['getRegisterArchiveIndex'] = async (request) =>
    requested(
      await this.readRegisterWindow({ ...request, limit: 0, includeArchiveIndex: true }),
      'archiveIndex',
    );
  getRegisterFilterOptions: API['getRegisterFilterOptions'] = async (filter, asOfDate) =>
    requested(
      await this.readCatalog({ filter, asOfDate, includeFilterOptions: true }),
      'filterOptions',
    );
  getAutocompleteCatalog: API['getAutocompleteCatalog'] = async () =>
    requested(await this.readCatalog({ includeAutocompleteCatalog: true }), 'autocompleteCatalog');

  upsertTransaction: API['upsertTransaction'] = async (input, expectedVersion) =>
    this.modules.Transactions.upsert({ expectedVersion, input });
  createTransactionsBatch: API['createTransactionsBatch'] = async (input, expectedVersion) =>
    this.modules.Transactions.createBatch({ expectedVersion, input });
  deleteTransaction: API['deleteTransaction'] = async (id, expectedVersion) =>
    this.modules.Transactions.delete({ expectedVersion, id });
  createBalanceAssertion: API['createBalanceAssertion'] = async (input, expectedVersion) =>
    this.modules.Transactions.createBalanceAssertion(input, expectedVersion);
  deleteBalanceAssertion: API['deleteBalanceAssertion'] = async (id, expectedVersion) =>
    this.modules.Transactions.deleteBalanceAssertion({ id, expectedVersion });
  autoBalancePostings: API['autoBalancePostings'] = async (req) =>
    this.modules.Transactions.autoBalancePostings(req);
  undoLastAction = async () => this.modules.History.undo();
  redoLastAction = async () => this.modules.History.redo();

  syncLatestFxRates = async () => this.modules.FX.syncLatestRates();
  getGitBackupStatus = async () => this.modules.GitBackup.getStatus();
  initGitBackup = async (allowNested = false) => this.modules.GitBackup.init({ allowNested });
  updateGitBackupSettings: API['updateGitBackupSettings'] = async (settings) =>
    this.modules.GitBackup.updateSettings(settings);
  syncGitBackupNow = async () => this.modules.GitBackup.syncNow();
  resolveGitConflict: API['resolveGitConflict'] = async (action) =>
    this.modules.GitBackup.resolveConflict({ action });

  getBudgetCashFlow: API['getBudgetCashFlow'] = async (input) =>
    this.modules.Budgets.getCashFlow(input);
  getBudgetCashActivity: API['getBudgetCashActivity'] = async (input) => {
    const result = await this.modules.Budgets.getCashActivity(input);
    return {
      ...result,
      rows: result.rows.map((row) => ({ ...row, series: cashSeries(row.series) })),
    };
  };
  getBudgetResolutionItems: API['getBudgetResolutionItems'] = async (input) => {
    const result = await this.modules.Budgets.getResolutionItems(input);
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        statuses: item.statuses.map(resolutionStatus),
      })),
    };
  };
  previewBudgetResolution: API['previewBudgetResolution'] = async (input) =>
    this.modules.Budgets.previewResolution(input);
  applyBudgetResolution: API['applyBudgetResolution'] = async (input) =>
    this.modules.Budgets.applyResolution(input);
  previewBudgetImpact: API['previewBudgetImpact'] = async (input) =>
    this.modules.Budgets.previewImpact(input);
  getBudgetOverview: API['getBudgetOverview'] = async (params) =>
    this.modules.Budgets.readOverview(params);
  getBudgetAllocations: API['getBudgetAllocations'] = async (filter) =>
    this.modules.Budgets.getAllocations(filter);

  upsertProject: API['upsertProject'] = async (input, expectedVersion) =>
    this.modules.Projects.upsert(budget.project(input), expectedVersion);
  upsertProjectWithCaps: API['upsertProjectWithCaps'] = async (input, expectedVersion) =>
    this.modules.Projects.upsertWithCaps(budget.projectWithCaps(input), expectedVersion);
  readPreviewCloseProject: API['readPreviewCloseProject'] = async (input) =>
    this.modules.Projects.readPreviewClose(budget.closing(input));
  previewCloseProject: API['previewCloseProject'] = async (input) =>
    this.modules.Projects.previewClose(budget.closing(input));
  closeProject: API['closeProject'] = async (input, expectedVersion) =>
    this.modules.Projects.close({
      expectedVersion,
      input: budget.closeProject(input),
    });
  upsertProjectBudgetCap: API['upsertProjectBudgetCap'] = async (input, expectedVersion) =>
    this.modules.Projects.upsertBudgetCap(budget.cap(input), expectedVersion);
  deleteProjectBudgetCap: API['deleteProjectBudgetCap'] = async (
    project,
    currency,
    expectedVersion,
  ) => this.modules.Projects.deleteBudgetCap({ project, currency, expectedVersion });

  setAccountsOnBudget: API['setAccountsOnBudget'] = async (
    updates,
    budgetStartDate,
    expectedVersion,
  ) =>
    this.modules.Budgets.setAccountsOnBudget({
      expectedVersion,
      updates: updates.map(budget.account),
      budgetStartDate: budgetStartDate ?? null,
    });
  setBudgetStartDate: API['setBudgetStartDate'] = async (startDate, expectedVersion) =>
    this.modules.Budgets.setStartDate({ expectedVersion, startDate });
  upsertBudgetEnvelope: API['upsertBudgetEnvelope'] = async (input, expectedVersion) =>
    this.modules.Budgets.upsertEnvelope({ expectedVersion, input: budget.envelope(input) });
  deleteBudgetEnvelope: API['deleteBudgetEnvelope'] = async (id, expectedVersion) =>
    this.modules.Budgets.deleteEnvelope({ expectedVersion, id });
  upsertBudgetAllocation: API['upsertBudgetAllocation'] = async (input, expectedVersion) =>
    this.modules.Budgets.upsertAllocation({ expectedVersion, input: budget.allocation(input) });
  deleteBudgetAllocation: API['deleteBudgetAllocation'] = async (id, expectedVersion) =>
    this.modules.Budgets.deleteAllocation({ expectedVersion, id });
  createBudgetAllocationsBatch: API['createBudgetAllocationsBatch'] = async (
    { allocations, description },
    expectedVersion,
  ) =>
    this.modules.Budgets.createAllocationsBatch({
      expectedVersion,
      allocations: allocations.map(budget.allocation),
      description: description ?? null,
    });

  async subscribeEvents(handlers: Parameters<API['subscribeEvents']>[0]) {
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
