/**
 * Typed IPC Contract (v3.0) shared between Svelte 5 Frontend and Tauri v2 Rust Host (`src-tauri/`).
 *
 * Contract Invariants (§3.1 & §4.1):
 * - All monetary amounts cross IPC as exact decimal strings (`WireDecimal = string`).
 * - All persistent entity IDs (`EntityId = number`) and snapshot versions are strictly <= 2^53 - 1
 *   (default creation integer: YYYYMMDD + SSSSS + RRR, e.g. 2026051451234829).
 * - Payee lives on Posting; Tag lives on both Transaction and Posting; Project lives on Transaction.
 * - BalanceAssertion uses End-of-Day semantics.
 * - Display FX valuation explicitly surfaces Complete | Stale | Partial | Unvalued states.
 */

export type WireDecimal = string;
export type EntityId = number;
export type IsoDate = string; // YYYY-MM-DD

export type AccountRootType = 'assets' | 'liabilities' | 'equity' | 'income' | 'expenses';
export type TxKind = 'standard' | 'exchange';
export type TxStatus = 'cleared' | 'pending';
export type ProjectStatus = 'active' | 'completed' | 'archived';
export type ValuationStatus = 'complete' | 'stale' | 'partial' | 'unvalued';
export type DiagnosticSeverity = 'error' | 'warning';
export type TagFilterScope = 'effective' | 'transaction' | 'posting';

export interface CurrencyAmount {
  currency: string;
  amount: WireDecimal;
}

export interface AccountDto {
  id: number;
  name: string;
  rootType: AccountRootType;
  openDate: IsoDate;
  closeDate: IsoDate | null;
  allowedCurrencies: string[];
}

export interface ProjectDto {
  id: number;
  name: string;
  status: ProjectStatus;
  startDate: IsoDate | null;
  endDate: IsoDate | null;
  description: string | null;
}

export interface TagDto {
  name: string;
  color: string | null;
  description: string | null;
}

export interface BalanceAssertionStatusDto {
  id: EntityId;
  date: IsoDate;
  account: string;
  currency: string;
  expected: WireDecimal;
  actual: WireDecimal;
  difference: WireDecimal;
  passed: boolean;
}

export interface AccountTreeNodeDto {
  name: string;
  segment: string;
  rootType: AccountRootType;
  isVirtual: boolean;
  isClosed: boolean;
  openDate: IsoDate | null;
  closeDate: IsoDate | null;
  allowedCurrencies: string[];
  /** Raw ledger-signed balances booked directly to this account */
  directBalances: CurrencyAmount[];
  /** Raw ledger-signed rollup of this account + descendants */
  rollupBalances: CurrencyAmount[];
  /** Display-sign converted rollup (negated for liabilities/equity/income) */
  displayRollupBalances: CurrencyAmount[];
  latestAssertion: BalanceAssertionStatusDto | null;
  children: AccountTreeNodeDto[];
}

export interface PostingDto {
  account: string;
  amount: WireDecimal;
  currency: string;
  payee: string | null;
  tags: string[];
  links?: string[];
  memo: string | null;
  autoTrading: boolean;
}

export interface TransactionDto {
  id: EntityId;
  date: IsoDate;
  kind: TxKind;
  status: TxStatus;
  seq?: number | null;
  project: string | null;
  tags: string[];
  memo: string;
  postings: PostingDto[];
}

export interface PostingInput {
  account: string;
  amount: WireDecimal;
  currency: string;
  payee: string | null;
  tags: string[];
  links?: string[];
  memo: string | null;
}

export interface UpsertTransactionInput {
  id: EntityId | null;
  date: IsoDate;
  kind: TxKind;
  status: TxStatus;
  project: string | null;
  tags: string[];
  memo: string;
  /** Business postings only; backend auto-generates Equity:Trading:<CCY> when kind === 'exchange'. */
  postings: PostingInput[];
}

export interface CreateTransactionsBatchInput {
  sourceTxUpdate?: UpsertTransactionInput | null;
  transactions: UpsertTransactionInput[];
  description?: string | null;
}

export interface BatchMutationResultDto {
  snapshotVersion: number;
  entityIds: EntityId[];
  updatedSourceId: EntityId | null;
  summary: WorkspaceSummaryDto;
}

export interface CreateBalanceAssertionInput {
  date: IsoDate;
  account: string;
  amount: WireDecimal;
  currency: string;
}

