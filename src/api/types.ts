/**
 * Shared ledger contract for the Tauri, NSH and in-memory clients.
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
  onBudget?: boolean;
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
  onBudget: boolean;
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
  /** Exchange preflight returns a complete list. Legacy business-only input is also valid. */
  postings: PostingInput[];
}

export interface RefundRequest {
  sourceId: EntityId;
  sourcePostingIndex: number;
  refundPostingIndex: number;
}

export interface CreateTransactionsBatchInput {
  refund?: RefundRequest;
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
  txIds?: EntityId[] | null;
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
  /** Offsets in transaction.postings, before hiding automatic trading legs. */
  matchedPostingIndices?: number[];
  matchedNet?: CurrencyAmount[];
}

/** Raw ledger signs. Classification and chronological order come from the ledger. */
export interface RegisterCurrencyStatsDto {
  currency: string;
  postingCount: number;
  net: WireDecimal;
  inflow: WireDecimal;
  outflow: WireDecimal;
  refund: WireDecimal;
  monthlyAverage: WireDecimal;
  months: { month: string; net: WireDecimal }[];
  eod: {
    date: IsoDate;
    balance: WireDecimal;
    assertionPassed?: boolean;
    /** Absolute assertion actual. All other points are cumulative period activity. */
    assertionOnly?: boolean;
  }[];
  topPayees: { payee: string; amount: WireDecimal; count: number }[];
}

export interface RegisterAccountStatsDto {
  txCount: number;
  postingCount: number;
  currencies: RegisterCurrencyStatsDto[];
}

export interface RegisterPageResponse {
  snapshotVersion: number;
  totalCount: number;
  offset: number;
  rows: RegisterRowDto[];
  /** Filtered account activity over the entire result, including all pages. */
  finalBalance?: CurrencyAmount[];
  /** Full filtered period for accountPrefix queries, independent of offset and limit. */
  accountStats?: RegisterAccountStatsDto;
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
  savingsRatePctExact?: string | null;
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
  savingsRatePctExact?: string | null;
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
  savingsRatePctExact?: string | null;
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
  savingsRatePctExact?: string | null;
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
  onBudget: boolean;
  usageCount: number;
  lastUsedDate?: IsoDate | null;
}

export type AutocompleteAccountItemDto = AutocompleteAccountItem;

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
  hasBudgetResolutions: boolean;
  hasAutoAllocateRules?: boolean;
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

export interface AccountOnBudgetUpdateDto {
  name: string;
  onBudget: boolean;
}

export interface RawProjectDto {
  name: string;
  status: ProjectStatus;
  startDate?: IsoDate | null;
  endDate?: IsoDate | null;
  description?: string | null;
}

export interface UpsertProjectWithCapsInputDto {
  project: RawProjectDto;
  caps: ProjectBudgetCapDto[];
}

export interface CloseProjectInputDto {
  name: string;
  status: ProjectStatus;
  endDate?: IsoDate | null;
  closeDate: IsoDate;
  sweepRemainingBalances?: boolean;
}

export interface PreviewCloseProjectInputDto {
  name: string;
  closeDate: IsoDate;
  endDate?: IsoDate | null;
}

export type BudgetCadence =
  | { kind: 'total'; start?: IsoDate | null; end?: IsoDate | null }
  | { kind: 'days'; count: number; anchor: IsoDate }
  | { kind: 'weeks'; count: number; anchor: IsoDate }
  | { kind: 'months'; count: number; anchor: IsoDate }
  | { kind: 'years'; count: number; anchor: IsoDate };

export interface ProjectBudgetCapDto {
  project: string;
  currency: string;
  target: WireDecimal;
}

export interface AutoAllocateRule {
  from: IsoDate;
  /** Null disables funding from this period onward. */
  target: WireDecimal | null;
}

/** Derived during evaluation, never a mutable allocation record. */
export interface AutoAllocation {
  date: IsoDate;
  amount: WireDecimal;
}

export interface UpsertBudgetEnvelopeInput {
  id?: EntityId | null;
  name: string;
  project: string | null;
  currency: string;
  categories: string[];
  matchAllOutflows: boolean;
  cadence: BudgetCadence;
  target: WireDecimal;
  autoAllocateRules?: AutoAllocateRule[];
  archived: boolean;
  archivedAt?: IsoDate | null;
}

export interface UpsertBudgetAllocationInput {
  id?: EntityId | null;
  date: IsoDate;
  currency: string;
  fromEnvelope: EntityId | null;
  toEnvelope: EntityId | null;
  amount: WireDecimal;
  memo: string | null;
}

