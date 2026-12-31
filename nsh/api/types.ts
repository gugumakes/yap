import type * as Native from 'yap-native';

// Amounts are decimal strings. Persistent IDs and snapshot versions must be safe integers.
export type WireDecimal = string;
export type EntityId = number;
export type IsoDate = string;

export type AccountRootType = Native.AccountRootType;
export type TxKind = Native.RegisterTxKind;
export type TxStatus = Native.RegisterTxStatus;
export type ProjectStatus = Native.ProjectStatus;
export type ValuationStatus = Native.ValuationStatus;
export type TagFilterScope = Native.RegisterTagFilterScope;
export type CurrencyAmount = Native.RegisterCurrencyAmount;

export interface ProjectDto {
  id: number;
  name: string;
  status: ProjectStatus;
  startDate: IsoDate | null;
  endDate: IsoDate | null;
  description: string | null;
}

export type BalanceAssertionStatusDto = Native.RegisterBalanceAssertion;
export type AccountTreeNodeDto = Native.AccountTreeNode;
export type PostingDto = Native.RegisterPosting;
export type TransactionDto = Native.RegisterTransaction;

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
  postings: PostingInput[];
}

export type RefundRequest = Native.RefundRequestInput;

export interface CreateTransactionsBatchInput {
  refund?: RefundRequest;
  sourceTxUpdate?: UpsertTransactionInput | null;
  transactions: UpsertTransactionInput[];
  description?: string | null;
}

export type CreateBalanceAssertionInput = Native.BalanceAssertionInput;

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

export type RegisterFilterOptions = Native.RegisterFilterOptions;

export interface RegisterPageRequest {
  filter: RegisterFilter;
  offset: number;
  limit: number;
  sortDirection: 'desc' | 'asc';
}

export type RegisterRowDto = Native.RegisterRow;
export type RegisterAccountStatsDto = Native.RegisterAccountStats;
export type RegisterPageResponse = Native.RegisterPageResponse;

export type RegisterMonthBucketDto = Native.RegisterMonthBucket;
export type RegisterArchiveIndexDto = Native.RegisterArchiveIndex;
export type ValuedTotalDto = Native.ValuedTotal;
export type DashboardMonthPointDto = Native.DashboardMonthPoint;
export type DashboardCategoryItemDto = Native.DashboardCategoryItem;
export type UpcomingExpenseItemDto = Native.UpcomingExpenseItem;
export type OverviewDto = Native.Overview;
export type SankeyNodeDto = Native.SankeyNode;
export type SankeyLinkDto = Native.SankeyLink;
export type CashflowAnalyticsDto = Native.CashflowAnalytics;
export type HierarchyBreakdownNodeDto = Native.HierarchyBreakdownNode;
export type HierarchyBreakdownDto = Native.HierarchyBreakdown;
export type NetWorthGroupBy = Native.NetWorthGroupBy;
export type SeriesKeyDto = Native.SeriesKey;
export type NetWorthAnalyticsDto = Native.NetWorthAnalytics;
export type ActivityDimension = Native.ActivityDimension;
export type DimensionBreakdownItemDto = Native.DimensionBreakdownItem;
export type ProjectDetailSeriesDto = Native.ProjectDetailSeries;
export type ActivityAnalyticsDto = Native.ActivityAnalytics;
export type FxHistoryDto = Native.FxHistory;
export type WorkspaceHealthDto = Native.WorkspaceHealth;
export type AutocompleteAccountItem = Native.AutocompleteAccountItem;
export type AutocompleteCatalogDto = Native.AutocompleteCatalog;
export type WorkspaceSummaryDto = Native.WorkspaceSummary;
export type MutationResultDto = Native.MutationResult;
export type SyncFxRatesResultDto = Native.SyncFxRatesResult;
export type AutoBalanceRequest = Extract<Native.AutoBalanceRequestInput, { postings: unknown }>;
export type GitResolutionAction = Native.GitResolutionAction;
export type GitBackupSettingsDto = Native.GitBackupSettings;
export type GitBackupStatusDto = Native.GitBackupStatus;
export type AccountOnBudgetUpdateDto = Native.AccountOnBudgetUpdateInput;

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

export type CloseProjectInputDto = Native.CloseProjectInput;
export type PreviewCloseProjectInputDto = Native.PreviewCloseProjectInput;
export type BudgetCadence = Native.BudgetCadenceInput;
export type ProjectBudgetCapDto = Native.ProjectBudgetCap;
export type AutoAllocateRule = Native.AutoAllocateRuleOutput;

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

export type UnbudgetedOutflowItemDto = Native.UnbudgetedOutflowItem;
export type CurrencyBudgetPoolDto = Native.CurrencyBudgetPool;
export type BudgetEnvelopeEvaluationDto = Native.BudgetEnvelopeEvaluation;
export type ProjectBudgetSummaryDto = Native.ProjectBudgetSummary;
export type BudgetOverviewDto = Native.BudgetOverview;
export type EnvelopeDetail = Native.EnvelopeDetail;
export type BudgetPeriodScope = Native.BudgetPeriodScope;
export type BudgetEstimate = Native.BudgetEstimateInput;
export type BudgetCashFlowRequest = Native.BudgetCashFlowRequestInput;
export type BudgetCashFlowResponse = Native.BudgetCashFlowResponse;
export type BudgetCashActivityRequest = Native.BudgetCashActivityRequestInput;
export type BudgetAllocationFilterDto = Native.BudgetAllocationFilterInput;
export type BudgetAllocationDto = Native.BudgetAllocation;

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

export type BudgetLeg = Native.BudgetLeg;
export type ResolutionPart = Native.BudgetResolutionPart;

export type ResolutionStatus =
  | 'direct'
  | 'unbudgeted'
  | 'needsSplit'
  | 'needsValue'
  | 'settled'
  | 'needsReview'
  | 'refund'
  | 'refunded';

export type ResolutionItem = Omit<Native.BudgetResolutionItem, 'statuses'> & {
  statuses: ResolutionStatus[];
};
export type ResolutionRequest = Native.BudgetResolutionRequestInput;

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

export type BudgetPreview = Native.BudgetPreview;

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

export type RegisterWindowRequest = Native.RegisterWindowRequestInput;
export type RegisterWindowResponse = Native.RegisterWindowResponse;