export interface RegisterFilter {
  dateFrom: IsoDate | null;
  dateTo: IsoDate | null;
  accountPrefix: string | null;
  project: string | null;
  tag: string | null;
  tagScope: TagFilterScope;
  payee: string | null;
  link?: string | null;
  status: TxStatus | null;
  kind: TxKind | null;
  search: string | null;
}

export interface RegisterFilterOptions {
  projects: string[];
  accounts: string[];
  tags: string[];
  payees: string[];
}

export interface RegisterPageRequest {
  filter: RegisterFilter;
  offset: number;
  limit: number;
  sortDirection: 'desc' | 'asc';
}

export interface RegisterRowDto {
  kind: 'transaction' | 'balance';
  transaction: TransactionDto | null;
  balanceAssertion: BalanceAssertionStatusDto | null;
  /** Filtered account activity through this transaction, for the currencies it contributes. */
  runningBalance?: CurrencyAmount[];
}

export interface RegisterPageResponse {
  snapshotVersion: number;
  totalCount: number;
  offset: number;
  rows: RegisterRowDto[];
  /** Filtered account activity over the entire result, including all pages. */
  finalBalance?: CurrencyAmount[];
}

export interface RegisterArchiveIndexRequest {
  filter: RegisterFilter;
  sortDirection: 'desc' | 'asc';
}

export interface RegisterMonthBucketDto {
  year: number;
  month: number;
  yearMonth: string;
  txCount: number;
  balanceCount: number;
  dayCount: number;
  pendingCount: number;
  failedAssertionCount: number;
}

export interface RegisterArchiveIndexDto {
  snapshotVersion: number;
  totalCount: number;
  years: number[];
  months: RegisterMonthBucketDto[];
}

export interface ValuedTotalDto {
  displayCurrency: string;
  amount: WireDecimal | null;
  status: ValuationStatus;
  oldestQuoteDate: IsoDate | null;
  missingCurrencies: string[];
  staleCurrencies: string[];
  nativeBreakdown: CurrencyAmount[];
}

export interface FxQuoteDisplayDto {
  currency: string;
  rate: WireDecimal | null;
  quoteDate: IsoDate | null;
  isStale: boolean;
}

export interface DashboardMonthPointDto {
  month: string; // YYYY-MM
  income: ValuedTotalDto;
  expenses: ValuedTotalDto;
  netSavings: ValuedTotalDto;
  netWorth: ValuedTotalDto;
}

export interface DashboardCategoryItemDto {
  account: string;
  label: string;
  total: ValuedTotalDto;
}

export type UpcomingExpenseKind = 'installment' | 'recurring' | 'scheduled';

export interface UpcomingExpenseItemDto {
  id: EntityId;
  date: IsoDate;
  label: string;
  account: string;
  kind: UpcomingExpenseKind;
  total: ValuedTotalDto;
}

export interface OverviewDto {
  asOfDate: IsoDate;
  month: string; // YYYY-MM
  displayCurrency: string;
  assets: ValuedTotalDto;
  liabilities: ValuedTotalDto;
  netWorth: ValuedTotalDto;
  monthlyIncome: ValuedTotalDto;
  monthlyExpenses: ValuedTotalDto;
  monthlyNetSavings: ValuedTotalDto;
  fxCoverageStatus: ValuationStatus;
  oldestFxDate: IsoDate | null;
  missingFxCurrencies: string[];
  staleFxCurrencies: string[];
  fxQuotes: FxQuoteDisplayDto[];
  isFiltered: boolean;
  matchedTxCount: number;
  periodFrom: IsoDate | null;
  periodTo: IsoDate;
  monthlySeries: DashboardMonthPointDto[];
  topExpenses: DashboardCategoryItemDto[];
  assetAllocation: DashboardCategoryItemDto[];
  pendingTxCount: number;
  failedAssertions: BalanceAssertionStatusDto[];
  upcomingExpenses: UpcomingExpenseItemDto[];
  upcomingExpensesTotal: ValuedTotalDto;
  upcomingExpensesCount: number;
}

export type SankeyColumn = 'income' | 'hub' | 'expense' | 'savings';

export interface CashflowMonthPointDto {
  month: string; // YYYY-MM
  income: ValuedTotalDto;
  expenses: ValuedTotalDto;
  netSavings: ValuedTotalDto;
  /** null when income <= 0 or unvalued */
  savingsRatePct: number | null;
}