export interface UnbudgetedOutflowItemDto {
  project: string | null;
  account: string;
  amount: WireDecimal;
  txCount: number;
  txIds: EntityId[];
}

export interface CurrencyBudgetPoolDto {
  currency: string;
  cashPool: WireDecimal;
  reservedTotal: WireDecimal;
  readyToAssign: WireDecimal;
  isComplete: boolean;
  unbudgetedOutflowTotal: WireDecimal;
  unbudgetedItems: UnbudgetedOutflowItemDto[];
}

export interface BudgetEnvelopeEvaluationDto {
  showAssigned: WireDecimal;
  confirmedSpent: WireDecimal;
  reserved: WireDecimal;
  trueBalances: TrueBalance[];
  sweepable: WireDecimal;
  isComplete: boolean;
  pendingCounts: Record<string, number>;
  id: EntityId;
  name: string;
  project: string | null;
  currency: string;
  categories: string[];
  matchAllOutflows: boolean;
  cadence: BudgetCadence;
  target: WireDecimal;
  autoAllocateRules?: AutoAllocateRule[];
  autoAllocations?: AutoAllocation[];
  autoAllocationShortfall?: WireDecimal;
  archived: boolean;
  archivedAt?: IsoDate | null;
  periodStart: IsoDate | null;
  periodEnd: IsoDate | null;
  carryoverIn: WireDecimal;
  periodAssigned: WireDecimal;
  periodActivity: WireDecimal | null;
  periodActivityTxIds: EntityId[];
  cumulativeAssigned: WireDecimal;
  cumulativeActivity: WireDecimal | null;
  scheduledInPeriod: WireDecimal;
  available: WireDecimal | null;
  underfunded: WireDecimal;
}

export interface ProjectBudgetCurrencySummaryDto {
  isComplete: boolean;
  reservedTotal: WireDecimal;
  currency: string;
  capTarget: WireDecimal | null;
  envelopesTargetTotal: WireDecimal;
  assignedTotal: WireDecimal;
  activityTotal: WireDecimal | null;
  scheduledTotal: WireDecimal;
  availableTotal: WireDecimal | null;
  unbudgetedOutflowTotal: WireDecimal;
}

export interface ProjectBudgetSummaryDto {
  name: string;
  status: ProjectStatus;
  startDate: IsoDate | null;
  endDate: IsoDate | null;
  description: string | null;
  currencies: ProjectBudgetCurrencySummaryDto[];
}

export interface BudgetOverviewDto {
  pendingCounts: Record<string, number>;
  snapshotVersion: number;
  asOfDate: IsoDate;
  budgetStartDate: IsoDate | null;
  displayCurrency: string;
  onBudgetAccounts: string[];
  pools: CurrencyBudgetPoolDto[];
  projects: ProjectBudgetSummaryDto[];
  projectCaps: ProjectBudgetCapDto[];
  envelopes: BudgetEnvelopeEvaluationDto[];
}

export interface BudgetCashFlowRequest {
  asOfDate: IsoDate;
  expectedVersion: number;
  horizon: number;
}

export interface BudgetCashFlowResponse {
  snapshotVersion: number;
  asOfDate: IsoDate;
  series: {
    currency: string;
    opening: WireDecimal;
    points: { date: IsoDate; values: [WireDecimal, WireDecimal, WireDecimal] }[];
  }[];
}

export interface BudgetCashActivityRequest extends BudgetCashFlowRequest {
  currency: string;
  offset: number;
  limit: number;
}

export interface BudgetCashActivityResponse {
  snapshotVersion: number;
  asOfDate: IsoDate;
  total: number;
  rows: {
    date: IsoDate;
    transactionId: EntityId | null;
    name: string;
    amount: WireDecimal;
    series: 0 | 1 | 2;
  }[];
}

export interface BudgetAllocationFilterDto {
  envelopeId?: EntityId | null;
  project?: string | null;
  generalOnly?: boolean;
  currency?: string | null;
  dateFrom?: IsoDate | null;
  dateTo?: IsoDate | null;
}

