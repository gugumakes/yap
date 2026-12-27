import { cell } from '../runtime';
import type { BudgetPreview } from '../api/types';
import {
  EMPTY_REGISTER_FILTER,
  type AccountTreeNodeDto,
  type ActivityAnalyticsDto,
  type ActivityDimension,
  type AutocompleteCatalogDto,
  type BudgetOverviewDto,
  type CashflowAnalyticsDto,
  type CreateTransactionsBatchInput,
  type CurrencyAmount,
  type EntityId,
  type GitBackupStatusDto,
  type HierarchyBreakdownDto,
  type IsoDate,
  type LedgerStoreApi,
  type NetWorthAnalyticsDto,
  type NetWorthGroupBy,
  type OverviewDto,
  type RegisterAccountStatsDto,
  type RegisterArchiveIndexDto,
  type RegisterFilter,
  type RegisterFilterOptions,
  type RegisterRowDto,
  type SyncFxRatesResultDto,
  type TransactionDto,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from '../api/types';
import { todayIso } from '../lib/date';
import { OWNER_TAB_ALL } from '../lib/ledger/account';
import type { NotificationsStore } from './notifications';
import type { NavigationStore } from './navigation';
import type { WorkspaceStore } from './workspace';
import type { RegisterStore } from './register';
import type { DashboardStore } from './dashboard';
import type { AnalyticsStore } from './analytics';
import type { BudgetsStore } from './budgets';
import type { EditorStore } from './editor';
export interface TransactionSource {
  readonly workspaceEpoch: number;
  readonly entityId: EntityId;
  readonly sourceVersion: number;
}

export type ActiveModal =
  | { kind: 'none' }
  | {
      kind: 'transaction';
      seq: number;
      mode: 'create' | 'edit' | 'duplicate' | 'refund';
      initial: TransactionDto | null;
      initialDate?: IsoDate | null;
      initialAccount?: string | null;
      source?: TransactionSource;
      refund?: CreateTransactionsBatchInput['refund'];
      refundLink?: string | null;
    }
  | { kind: 'balance'; seq: number; sourceVersion: number; defaultAccount: string | null }
  | { kind: 'posting-actions'; seq: number; transaction: TransactionDto }
  | {
      kind: 'installment';
      seq: number;
      transaction: TransactionDto;
      source: TransactionSource;
      postingIndex: number;
    }
  | {
      kind: 'repeat';
      seq: number;
      transaction: TransactionDto;
      source: TransactionSource;
      postingIndex: number;
    };

export type AppPage = 'dashboard' | 'transactions' | 'accounts' | 'analytics' | 'budgets';
export type AnalyticsTab = 'cashflow' | 'breakdown' | 'networth' | 'activity';

export interface ToastNotice {
  id: number;
  tone: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface DraftDatePreviewState {
  date: IsoDate;
  workspaceEpoch: number;
  draftSeq: number | null;
  snapshotVersion: number;
  totalCount: number;
  rows: RegisterRowDto[];
  loading: boolean;
  error: string | null;
}

export interface SlipFlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PastedSlipFeedback {
  id: EntityId | null;
  date: IsoDate;
  memo: string;
  mutationKind?: 'create' | 'update';
  summaryLine?: string | null;
  startRect?: SlipFlightRect | null;
  targetRect?: SlipFlightRect | null;
  seq: number;
}

export type RegisterViewMode = 'books' | 'days';

/** Each mutable field is a separate dependency. Replace objects and arrays
 * on write. Request generations, timers and other non-UI state belong to the domain stores. */
export class LedgerState {
  summary: WorkspaceSummaryDto | null = null;
  overview: OverviewDto | null = null;
  accountTree: AccountTreeNodeDto[] = [];
  catalog: AutocompleteCatalogDto = {
    accounts: [],
    payees: [],
    tags: [],
    projects: [],
    currencies: ['CNY', 'USD'],
  };

  activePage: AppPage = 'dashboard';
  accountTreeExpanded: Record<string, boolean> = {};
  accountsOwnerTab: string = OWNER_TAB_ALL;
  analyticsTab: AnalyticsTab = 'cashflow';
  dashboardRangeMonths: 6 | 12 | 60 = 6;
  analyticsLoading: boolean = false;
  analyticsError: string | null = null;
  cashflowAnalytics: CashflowAnalyticsDto | null = null;
  hierarchyBreakdown: HierarchyBreakdownDto | null = null;
  netWorthAnalytics: NetWorthAnalyticsDto | null = null;
  activityAnalytics: ActivityAnalyticsDto | null = null;
  analyticsCashflowMonths: 6 | 12 | 36 | 60 = 12;
  analyticsSankeyDepth: 1 | 2 | 3 = 2;
  analyticsBreakdownRoot: 'expenses' | 'assets' | 'liabilities' | 'income' = 'expenses';
  analyticsNetWorthMonths: 6 | 12 | 36 | 60 = 12;
  analyticsNetWorthGroupBy: NetWorthGroupBy = 'category';
  analyticsActivityYear: number | null = null;
  analyticsActivityDimension: ActivityDimension = 'project';
  analyticsSelectedProject: string | null = null;
  analyticsUpcomingMonths: 6 | 12 = 6;
  budgetOverview: BudgetOverviewDto | null = null;
  budgetLoading: boolean = false;
  budgetError: string | null = null;
  budgetAsOfDate: IsoDate = todayIso();
  selectedBudgetProject: string | null = null;
  selectedBudgetCurrency: string | null = null;
  openBudgetEnvelope: EntityId | null = null;

  asOfDate: IsoDate = todayIso();

  // Filter updates replace the entire value. History can share even large txIds arrays.
  filter: Readonly<RegisterFilter> = { ...EMPTY_REGISTER_FILTER, dateTo: todayIso() };
  options: RegisterFilterOptions | null = null;

  /** Monotonic counter incremented on filter resets so FilterBar cancels pending search debounce even when committed search was null */
  filterResetSeq: number = 0;
  accountTreeSearch = '';
  dayRowLimits: Record<string, number> = {};
  sortDirection: 'desc' | 'asc' = 'desc';

  registerFinalBalance: CurrencyAmount[] | undefined = undefined;
  registerAccountStats: RegisterAccountStatsDto | undefined = undefined;
  registerTotalCount: number = 0;
  registerPage: number = 0;
  registerRows: Map<number, RegisterRowDto> = new Map();
  registerLoadedVersion: number = 0;
  selectedRowIndex: number = 0;
  /** Incremented on explicit keyboard navigation and filter/sort resets so VirtualRegister never yanks scroll on count changes */
  selectionNavSeq: number = 0;

  /** Monthly Ledger Bookshelf Mode: yearly pagination, single open month accordion & lazy on-demand month window */
  registerViewPref: RegisterViewMode = 'books';
  archiveIndex: RegisterArchiveIndexDto | null = null;
  archiveIndexLoadedVersion: number = 0;
  activeArchiveYear: number | null = null;
  openArchiveMonth: string | null = null;
  manualBooksOverride: boolean = false;
  archiveMonthRows: Map<number, RegisterRowDto> = new Map();
  archiveMonthTotalCount: number = 0;
  archiveMonthLoadedVersion: number = 0;
  archiveMonthLoading: boolean = false;
  archiveMonthError: string | null = null;
  archiveMonthSelectedIndex: number = 0;
  archiveMonthOpenSeq: number = 0;

  /** Horizontal nudge (px) from viewport center on medium-width Transactions screens so the target day stays unobstructed */
  printerHorizontalShiftPx: number = 0;

  /** Form modals stay mounted even while Command Palette or Shortcuts Help is toggled on top (P1.7) */
  activeModal: ActiveModal = { kind: 'none' };
  commandPaletteOpen: boolean = false;
  shortcutsHelpOpen: boolean = false;
  gitBackup: GitBackupStatusDto | null = null;
  gitBackupBusy: boolean = false;
  gitBackupModalOpen: boolean = false;
  gitBackupError: string | null = null;

  /** Live POS printer -> horizontal day-column ledger synchronization state (one-way, zero filter mutation) */
  activeDraftDate: IsoDate | null = null;
  editingTxId: EntityId | null = null;
  draftSyncSeq: number | null = null;
  draftPreviewEnabled: boolean = false;
  isDraftDirty: boolean = false;
  discardConfirmOpen: boolean = false;
  lastPastedTx: PastedSlipFeedback | null = null;
  draftDatePreview: DraftDatePreviewState | null = null;
  lastSavedEntityId: EntityId | null = null;

  loading: boolean = true;
  busy: boolean = false;
  fxSyncing: boolean = false;
  switchingWorkspace = false;
  lastFxSync: SyncFxRatesResultDto | null = null;
  /** Non-blocking read-refresh error (does not mask an already-persisted mutation, P1.4) */
  refreshError: string | null = null;
  toasts: ToastNotice[] = [];
  theme: 'light' | 'dark' = 'light';

  failedDraftChunkPageKey: string | null = null;
  pendingHealthEvent: { gen: number; health: WorkspaceHealthDto } | null = null;
  budgetStale: boolean = true;

  budgetImpact: BudgetPreview | null = null;

  constructor(reactive = true) {
    if (!reactive) return;
    for (const [name, initial] of Object.entries(this)) {
      Object.defineProperty(this, name, cell(initial));
    }
  }
}

// A workspace has one signal graph. Controllers receive this instance, never the app singleton.
export interface StoreContext extends LedgerState {
  readonly api: LedgerStoreApi;
  readonly notifications: NotificationsStore;
  readonly navigation: NavigationStore;
  readonly workspace: WorkspaceStore;
  readonly register: RegisterStore;
  readonly dashboard: DashboardStore;
  readonly analytics: AnalyticsStore;
  readonly budgets: BudgetsStore;
  readonly editor: EditorStore;
}