export interface SankeyNodeDto {
  id: string;
  label: string;
  accountPrefix: string | null;
  column: SankeyColumn;
  depth: number;
  total: ValuedTotalDto;
}

export interface SankeyLinkDto {
  source: string;
  target: string;
  /** Positive display-currency numeric string used for ribbon thickness */
  value: WireDecimal;
  total: ValuedTotalDto;
}

export interface CashflowAnalyticsDto {
  asOfDate: IsoDate;
  periodFrom: IsoDate | null;
  periodTo: IsoDate;
  displayCurrency: string;
  isFiltered: boolean;
  matchedTxCount: number;
  totalIncome: ValuedTotalDto;
  totalExpenses: ValuedTotalDto;
  netSavings: ValuedTotalDto;
  savingsRatePct: number | null;
  monthlySeries: CashflowMonthPointDto[];
  sankeyNodes: SankeyNodeDto[];
  sankeyLinks: SankeyLinkDto[];
}

export interface HierarchyBreakdownNodeDto {
  account: string;
  segment: string;
  label: string;
  depth: number;
  isLeaf: boolean;
  total: ValuedTotalDto;
  /** Percentage of root positive total (0..100, 1 decimal), null if unvalued or root <= 0 */
  sharePct: number | null;
  children: HierarchyBreakdownNodeDto[];
}

export interface CurrencyExposureItemDto {
  currency: string;
  nativeAmount: WireDecimal;
  valuedTotal: ValuedTotalDto;
  sharePct: number | null;
}

export interface HierarchyBreakdownDto {
  asOfDate: IsoDate;
  periodFrom: IsoDate | null;
  periodTo: IsoDate;
  displayCurrency: string;
  rootType: AccountRootType;
  isFiltered: boolean;
  root: HierarchyBreakdownNodeDto;
  currencyExposure: CurrencyExposureItemDto[];
}

export type NetWorthGroupBy = 'category' | 'currency' | 'owner';

export interface SeriesKeyDto {
  key: string;
  label: string;
  accountPrefix: string | null;
}

export interface SeriesSliceDto {
  key: string;
  total: ValuedTotalDto;
}

export interface NetWorthSeriesPointDto {
  month: string; // YYYY-MM
  date: IsoDate; // effective month-end date clamped to asOfDate
  assetsTotal: ValuedTotalDto;
  liabilitiesTotal: ValuedTotalDto;
  netWorth: ValuedTotalDto;
  assetSlices: SeriesSliceDto[];
  liabilitySlices: SeriesSliceDto[];
}

export interface NetWorthAnalyticsDto {
  asOfDate: IsoDate;
  displayCurrency: string;
  groupBy: NetWorthGroupBy;
  ownerModeEnabled: boolean;
  isFiltered: boolean;
  assetSeriesKeys: SeriesKeyDto[];
  liabilitySeriesKeys: SeriesKeyDto[];
  points: NetWorthSeriesPointDto[];
}

export type ActivityDimension = 'project' | 'tag' | 'payee';

export interface DailyActivityCellDto {
  date: IsoDate;
  txCount: number;
  expenses: ValuedTotalDto;
  income: ValuedTotalDto;
  net: ValuedTotalDto;
}

export interface DimensionBreakdownItemDto {
  key: string;
  label: string;
  txCount: number;
  /** Gross positive expenses (excluding negative refund postings) */
  grossExpenses: ValuedTotalDto;
  /** Net expenses (after negative/refund postings) */
  netExpenses: ValuedTotalDto;
  income: ValuedTotalDto;
  status: ProjectStatus | null;
  startDate: IsoDate | null;
  endDate: IsoDate | null;
}

export interface ProjectDayPointDto {
  date: IsoDate;
  dailyExpenses: ValuedTotalDto;
  cumulativeExpenses: ValuedTotalDto;
}

export interface ProjectDetailSeriesDto {
  project: string;
  status: ProjectStatus | null;
  startDate: IsoDate | null;
  endDate: IsoDate | null;
  txCount: number;
  grossExpenses: ValuedTotalDto;
  netExpenses: ValuedTotalDto;
  cumulativeSeries: ProjectDayPointDto[];
  categoryBreakdown: DashboardCategoryItemDto[];
}