export interface BudgetAllocationDto {
  id: EntityId;
  date: IsoDate;
  currency: string;
  fromEnvelope: EntityId | null;
  fromEnvelopeName: string | null;
  toEnvelope: EntityId | null;
  toEnvelopeName: string | null;
  amount: WireDecimal;
  memo: string | null;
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
  upsertTransaction(
    input: UpsertTransactionInput,
    expectedVersion: number,
  ): Promise<MutationResultDto>;
  createTransactionsBatch(
    input: CreateTransactionsBatchInput,
    expectedVersion: number,
  ): Promise<BatchMutationResultDto>;
  deleteTransaction(id: EntityId, expectedVersion: number): Promise<MutationResultDto>;
  createBalanceAssertion(
    input: CreateBalanceAssertionInput,
    expectedVersion?: number,
  ): Promise<MutationResultDto>;
  deleteBalanceAssertion(id: EntityId, expectedVersion?: number): Promise<MutationResultDto>;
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
  // Desktop aggregates from the ledger. The in-memory demo can use its local rows.
  getBudgetCashFlow?(input: BudgetCashFlowRequest): Promise<BudgetCashFlowResponse>;
  getBudgetCashActivity?(input: BudgetCashActivityRequest): Promise<BudgetCashActivityResponse>;
  getBudgetResolutionItems(input: ResolutionFilter): Promise<ResolutionPage>;
  previewBudgetResolution(input: ResolutionRequest): Promise<BudgetPreview>;
  applyBudgetResolution(input: ResolutionRequest): Promise<MutationResultDto>;
  previewBudgetImpact(input: BudgetImpact): Promise<BudgetPreview>;
  getBudgetOverview(params?: { asOfDate?: IsoDate | null }): Promise<BudgetOverviewDto>;
  getBudgetAllocations(filter?: BudgetAllocationFilterDto | null): Promise<BudgetAllocationDto[]>;
  upsertProject(input: RawProjectDto, expectedVersion?: number): Promise<MutationResultDto>;
  upsertProjectWithCaps(
    input: UpsertProjectWithCapsInputDto,
    expectedVersion?: number,
  ): Promise<MutationResultDto>;
  previewCloseProject(input: PreviewCloseProjectInputDto): Promise<BudgetEnvelopeEvaluationDto[]>;
  closeProject(input: CloseProjectInputDto, expectedVersion: number): Promise<MutationResultDto>;
  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    budgetStartDate: IsoDate | null | undefined,
    expectedVersion: number,
  ): Promise<MutationResultDto>;
  setBudgetStartDate(
    startDate: IsoDate | null,
    expectedVersion: number,
  ): Promise<MutationResultDto>;
  upsertBudgetEnvelope(
    input: UpsertBudgetEnvelopeInput,
    expectedVersion: number,
  ): Promise<MutationResultDto>;
  deleteBudgetEnvelope(id: EntityId, expectedVersion: number): Promise<MutationResultDto>;
  upsertProjectBudgetCap(
    input: ProjectBudgetCapDto,
    expectedVersion?: number,
  ): Promise<MutationResultDto>;
  deleteProjectBudgetCap(
    project: string,
    currency: string,
    expectedVersion?: number,
  ): Promise<MutationResultDto>;
  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    expectedVersion: number,
  ): Promise<MutationResultDto>;
  deleteBudgetAllocation(id: EntityId, expectedVersion: number): Promise<MutationResultDto>;
  createBudgetAllocationsBatch(
    params: {
      allocations: UpsertBudgetAllocationInput[];
      description?: string | null;
    },
    expectedVersion: number,
  ): Promise<BatchMutationResultDto>;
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
  txIds: null,
};

export interface TrueBalance {
  currency: string;
  assigned: WireDecimal;
  spent: WireDecimal;
  available: WireDecimal;
  overflow: WireDecimal;
}
export interface BudgetLeg {
  index: number;
  account: string;
  currency: string;
  amount: WireDecimal;
  candidates: EntityId[];
  links: string[];
}
export interface ResolutionPart {
  id: EntityId | null;
  kind: 'expense' | 'unbudgeted' | 'excluded' | 'refund' | 'inflow';
  envelopeId: EntityId | null;
  paymentIndex: number | null;
  expenseIndex: number | null;
  paidCurrency: string | null;
  paidAmount: WireDecimal | null;
  expenseCurrency: string | null;
  expenseAmount: WireDecimal | null;
  targetCurrency: string | null;
  targetAmount: WireDecimal | null;
  valueSource: 'payment' | 'expense' | 'manual' | 'pending';
  settled: boolean;
  originalTransactionId: EntityId | null;
  originalPartId: EntityId | null;
  reversedPaidAmount: WireDecimal | null;
}
export interface BudgetResolution {
  id: EntityId;
  transactionId: EntityId;
  date: IsoDate;
  sourceHash: string;
  parts: ResolutionPart[];
}
export type ResolutionStatus =
  | 'direct'
  | 'unbudgeted'
  | 'needsSplit'
  | 'needsValue'
  | 'settled'
  | 'needsReview'
  | 'refund'
  | 'refunded';