export interface UpcomingCommitmentMonthDto {
  month: string; // YYYY-MM
  installment: ValuedTotalDto;
  recurring: ValuedTotalDto;
  other: ValuedTotalDto;
  total: ValuedTotalDto;
  txCount: number;
}

export interface ActivityAnalyticsDto {
  asOfDate: IsoDate;
  displayCurrency: string;
  year: number;
  availableYears: number[];
  dimension: ActivityDimension;
  dailyCalendar: DailyActivityCellDto[];
  dimensionItems: DimensionBreakdownItemDto[];
  projectDetail: ProjectDetailSeriesDto | null;
  upcomingCommitments: UpcomingCommitmentMonthDto[];
}

export interface FxHistoryPointDto {
  date: IsoDate;
  rate: WireDecimal;
  isStale: boolean;
}

export interface FxHistoryDto {
  baseCurrency: string;
  displayCurrency: string;
  asOfDate: IsoDate;
  points: FxHistoryPointDto[];
  latestRate: WireDecimal | null;
  latestDate: IsoDate | null;
  minRate: WireDecimal | null;
  maxRate: WireDecimal | null;
  changePct: number | null;
}

export interface DiagnosticDto {
  code: string;
  severity: DiagnosticSeverity;
  file: string | null;
  message: string;
  entityId: EntityId | null;
}

export interface WorkspaceHealthDto {
  isValid: boolean;
  usingLkg: boolean;
  mutationsLocked: boolean;
  syncConflictFiles: string[];
  diagnostics: DiagnosticDto[];
}

export interface AutocompleteAccountItem {
  name: string;
  rootType: AccountRootType;
  allowedCurrencies: string[];
  autofillCurrency: string | null;
  usageCount: number;
  lastUsedDate?: IsoDate | null;
}

export interface AutocompletePayeeItem {
  name: string;
  usageCount: number;
  lastUsedDate?: IsoDate | null;
}

export interface AutocompleteTagItem {
  name: string;
  color: string | null;
  usageCount: number;
  lastUsedDate?: IsoDate | null;
}

export interface AutocompleteProjectItem {
  name: string;
  status: ProjectStatus;
  usageCount: number;
  lastUsedDate?: IsoDate | null;
}

export interface AutocompleteCatalogDto {
  accounts: AutocompleteAccountItem[];
  payees: AutocompletePayeeItem[];
  tags: AutocompleteTagItem[];
  projects: AutocompleteProjectItem[];
  currencies: string[];
}

export interface WorkspaceSummaryDto {
  workspacePath: string;
  displayCurrency: string;
  snapshotVersion: number;
  txCount: number;
  balanceAssertionCount: number;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  ownerMode: boolean;
  ownerEmojis: Record<string, string>;
  health: WorkspaceHealthDto;
}

export interface MutationResultDto {
  snapshotVersion: number;
  entityId: EntityId | null;
  summary: WorkspaceSummaryDto;
}

export interface UndoRedoResultDto {
  applied: boolean;
  conflictReason: string | null;
  summary: WorkspaceSummaryDto;
}

export interface SyncedFxRateDto {
  currency: string;
  rate: WireDecimal | null;
  source: string | null;
}

export interface SyncFxRatesResultDto {
  date: IsoDate;
  displayCurrency: string;
  priceFile: string;
  provider: string | null;
  syncedCount: number;
  missingCurrencies: string[];
  rates: SyncedFxRateDto[];
  snapshotVersion: number;
  summary: WorkspaceSummaryDto;
}

export interface SnapshotPublishedEvent {
  snapshotVersion: number;
}

export interface AutoBalancePostingInput {
  amount: string;
  currency: string;
}

export interface AutoBalanceRequest {
  postings: AutoBalancePostingInput[];
  targetIndex: number;
  kind: TxKind;
}

export type AutoBalanceOutcome =
  | { kind: 'filled'; currency: string; amount: WireDecimal }
  | { kind: 'switch-exchange' }
  | { kind: 'noop' }
  | { kind: 'error'; message: string };

export type GitBackupPhase =
  | 'disabled'
  | 'git-missing'
  | 'not-initialized'
  | 'needs-identity'
  | 'local-only'
  | 'needs-upstream'
  | 'idle'
  | 'syncing'
  | 'diverged-mergeable'
  | 'diverged-conflict'
  | 'auth-required'
  | 'sync-error';

export type GitConflictKind =
  | 'git-conflict'
  | 'ledger-validation'
  | 'in-progress-merge'
  | 'unsupported-git';

export type GitResolutionAction = 'merge' | 'keep-local' | 'use-remote';

export interface GitBackupSettingsDto {
  enabled: boolean;
  autoCommitDebounceSeconds: number;
  autoSyncIntervalMinutes: number;
}

export interface GitDivergenceInfoDto {
  localAhead: number;
  remoteBehind: number;
  localCommits: string[];
  remoteCommits: string[];
  canAutoMerge: boolean;
  conflictKind: GitConflictKind | null;
  conflictedFiles: string[];
  validationErrors: string[];
}

export interface GitBackupStatusDto {
  statusVersion: number;
  phase: GitBackupPhase;
  mutationsLocked: boolean;
  settings: GitBackupSettingsDto;
  gitAvailable: boolean;
  gitVersion: string | null;
  repoInitialized: boolean;
  nestedInParentRepo: boolean;
  parentRepoRoot: string | null;
  branch: string | null;
  remoteName: string | null;
  remoteUrl: string | null;
  upstreamRef: string | null;
  identityConfigured: boolean;
  userName: string | null;
  userEmail: string | null;
  hasUncommittedChanges: boolean;
  ahead: number;
  behind: number;
  lastCommitAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastBackupBranch: string | null;
  divergence: GitDivergenceInfoDto | null;
}

export interface LedgerApi {
  readonly mode: 'tauri' | 'demo';
  getWorkspaceSummary(): Promise<WorkspaceSummaryDto>;
  getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
  }): Promise<OverviewDto>;
  getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]>;
  getCashflowAnalytics(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    sankeyDepth?: number | null;
  }): Promise<CashflowAnalyticsDto>;
  getHierarchyBreakdown(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rootType: AccountRootType;
  }): Promise<HierarchyBreakdownDto>;
  getNetWorthAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    rangeMonths?: number | null;
    groupBy: NetWorthGroupBy;
  }): Promise<NetWorthAnalyticsDto>;
  getActivityAnalytics(params: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
    year?: number | null;
    dimension: ActivityDimension;
    selectedProject?: string | null;
    upcomingMonths?: number | null;
  }): Promise<ActivityAnalyticsDto>;
  getFxHistory(params: {
    currency: string;
    asOfDate?: IsoDate;
    rangeMonths?: number | null;
  }): Promise<FxHistoryDto>;
  queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse>;
  getRegisterArchiveIndex(request: RegisterArchiveIndexRequest): Promise<RegisterArchiveIndexDto>;
  getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions>;
  getAutocompleteCatalog(): Promise<AutocompleteCatalogDto>;
  upsertTransaction(input: UpsertTransactionInput): Promise<MutationResultDto>;
  createTransactionsBatch(input: CreateTransactionsBatchInput): Promise<BatchMutationResultDto>;
  deleteTransaction(id: EntityId): Promise<MutationResultDto>;
  createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto>;
  deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto>;
  undoLastAction(): Promise<UndoRedoResultDto>;
  redoLastAction(): Promise<UndoRedoResultDto>;
  reloadWorkspace(): Promise<WorkspaceSummaryDto>;
  /** Desktop folder picker. Resolves true when a different workspace is active. */
  switchWorkspace?(): Promise<boolean>;
  autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome>;
  syncLatestFxRates(): Promise<SyncFxRatesResultDto>;
  getGitBackupStatus(): Promise<GitBackupStatusDto>;
  initGitBackup(allowNested?: boolean): Promise<GitBackupStatusDto>;
  updateGitBackupSettings(settings: GitBackupSettingsDto): Promise<GitBackupStatusDto>;
  syncGitBackupNow(): Promise<GitBackupStatusDto>;
  resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto>;
  openWorkspaceInTerminal(): Promise<void>;
  openWorkspaceInFolder(): Promise<void>;
  subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
    onGitBackupStatusChanged?: (status: GitBackupStatusDto) => void;
  }): Promise<() => void>;
}

export const EMPTY_REGISTER_FILTER: RegisterFilter = {
  dateFrom: null,
  dateTo: null,
  accountPrefix: null,
  project: null,
  tag: null,
  tagScope: 'effective',
  payee: null,
  link: null,
  status: null,
  kind: null,
  search: null,
};