export interface ResolutionItem {
  transactionId: EntityId;
  date: IsoDate;
  sourceHash: string;
  payments: BudgetLeg[];
  expenses: BudgetLeg[];
  parts: ResolutionPart[];
  statuses: ResolutionStatus[];
  history: BudgetResolution[];
  conflict: string | null;
  refunded: Record<number, WireDecimal>;
}
export interface ResolutionRequest {
  expectedVersion: number;
  asOfDate: IsoDate;
  changes: {
    transactionId: EntityId;
    effectiveDate: IsoDate;
    sourceHash: string;
    parts: ResolutionPart[];
  }[];
}
export interface ResolutionFilter {
  pending?: boolean;
  historyEnvelopeIds?: EntityId[];
  refundFor?: EntityId;
  asOfDate: IsoDate;
  envelopeId?: EntityId | null;
  transactionId?: EntityId | null;
  status?: ResolutionStatus | null;
  offset?: number;
  limit?: number;
}
export interface ResolutionPage {
  memos: Record<number, string>;
  matchedTotal: number;
  pendingCount: number;
  snapshotVersion: number;
  asOfDate: IsoDate;
  total: number;
  items: ResolutionItem[];
}
export interface BudgetPreview {
  snapshotVersion: number;
  asOfDate: IsoDate;
  before: BudgetOverviewDto;
  after: BudgetOverviewDto;
  affected: EntityId[];
}
export interface BudgetImpact {
  expectedVersion: number;
  asOfDate: IsoDate;
  kind: 'allocation' | 'transaction' | 'accounts' | 'startDate' | 'envelope';
  payload: {
    deleteId?: EntityId;
    allocation?: UpsertBudgetAllocationInput;
    transaction?: UpsertTransactionInput;
    envelope?: UpsertBudgetEnvelopeInput;
    startDate?: IsoDate | null;
    updates?: AccountOnBudgetUpdateDto[];
  };
}

export type WorkspaceSwitchOutcome = 'cancelled' | 'same_root' | 'switched';
export interface RegisterWindowResponse extends RegisterPageResponse {
  selected?: { index: number; row: RegisterRowDto };
  archiveIndex?: RegisterArchiveIndexDto;
  months: { yearMonth: string; page: RegisterPageResponse }[];
}
export type RegisterWindowRequest = Omit<RegisterPageRequest, 'offset'> & {
  offset?: number;
  expandedMonths?: { yearMonth: string; offset: number; limit: number }[];
  selectedId?: number | null;
  includeArchiveIndex?: boolean;
  includeAccountStats?: boolean;
};
type Versioned<T> = { snapshotVersion: number; data: T };
export interface VersionedReads<WindowRequest = RegisterWindowRequest> {
  readDashboard?(
    req?: Parameters<LedgerApi['getOverview']>[0] & { includeAccountTree?: boolean },
  ): Promise<{
    snapshotVersion: number;
    overview: OverviewDto;
    accountTree?: AccountTreeNodeDto[];
  }>;
  readCatalog?(req?: {
    filter?: RegisterFilter;
    asOfDate?: IsoDate | null;
    includeFilterOptions?: boolean;
    includeAutocompleteCatalog?: boolean;
  }): Promise<{
    snapshotVersion: number;
    autocompleteCatalog?: AutocompleteCatalogDto;
    filterOptions?: RegisterFilterOptions;
  }>;
  getWorkspaceHealth?(): Promise<WorkspaceHealthDto>;
  getWorkspaceSnapshotVersion?(): Promise<number>;
  getWorkspaceWritable?(): Promise<boolean>;
  readPreviewCloseProject?(
    input: PreviewCloseProjectInputDto,
  ): Promise<Versioned<BudgetEnvelopeEvaluationDto[]>>;
  readCashflowAnalyticsVersioned?(
    req?: Parameters<LedgerApi['getCashflowAnalytics']>[0],
  ): Promise<Versioned<CashflowAnalyticsDto>>;
  readHierarchyBreakdownVersioned?(
    req: Parameters<LedgerApi['getHierarchyBreakdown']>[0],
  ): Promise<Versioned<HierarchyBreakdownDto>>;
  readNetWorthAnalyticsVersioned?(
    req?: Parameters<LedgerApi['getNetWorthAnalytics']>[0],
  ): Promise<Versioned<NetWorthAnalyticsDto>>;
  readActivityAnalyticsVersioned?(
    req?: Parameters<LedgerApi['getActivityAnalytics']>[0],
  ): Promise<Versioned<ActivityAnalyticsDto>>;
  readFxHistoryVersioned?(
    req: Parameters<LedgerApi['getFxHistory']>[0],
  ): Promise<Versioned<FxHistoryDto>>;
  readRegisterWindow?: (req: WindowRequest) => Promise<RegisterWindowResponse>;
  switchWorkspaceOutcome?: () => Promise<WorkspaceSwitchOutcome>;
}
