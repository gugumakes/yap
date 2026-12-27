import { batch, setColorScheme, signal } from 'nsh';
import type { BudgetDialog } from './budgets/session';
import { cell, memo, PageScope, readScroll, restoreScroll } from './runtime';
import { writePreference, THEME_KEY, REGISTER_VIEW_STORAGE_KEY } from './lib/preferences';
import { clearAmountCache } from './lib/ledger/currency';
import { createNativeLedgerClient } from './api/nativeClient';
import { t, systemLabel } from './i18n';
import type { BudgetImpact, BudgetPreview, ResolutionFilter, ResolutionRequest } from './api/types';
import {
  EMPTY_REGISTER_FILTER,
  type AccountOnBudgetUpdateDto,
  type AccountTreeNodeDto,
  type ActivityAnalyticsDto,
  type ActivityDimension,
  type AutocompleteCatalogDto,
  type BudgetAllocationDto,
  type BudgetAllocationFilterDto,
  type BudgetEnvelopeEvaluationDto,
  type BudgetOverviewDto,
  type CashflowAnalyticsDto,
  type CloseProjectInputDto,
  type CreateBalanceAssertionInput,
  type CreateTransactionsBatchInput,
  type CurrencyAmount,
  type EntityId,
  type GitBackupSettingsDto,
  type GitBackupStatusDto,
  type GitResolutionAction,
  type HierarchyBreakdownDto,
  type IsoDate,
  type LedgerStoreApi,
  type NetWorthAnalyticsDto,
  type NetWorthGroupBy,
  type OverviewDto,
  type ProjectBudgetCapDto,
  type ProjectBudgetSummaryDto,
  type RawProjectDto,
  type RegisterAccountStatsDto,
  type RegisterArchiveIndexDto,
  type RegisterFilter,
  type RegisterFilterOptions,
  type RegisterMonthBucketDto,
  type RegisterPageRequest,
  type RegisterPageResponse,
  type RegisterRowDto,
  type SyncFxRatesResultDto,
  type TransactionDto,
  type UnbudgetedOutflowItemDto,
  type UpsertBudgetAllocationInput,
  type UpsertBudgetEnvelopeInput,
  type UpsertProjectWithCapsInputDto,
  type UpsertTransactionInput,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
  type WorkspaceSwitchOutcome,
} from './api/types';
import { clampFilterToMonth } from './features/register/registerLayout';
import { currentMonthIso, isValidIsoDate, monthDateRange, todayIso } from './lib/date';
import { detectKnownOwners, getRowDate, OWNER_TAB_ALL } from './lib/ledger/account';
import { isValidPersistedIsoDate } from './lib/ledger/budget';
import { buildRefundDraft, buildTransactionInput } from './lib/ledger/links';

interface TransactionSource {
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
  | { kind: 'balance'; seq: number; defaultAccount: string | null }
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

const PAGE_SIZE = 200;
const EMPTY_OWNER_EMOJIS: Readonly<Record<string, string>> = {};
const EMPTY_OWNERS: ReadonlySet<string> = new Set();
export const REGISTER_VIEW_PAGE_SIZE = 1000;
export const ARCHIVE_AUTO_FLATTEN_MAX_ROWS = 30;

/** Each mutable field is a separate dependency. Replace objects and arrays
 * on write. Request generations, timers and other non-UI state stay on LedgerStore. */
class LedgerState {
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
  overviewMonth: string = currentMonthIso();

  // Filter updates replace the entire value. History can share even large txIds arrays.
  filter: Readonly<RegisterFilter> = { ...EMPTY_REGISTER_FILTER, dateTo: todayIso() };
  protected options: RegisterFilterOptions | null = null;

  /** Monotonic counter incremented on filter resets so FilterBar cancels pending search debounce even when committed search was null */
  filterResetSeq: number = 0;
  accountTreeSearch = '';
  dayRowLimits: Record<string, number> = {};
  expandedTxIds: ReadonlySet<number> = new Set();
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

  /** Lightweight retracting bezel ghost shown for 200ms after closing/saving NO.80 PRESS */
  exitingPrinterVisible: boolean = false;
  exitingPrinterSeq: number = 0;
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
  tornSlipGhost: PastedSlipFeedback | null = null;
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

  protected failedDraftChunkPageKey: string | null = null;
  protected pendingHealthEvent: { gen: number; health: WorkspaceHealthDto } | null = null;
  protected budgetStale: boolean = true;

  budgetImpact: BudgetPreview | null = null;

  constructor(reactive = true) {
    if (!reactive) return;
    for (const [name, initial] of Object.entries(this)) {
      Object.defineProperty(this, name, cell(initial));
    }
  }
}

export class LedgerStore extends LedgerState {
  readonly budgetDialog = signal<BudgetDialog | null>(null);
  private readonly dialogOpen = memo(() => this.budgetDialog() !== null);
  get budgetModalOpen() {
    return this.dialogOpen();
  }

  private readonly workspaceGeneration = cell(0);
  get workspaceEpoch() {
    return this.workspaceGeneration.get();
  }
  private client?: LedgerStoreApi;
  get api(): LedgerStoreApi {
    return (this.client ??= createNativeLedgerClient());
  }
  get ownerMode() {
    return this.summary?.ownerMode ?? false;
  }
  get ownerEmojis() {
    return (this.ownerMode ? this.summary?.ownerEmojis : undefined) ?? EMPTY_OWNER_EMOJIS;
  }
  private readonly computeKnownOwners = memo(() => {
    return this.ownerMode
      ? detectKnownOwners(this.catalog.accounts, this.ownerEmojis)
      : EMPTY_OWNERS;
  });

  get knownOwners() {
    return this.computeKnownOwners();
  }
  get registerCutoff() {
    return this.asOfDate === todayIso() ? null : this.asOfDate;
  }
  get defaultDateTo(): IsoDate {
    return this.registerCutoff ?? todayIso();
  }
  get effectiveAsOfDate(): IsoDate {
    return this.filter.dateTo ?? this.asOfDate;
  }
  private get effectiveCutoff(): IsoDate | null {
    return (
      this.registerCutoff ?? (this.filter.dateTo !== this.defaultDateTo ? this.filter.dateTo : null)
    );
  }
  get isRegisterActive() {
    return (
      this.activePage === 'transactions' ||
      (this.activePage === 'accounts' && this.filter.accountPrefix !== null)
    );
  }
  private optionsGen = 0;
  private readonly computePeriodAccounts = memo(() => {
    if (!this.effectiveCutoff) return null;
    const names = new Set<string>();
    for (const account of this.options?.accounts ?? []) {
      // Every ancestor is a valid subtree filter, including accounts with no direct postings.
      let prefix = account;
      while (!names.has(prefix)) {
        names.add(prefix);
        const separator = prefix.lastIndexOf(':');
        if (separator < 0) break;
        prefix = prefix.slice(0, separator);
      }
    }
    return names;
  });

  get periodAccounts() {
    return this.computePeriodAccounts();
  }
  private readonly computeFilterCatalog = memo(() => {
    const options = this.options;
    if (!options) return this.catalog;
    const accounts = this.periodAccounts;
    const projects = new Set(options.projects);
    const tags = new Set(options.tags);
    const payees = new Set(options.payees);
    return {
      projects: this.effectiveCutoff
        ? this.catalog.projects.filter((p) => projects.has(p.name))
        : this.catalog.projects,
      accounts: accounts
        ? this.catalog.accounts.filter((a) => accounts.has(a.name))
        : this.catalog.accounts,
      tags: this.catalog.tags.filter((t) => tags.has(t.name)),
      payees: this.catalog.payees.filter((p) => payees.has(p.name)),
    };
  });

  get filterCatalog() {
    return this.computeFilterCatalog();
  }

  private get globalQueryFilter(): RegisterFilter {
    return { ...this.filter, dateTo: this.filter.dateTo ?? this.registerCutoff };
  }

  private async refreshFilterOptions(): Promise<void> {
    const gen = ++this.optionsGen;
    const cutoff = this.effectiveCutoff;
    if (!this.hasActiveFilter && !cutoff && this.filter.tagScope === 'effective') {
      this.options = null;
      return;
    }
    const result = await this.api.getRegisterFilterOptions({ ...this.filter }, cutoff);
    if (gen === this.optionsGen) this.options = result;
  }
  get registerTotalPages() {
    return Math.max(1, Math.ceil(this.registerTotalCount / REGISTER_VIEW_PAGE_SIZE));
  }
  get registerPageStart() {
    return this.registerTotalCount === 0
      ? 0
      : Math.min(this.registerPage * REGISTER_VIEW_PAGE_SIZE, this.registerTotalCount);
  }
  get registerPageEnd() {
    return Math.min(this.registerTotalCount, this.registerPageStart + REGISTER_VIEW_PAGE_SIZE);
  }

  private nextToastId = 1;
  private nextModalSeq = 1;
  private nextPasteSeq = 1;
  private previewGen = 0;
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingGuardedAction: (() => void) | null = null;
  private dayNavInFlight = false;
  private draftPageResolvingKey: string | null = null;
  private tornGhostTimer: ReturnType<typeof setTimeout> | null = null;
  private pastedHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  private exitingPrinterTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightPages = new Map<string, Promise<RegisterPageResponse>>();
  private archiveMonthInflight = new Map<string, Promise<RegisterPageResponse>>();
  private unsubEvents: (() => void) | null = null;
  private gitBackupGen = 0;
  private appliedGitStatusVersion = 0;
  /** Highest snapshotVersion completely and consistently applied across all views */
  private appliedRefreshVersion = 0;
  /** Active in-flight refresh targets keyed by summaryGen so failures roll back cleanly */
  private inFlightRefreshTargets = new Map<number, number>();
  private suppressSnapshotEvents = false;
  private suppressedSnapshotVersion = 0;
  /** Last visible register row window reported by VirtualRegister / ensureRangeLoaded */
  private visibleRange: { start: number; end: number } | null = null;
  /** Last visible open-month row window reported by VirtualRegister / ensureArchiveMonthRangeLoaded */
  private archiveMonthVisibleRange: { start: number; end: number } | null = null;
  /** Durable scroll-to-row-0 request set by filter/sort resets so background refreshes never swallow it */
  private pendingScrollReset = false;
  /** Tracks whether inactive register representations need fetching when the user transitions into them */
  private flatRegisterStale = true;
  private archiveIndexStale = true;

  // Monotonic async request & validity generation counters (P1.5, P2)
  private summaryGen = 0;
  private healthGen = 0;
  private overviewGen = 0;
  private overviewStale = false;
  private treeGen = 0;
  private catalogGen = 0;
  private registerGen = 0;
  private archiveIndexGen = 0;
  private archiveMonthGen = 0;
  private refreshErrGen = 0;
  private analyticsGen = 0;
  private readonly analyticsLoadedKey = new Map<AnalyticsTab, string>();
  private analyticsPendingKey: string | null = null;
  private budgetGen = 0;
  private budgetLoadedVersion = 0;
  private budgetLoadedAsOf: IsoDate | null = null;

  get health(): WorkspaceHealthDto | null {
    return this.summary?.health ?? this.pendingHealthEvent?.health ?? null;
  }
  get isMutationsLocked() {
    return Boolean(this.health?.mutationsLocked || this.gitBackup?.mutationsLocked);
  }
  private get snapshotVersion() {
    return Math.max(this.appliedRefreshVersion, this.summary?.snapshotVersion ?? 0);
  }
  get budgetSnapshotStale() {
    if (this.budgetError) return true;
    if (this.budgetOverview === null) return false;
    if (this.budgetOverview.asOfDate !== this.budgetAsOfDate) return true;
    const expectedVersion = this.snapshotVersion;
    if (expectedVersion > 0 && this.budgetOverview.snapshotVersion < expectedVersion) {
      return true;
    }
    return this.budgetStale;
  }
  get hasSliceFilter() {
    return Boolean(
      this.filter.accountPrefix ||
      this.filter.project ||
      this.filter.tag ||
      this.filter.payee ||
      this.filter.link ||
      this.filter.status ||
      this.filter.kind ||
      (this.filter.txIds !== undefined && this.filter.txIds !== null) ||
      (this.filter.search && this.filter.search.trim()),
    );
  }
  get hasFilterBarFilter() {
    return (
      Boolean(this.filter.dateFrom || this.filter.dateTo !== this.defaultDateTo) ||
      this.hasSliceFilter
    );
  }
  get hasActiveFilter() {
    return this.hasFilterBarFilter;
  }

  get isArchiveAutoFlattened() {
    if (this.registerViewPref !== 'books' || this.manualBooksOverride) return false;
    if (!this.hasActiveFilter) return false;
    const idx = this.archiveIndex;
    if (!idx || idx.totalCount === 0) return false;
    return idx.totalCount <= ARCHIVE_AUTO_FLATTEN_MAX_ROWS || idx.months.length <= 1;
  }

  get effectiveRegisterViewMode(): RegisterViewMode {
    return this.registerViewPref === 'days' || this.isArchiveAutoFlattened ? 'days' : 'books';
  }

  get isBookshelfActive() {
    // A retained shelf must not rebuild as a flat statement when another
    // tab becomes active. Commands outside a page use the active register.
    return (
      (PageScope() ?? this.activePage) === 'transactions' &&
      this.effectiveRegisterViewMode === 'books'
    );
  }

  get needsArchiveIndex() {
    return this.activePage === 'transactions' && this.registerViewPref === 'books';
  }

  get needsOpenArchiveMonth() {
    return (
      this.activePage === 'transactions' && this.isBookshelfActive && this.openArchiveMonth !== null
    );
  }

  get needsFlatRegister() {
    return (
      (this.activePage === 'transactions' && this.effectiveRegisterViewMode === 'days') ||
      (this.activePage === 'accounts' && this.filter.accountPrefix !== null)
    );
  }

  private readonly computeActiveArchiveYearMonths = memo(() => {
    if (!this.archiveIndex || this.activeArchiveYear === null) return [];
    return this.archiveIndex.months.filter((m) => m.year === this.activeArchiveYear);
  });

  get activeArchiveYearMonths(): RegisterMonthBucketDto[] {
    return this.computeActiveArchiveYearMonths();
  }

  private readonly computeArchiveYearsForPager = memo(() => {
    const base = this.archiveIndex?.years ?? [];
    if (
      this.isBookshelfActive &&
      this.activeDraftDate &&
      !this.hasSliceFilter &&
      !this.isDraftDateOutOfRegisterSpan(this.activeDraftDate)
    ) {
      const draftYear = Number(this.activeDraftDate.slice(0, 4));
      if (Number.isInteger(draftYear) && !base.includes(draftYear)) {
        const merged = [...base, draftYear];
        merged.sort((a, b) => (this.sortDirection === 'asc' ? a - b : b - a));
        return merged;
      }
    }
    return base;
  });

  get archiveYearsForPager(): number[] {
    return this.computeArchiveYearsForPager();
  }

  get hasUnloadedOlderRowsInOpenMonth() {
    if (!this.openArchiveMonth || this.archiveMonthTotalCount <= 0) return false;
    const edge = this.sortDirection === 'desc' ? this.archiveMonthTotalCount - 1 : 0;
    return !this.archiveMonthRows.has(edge);
  }

  get hasUnloadedNewerRowsInOpenMonth() {
    if (!this.openArchiveMonth || this.archiveMonthTotalCount <= 0) return false;
    const edge = this.sortDirection === 'desc' ? 0 : this.archiveMonthTotalCount - 1;
    return !this.archiveMonthRows.has(edge);
  }

  constructor(apiOverride?: LedgerStoreApi) {
    super();
    this.client = apiOverride;
  }

  applyTheme(theme: 'dark' | 'light'): void {
    batch(() => {
      this.theme = theme;
      setColorScheme(theme);
    });
  }

  toggleTheme(): void {
    this.applyTheme(this.theme === 'dark' ? 'light' : 'dark');
    writePreference(THEME_KEY, this.theme);
  }

  pushToast(tone: ToastNotice['tone'], message: string): void {
    const id = this.nextToastId++;
    this.toasts = [...this.toasts, { id, tone, message }];
    setTimeout(() => {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    }, 4200);
  }

  dismissToast(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  dismissRefreshError(): void {
    this.refreshErrGen++;
    this.refreshError = null;
  }

  private setRefreshErrorGuarded(errGen: number, message: string): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.refreshError = message;
    }
  }

  private clearRefreshErrorGuarded(errGen: number): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.refreshError = null;
    }
  }

  async init(): Promise<void> {
    this.loading = true;
    const epoch = this.workspaceEpoch;
    this.appliedGitStatusVersion = 0;
    this.gitBackup = null;
    const errGen = ++this.refreshErrGen;
    try {
      this.unsubEvents = await this.api.subscribeEvents({
        onSnapshotPublished: (evt) => {
          if (epoch !== this.workspaceEpoch) return;
          if (this.suppressSnapshotEvents) {
            this.suppressedSnapshotVersion = Math.max(
              this.suppressedSnapshotVersion,
              evt.snapshotVersion,
            );
            return;
          }
          this.requestRefreshForVersion(
            evt.snapshotVersion,
            t('Snapshot updated, but view refresh failed'),
          );
        },
        onValidityChanged: (health) => {
          if (epoch !== this.workspaceEpoch) return;
          const gen = ++this.healthGen;
          this.pendingHealthEvent = { gen, health };
          if (this.summary) {
            this.summary = { ...this.summary, health };
          }
        },
        onGitBackupStatusChanged: (status) => {
          if (epoch !== this.workspaceEpoch) return;
          if (this.applyGitBackupStatus(status, true)) {
            this.gitBackupGen++;
          }
        },
      });
      // Pass errGen so initial read failures are NOT discarded by double-incrementing refreshErrGen (P2)
      await Promise.all([this.refreshAll(errGen), this.loadInitialGitBackupStatus()]);
    } catch (err) {
      const msg = this.errMsg(err);
      this.setRefreshErrorGuarded(errGen, t('Failed to load workspace: {0}', msg));
      this.pushToast('error', t('Failed to load workspace: {0}', msg));
    } finally {
      this.loading = false;
    }
  }

  destroy(): void {
    this.previous = null;
    this.accountTreeSearch = '';
    this.returning.set(null);
    this.markAllAnalyticsStale();
    this.markBudgetStale();
    this.unsubEvents?.();
    this.unsubEvents = null;
    this.previewGen++;
    this.cancelDraftPreviewTimer();
    if (this.tornGhostTimer !== null) {
      clearTimeout(this.tornGhostTimer);
      this.tornGhostTimer = null;
    }
    if (this.pastedHighlightTimer !== null) {
      clearTimeout(this.pastedHighlightTimer);
      this.pastedHighlightTimer = null;
    }
    if (this.exitingPrinterTimer !== null) {
      clearTimeout(this.exitingPrinterTimer);
      this.exitingPrinterTimer = null;
    }
  }

  private cancelDraftPreviewTimer(): void {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
  }

  get isCurrentPageFullyLoaded() {
    if (this.registerPageEnd <= this.registerPageStart) return true;
    const firstChunk = Math.floor(this.registerPageStart / PAGE_SIZE);
    const lastChunk = Math.floor((this.registerPageEnd - 1) / PAGE_SIZE);
    for (let p = firstChunk; p <= lastChunk; p++) {
      const probe = Math.max(this.registerPageStart, p * PAGE_SIZE);
      if (!this.registerRows.has(probe)) return false;
    }
    return true;
  }

  get hasUnloadedOlderRowsOnPage() {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const oldestEdgeIdx =
      this.sortDirection === 'desc' ? this.registerPageEnd - 1 : this.registerPageStart;
    return !this.registerRows.has(oldestEdgeIdx);
  }

  get hasUnloadedNewerRowsOnPage() {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const newestEdgeIdx =
      this.sortDirection === 'desc' ? this.registerPageStart : this.registerPageEnd - 1;
    return !this.registerRows.has(newestEdgeIdx);
  }

  private get currentDraftChunkScopeKey(): string {
    return `${this.registerGen}:${this.registerPage}`;
  }

  private canDateExistInUnloadedCurrentPage(date: IsoDate): boolean {
    if (this.registerPageEnd <= this.registerPageStart || this.isCurrentPageFullyLoaded) {
      return false;
    }
    if (this.failedDraftChunkPageKey === this.currentDraftChunkScopeKey) {
      return false;
    }
    const minFilter = this.filter.dateFrom;
    const maxFilter = this.filter.dateTo ?? this.registerCutoff;
    if (minFilter && date < minFilter) return false;
    if (maxFilter && date > maxFilter) return false;

    let i = this.registerPageStart;
    while (i < this.registerPageEnd) {
      if (this.registerRows.has(i)) {
        i++;
        continue;
      }
      const uStart = i;
      while (i < this.registerPageEnd && !this.registerRows.has(i)) {
        i++;
      }
      const uEnd = i - 1;
      const prevRow = uStart > this.registerPageStart ? this.registerRows.get(uStart - 1) : null;
      const nextRow = uEnd + 1 < this.registerPageEnd ? this.registerRows.get(uEnd + 1) : null;
      const prevDate = prevRow ? getRowDate(prevRow) : null;
      const nextDate = nextRow ? getRowDate(nextRow) : null;

      if (this.sortDirection === 'desc') {
        const fitsAfterPrev = prevDate === null || date <= prevDate;
        const fitsBeforeNext = nextDate === null || date >= nextDate;
        if (fitsAfterPrev && fitsBeforeNext) return true;
      } else {
        const fitsAfterPrev = prevDate === null || date >= prevDate;
        const fitsBeforeNext = nextDate === null || date <= nextDate;
        if (fitsAfterPrev && fitsBeforeNext) return true;
      }
    }
    return false;
  }

  /**
   * Determines whether `date` falls outside the currently visible/filterable register day columns
   * (State C: excluded by FilterBar date/slice filter, or located on another 1,000-row page).
   * Never misclassifies unloaded chunks of the current page using partial 200-row bounds.
   */
  isDraftDateOutOfRegisterSpan(date: IsoDate): boolean {
    if (this.isBookshelfActive) {
      const minFilter = this.filter.dateFrom;
      const maxFilter = this.filter.dateTo ?? this.registerCutoff;
      if (minFilter && date < minFilter) return true;
      if (maxFilter && date > maxFilter) return true;
      if (this.hasSliceFilter) {
        const draftYm = date.slice(0, 7);
        const monthInIndex =
          this.archiveIndex?.months.some((m) => m.yearMonth === draftYm) ?? false;
        if (!monthInIndex) return true;
        if (this.openArchiveMonth === draftYm) {
          for (const r of this.archiveMonthRows.values()) {
            if (getRowDate(r) === date) return false;
          }
          if (this.archiveMonthRows.size < this.archiveMonthTotalCount) {
            return false;
          }
          return true;
        }
        return false;
      }
      return false;
    }

    for (let i = this.registerPageStart; i < this.registerPageEnd; i++) {
      const r = this.registerRows.get(i);
      if (r && getRowDate(r) === date) {
        return false; // State A: already present in loaded page rows
      }
    }
    const minFilter = this.filter.dateFrom;
    const maxFilter = this.filter.dateTo ?? this.registerCutoff;
    if (minFilter && date < minFilter) return true;
    if (maxFilter && date > maxFilter) return true;

    // If an unloaded gap on the current 1,000-row page can chronologically hold `date` (and hasn't failed loading),
    // keep it on the current page while `resolveCurrentPageForDraft` loads the missing chunk(s), even under slice filters.
    if (this.canDateExistInUnloadedCurrentPage(date)) {
      return false;
    }

    // If chunk loading failed while the page is still incomplete, fall back to State C preview so errors surface cleanly.
    if (
      !this.isCurrentPageFullyLoaded &&
      this.failedDraftChunkPageKey === this.currentDraftChunkScopeKey
    ) {
      return true;
    }

    if (this.hasSliceFilter) {
      return true;
    }

    if (this.registerTotalPages > 1 && this.registerPageEnd > this.registerPageStart) {
      const newestEdgeIdx =
        this.sortDirection === 'desc' ? this.registerPageStart : this.registerPageEnd - 1;
      const oldestEdgeIdx =
        this.sortDirection === 'desc' ? this.registerPageEnd - 1 : this.registerPageStart;
      const newestRow = this.registerRows.get(newestEdgeIdx);
      const oldestRow = this.registerRows.get(oldestEdgeIdx);

      const atNewestEdge =
        (this.sortDirection === 'desc' && this.registerPage === 0) ||
        (this.sortDirection === 'asc' && this.registerPage === this.registerTotalPages - 1);
      const atOldestEdge =
        (this.sortDirection === 'asc' && this.registerPage === 0) ||
        (this.sortDirection === 'desc' && this.registerPage === this.registerTotalPages - 1);

      const newestDate = newestRow ? getRowDate(newestRow) : null;
      const oldestDate = oldestRow ? getRowDate(oldestRow) : null;

      if (!atNewestEdge && newestDate && date > newestDate) return true;
      if (!atOldestEdge && oldestDate && date < oldestDate) return true;
    }
    return false;
  }

  // A retained slip or posting menu can outlive the page that supplied it.
  // Key by object, never by ID: different snapshots can contain the same ID.
  private readonly transactionSources = new WeakMap<TransactionDto, TransactionSource>();

  transactionSource(tx: TransactionDto) {
    return this.transactionSources.get(tx);
  }

  private async readRegisterPage(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    const workspaceEpoch = this.workspaceEpoch;
    const page = await this.api.queryRegister(request);
    for (const { transaction } of page.rows) {
      if (transaction && Number.isSafeInteger(page.snapshotVersion))
        this.transactionSources.set(transaction, {
          workspaceEpoch,
          entityId: transaction.id,
          sourceVersion: page.snapshotVersion,
        });
    }
    return page;
  }

  private async loadPageChunksQuietly(startIndex: number, endIndex: number): Promise<boolean> {
    if (this.registerTotalCount === 0 || endIndex < startIndex) return true;
    const gen = this.registerGen;
    const scopeKey = this.currentDraftChunkScopeKey;
    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;
    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.registerTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (this.registerRows.has(offset)) continue;
      const inflightKey = `${gen}:${page}`;
      let reqPromise = this.inflightPages.get(inflightKey);
      if (!reqPromise) {
        reqPromise = this.readRegisterPage({
          filter: filterSnapshot,
          offset,
          limit: PAGE_SIZE,
          sortDirection: sortSnapshot,
        });
        this.inflightPages.set(inflightKey, reqPromise);
        void reqPromise
          .finally(() => {
            if (this.inflightPages.get(inflightKey) === reqPromise) {
              this.inflightPages.delete(inflightKey);
            }
          })
          .catch(() => {});
      }
      try {
        const res = await reqPromise;
        if (gen === this.registerGen && res.snapshotVersion === this.registerLoadedVersion) {
          const next = new Map(this.registerRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.registerRows = next;
          this.registerTotalCount = res.totalCount;
        }
      } catch {
        if (gen === this.registerGen) {
          this.failedDraftChunkPageKey = scopeKey;
        }
        return false;
      }
    }
    return true;
  }

  private async resolveCurrentPageForDraft(date: IsoDate): Promise<void> {
    if (this.registerPageEnd <= this.registerPageStart || this.isCurrentPageFullyLoaded) return;
    const scopeKey = this.currentDraftChunkScopeKey;
    if (this.failedDraftChunkPageKey === scopeKey || this.draftPageResolvingKey === scopeKey) {
      return;
    }
    this.draftPageResolvingKey = scopeKey;
    try {
      await this.loadPageChunksQuietly(this.registerPageStart, this.registerPageEnd - 1);
    } finally {
      if (this.draftPageResolvingKey === scopeKey) {
        this.draftPageResolvingKey = null;
      }
    }
    if (this.activeDraftDate === date && this.draftPreviewEnabled) {
      this.syncDraftPreviewForCurrentState(date);
    }
  }

  private syncDraftPreviewForCurrentState(date: IsoDate): void {
    const onTransactions = this.activePage === 'transactions';
    const onFlatTransactions = onTransactions && !this.isBookshelfActive;
    const canLiveInUnloadedGap = onFlatTransactions && this.canDateExistInUnloadedCurrentPage(date);

    if (canLiveInUnloadedGap) {
      let exactLoaded = false;
      for (let i = this.registerPageStart; i < this.registerPageEnd; i++) {
        const r = this.registerRows.get(i);
        if (r && getRowDate(r) === date) {
          exactLoaded = true;
          break;
        }
      }
      if (!exactLoaded) {
        void this.resolveCurrentPageForDraft(date);
      }
    }

    if (!this.needsDraftPreview(date)) {
      this.cancelDraftPreviewTimer();
      this.previewGen++;
      this.draftDatePreview = null;
      return;
    }

    const cached = this.draftDatePreview;
    if (cached && this.matchesDraftPreview(cached) && cached.error === null) return;

    this.cancelDraftPreviewTimer();
    const gen = ++this.previewGen;
    const pending: DraftDatePreviewState = {
      date,
      workspaceEpoch: this.workspaceEpoch,
      draftSeq: this.draftSyncSeq,
      snapshotVersion: this.snapshotVersion,
      totalCount: 0,
      rows: [],
      loading: true,
      error: null,
    };
    this.draftDatePreview = pending;
    this.previewDebounceTimer = setTimeout(() => {
      this.previewDebounceTimer = null;
      void this.fetchDraftDatePreview(pending, gen);
    }, 120);
  }

  private needsDraftPreview(date: IsoDate): boolean {
    return (
      this.draftPreviewEnabled &&
      this.activeDraftDate === date &&
      (this.draftSyncSeq === null ||
        (this.activeModal.kind === 'transaction' && this.activeModal.seq === this.draftSyncSeq)) &&
      (this.activePage !== 'transactions' || this.isDraftDateOutOfRegisterSpan(date))
    );
  }

  private matchesDraftPreview(preview: DraftDatePreviewState): boolean {
    return (
      preview.workspaceEpoch === this.workspaceEpoch &&
      preview.draftSeq === this.draftSyncSeq &&
      preview.date === this.activeDraftDate &&
      preview.snapshotVersion === this.snapshotVersion
    );
  }

  setDraftSync(
    date: IsoDate | null,
    editingId: EntityId | null,
    ownerSeq?: number,
    enablePreviewQuery = true,
  ): void {
    this.draftSyncSeq = ownerSeq ?? null;
    this.editingTxId = editingId;
    this.draftPreviewEnabled = enablePreviewQuery;
    if (!date || !isValidIsoDate(date)) {
      this.activeDraftDate = null;
      this.cancelDraftPreviewTimer();
      this.previewGen++;
      this.draftDatePreview = null;
      return;
    }
    this.activeDraftDate = date;
    if (this.isBookshelfActive && this.archiveIndex) {
      const draftYear = Number(date.slice(0, 4));
      const draftYm = date.slice(0, 7);
      const outOfSpan = this.isDraftDateOutOfRegisterSpan(date);
      if (!outOfSpan && Number.isInteger(draftYear) && this.activeArchiveYear !== draftYear) {
        if (this.archiveIndex.years.includes(draftYear) || !this.hasSliceFilter) {
          this.activeArchiveYear = draftYear;
        }
      }
      if (this.openArchiveMonth !== null && this.openArchiveMonth !== draftYm) {
        if (this.archiveIndex.months.some((m) => m.yearMonth === draftYm)) {
          void this.openArchiveMonthBook(draftYm);
        } else {
          this.closeArchiveMonth();
        }
      }
    }
    this.syncDraftPreviewForCurrentState(date);
  }

  setDraftDirty(dirty: boolean, ownerSeq?: number): void {
    if (
      ownerSeq !== undefined &&
      this.activeModal.kind === 'transaction' &&
      this.activeModal.seq !== ownerSeq
    ) {
      return;
    }
    this.isDraftDirty = dirty;
    if (!dirty) {
      this.discardConfirmOpen = false;
      this.pendingGuardedAction = null;
    }
  }

  confirmDiscardDraft(): void {
    const action = this.pendingGuardedAction;
    this.pendingGuardedAction = null;
    this.discardConfirmOpen = false;
    this.isDraftDirty = false;
    action?.();
  }

  cancelDiscardDraft(): void {
    this.pendingGuardedAction = null;
    this.discardConfirmOpen = false;
  }

  private async fetchDraftDatePreview(pending: DraftDatePreviewState, gen: number): Promise<void> {
    const { date, snapshotVersion } = pending;
    const current = () =>
      gen === this.previewGen && this.matchesDraftPreview(pending) && this.needsDraftPreview(date);
    if (!current()) return;
    try {
      const res = await this.readRegisterPage({
        filter: {
          ...EMPTY_REGISTER_FILTER,
          dateFrom: date,
          dateTo: date,
        },
        offset: 0,
        limit: 50,
        sortDirection: 'desc',
      });
      if (!current()) return;
      if (res.snapshotVersion !== snapshotVersion) {
        // A read can beat the watcher. Refresh the summary before showing
        // rows from a newer ledger, never stamp them with the requested version.
        if (res.snapshotVersion > snapshotVersion)
          this.requestRefreshForVersion(
            res.snapshotVersion,
            t('Snapshot updated, but view refresh failed'),
          );
        throw Error(t('Register snapshot kept changing during refresh; please retry'));
      }
      this.draftDatePreview = {
        ...pending,
        totalCount: res.totalCount,
        rows: res.rows,
        loading: false,
      };
    } catch (err) {
      if (!current()) return;
      this.draftDatePreview = { ...pending, loading: false, error: this.errMsg(err) };
    }
  }

  clearDraftSync(expectedSeq?: number): void {
    if (
      expectedSeq !== undefined &&
      this.draftSyncSeq !== null &&
      this.draftSyncSeq !== expectedSeq
    ) {
      return;
    }
    this.draftSyncSeq = null;
    this.draftPreviewEnabled = false;
    this.activeDraftDate = null;
    this.editingTxId = null;
    this.isDraftDirty = false;
    this.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.cancelDraftPreviewTimer();
    this.previewGen++;
    this.draftDatePreview = null;
    if (
      this.archiveIndex &&
      this.activeArchiveYear !== null &&
      !this.archiveIndex.years.includes(this.activeArchiveYear)
    ) {
      this.activeArchiveYear = this.archiveIndex.years[0] ?? null;
    }
  }

  markJustPasted(
    date: IsoDate,
    memo: string,
    id: EntityId | null = null,
    opts?: {
      mutationKind?: 'create' | 'update';
      summaryLine?: string | null;
      startRect?: SlipFlightRect | null;
      targetRect?: SlipFlightRect | null;
    },
  ): void {
    const feedback: PastedSlipFeedback = {
      id,
      date,
      memo,
      mutationKind: opts?.mutationKind ?? 'create',
      summaryLine: opts?.summaryLine ?? null,
      startRect: opts?.startRect ?? null,
      targetRect: opts?.targetRect ?? null,
      seq: this.nextPasteSeq++,
    };
    this.lastPastedTx = feedback;
    this.tornSlipGhost = feedback;

    if (this.tornGhostTimer !== null) clearTimeout(this.tornGhostTimer);
    this.tornGhostTimer = setTimeout(() => {
      this.tornGhostTimer = null;
      if (this.tornSlipGhost?.seq === feedback.seq) {
        this.tornSlipGhost = null;
      }
    }, 380);

    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = setTimeout(() => {
      this.pastedHighlightTimer = null;
      if (this.lastPastedTx?.seq === feedback.seq) {
        this.lastPastedTx = null;
      }
    }, 760);
  }

  private triggerExitingPrinterRetract(): void {
    this.exitingPrinterSeq++;
    this.exitingPrinterVisible = true;
    if (this.exitingPrinterTimer !== null) clearTimeout(this.exitingPrinterTimer);
    this.exitingPrinterTimer = setTimeout(() => {
      this.exitingPrinterTimer = null;
      this.exitingPrinterVisible = false;
    }, 210);
  }

  private cancelExitingPrinterRetract(): void {
    if (this.exitingPrinterTimer !== null) {
      clearTimeout(this.exitingPrinterTimer);
      this.exitingPrinterTimer = null;
    }
    this.exitingPrinterVisible = false;
  }

  private maxInFlightRefreshVersion(): number {
    let max = 0;
    for (const v of this.inFlightRefreshTargets.values()) {
      if (v > max) max = v;
    }
    return max;
  }

  private applyMutationSummary(nextSummary: WorkspaceSummaryDto, startedHealthGen: number): void {
    const latestKnownVersion = Math.max(
      this.summary?.snapshotVersion ?? 0,
      this.registerLoadedVersion,
      this.appliedRefreshVersion,
    );
    if (nextSummary.snapshotVersion < latestKnownVersion) {
      return; // Never let a delayed mutation reply revert a newer snapshot summary or write lock
    }
    this.publishSummary(nextSummary, startedHealthGen);
  }

  private publishSummary(summary: WorkspaceSummaryDto, startedHealthGen: number): void {
    // Health events can advance independently while this summary is in flight.
    const health =
      this.pendingHealthEvent && this.pendingHealthEvent.gen > startedHealthGen
        ? this.pendingHealthEvent.health
        : startedHealthGen !== this.healthGen && this.summary
          ? this.summary.health
          : summary.health;
    batch(() => {
      this.summary = health === summary.health ? summary : { ...summary, health };
      // Off-register receipts don't observe registerRows. Invalidate both
      // completed and debounced reads as soon as their snapshot is superseded.
      const preview = this.draftDatePreview;
      if (preview && preview.snapshotVersion !== this.snapshotVersion)
        this.syncDraftPreviewForCurrentState(preview.date);
    });
  }

  private requestRefreshForVersion(version: number | undefined, prefix: string): void {
    if (typeof version === 'number' && version > 0) {
      const covered = Math.max(this.appliedRefreshVersion, this.maxInFlightRefreshVersion());
      if (version <= covered) {
        return;
      }
    }
    void this.refreshAllSafe(prefix, version);
  }

  private async refreshAllSafe(
    prefix = t('Failed to refresh view'),
    targetVersion?: number,
  ): Promise<void> {
    const errGen = ++this.refreshErrGen;
    try {
      await this.refreshAll(errGen, targetVersion);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, `${prefix}: ${this.errMsg(err)}`);
    }
  }

  async refreshAll(passedErrGen?: number, targetVersion?: number): Promise<void> {
    const epoch = this.workspaceEpoch;
    const errGen = passedErrGen ?? ++this.refreshErrGen;
    const sumGen = ++this.summaryGen;
    const hGen = this.healthGen;
    const ovGen = ++this.overviewGen;
    const trGen = ++this.treeGen;
    const catGen = ++this.catalogGen;

    if (typeof targetVersion === 'number' && targetVersion > 0) {
      this.inFlightRefreshTargets.set(sumGen, targetVersion);
    }

    // For untargeted refreshes (e.g. manual Retry), unversioned reads (overview/tree/catalog)
    // are only guaranteed to observe >= preRefreshVersion, never a newer version seen mid-flight.
    const preRefreshVersion = Math.max(
      this.appliedRefreshVersion,
      this.summary?.snapshotVersion ?? 0,
      this.registerLoadedVersion,
      this.archiveIndexLoadedVersion,
    );

    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;
    const wantArchive = this.needsArchiveIndex;
    const prevOwnerMode = this.ownerMode;
    this.markAllAnalyticsStale();
    this.budgetStale = true;
    const overviewParams =
      this.dashboardRangeMonths === 6
        ? { asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }
        : {
            asOfDate: targetAsOf,
            month: targetMonth,
            filter: globalFilter,
            rangeMonths: this.dashboardRangeMonths,
          };

    try {
      const [summaryRes, overviewRes, treeRes, catalogRes, optionsRes, archiveRes] =
        await Promise.allSettled([
          this.api.getWorkspaceSummary(),
          this.api.getOverview(overviewParams),
          this.api.getAccountTree({ asOfDate: targetAsOf, filter: globalFilter }),
          this.api.getAutocompleteCatalog(),
          this.refreshFilterOptions(),
          wantArchive ? this.refreshArchiveState(true) : Promise.resolve(false),
          this.activePage === 'analytics' ? this.refreshActiveAnalytics() : Promise.resolve(),
          this.activePage === 'budgets' ? this.refreshBudgetOverview() : Promise.resolve(),
        ]);

      if (epoch !== this.workspaceEpoch) return;
      const errors: unknown[] = [];

      if (optionsRes.status === 'rejected') errors.push(optionsRes.reason);
      if (archiveRes.status === 'rejected') errors.push(archiveRes.reason);
      if (!wantArchive) {
        this.archiveIndexStale = true;
      }

      let fetchedSummaryVersion: number | null = null;
      if (summaryRes.status === 'fulfilled') {
        const summary = summaryRes.value;
        fetchedSummaryVersion = summary.snapshotVersion;
        if (
          sumGen === this.summaryGen &&
          (!this.summary || summary.snapshotVersion >= this.summary.snapshotVersion)
        ) {
          this.publishSummary(summary, hGen);
        }
      } else {
        errors.push(summaryRes.reason);
      }

      if (this.ownerMode !== prevOwnerMode && this.activePage === 'analytics') {
        this.analyticsLoadedKey.delete('networth');
        if (this.analyticsTab === 'networth' && sumGen === this.summaryGen) {
          await this.refreshActiveAnalytics();
        }
      }

      if (overviewRes.status === 'fulfilled') {
        if (ovGen === this.overviewGen) {
          this.overview = overviewRes.value;
          this.overviewStale = false;
        }
      } else {
        errors.push(overviewRes.reason);
      }

      if (treeRes.status === 'fulfilled') {
        if (trGen === this.treeGen) {
          this.accountTree = treeRes.value;
        }
      } else {
        errors.push(treeRes.reason);
      }

      if (catalogRes.status === 'fulfilled') {
        if (catGen === this.catalogGen) {
          this.catalog = catalogRes.value;
        }
      } else {
        errors.push(catalogRes.reason);
      }

      const wantFlat = this.needsFlatRegister;
      let flatApplied = false;
      if (sumGen === this.summaryGen) {
        if (wantFlat) {
          try {
            flatApplied = await this.reloadRegisterPreservingWindow();
          } catch (err) {
            errors.push(err);
          }
        } else {
          this.markFlatRegisterStaleAndRelease();
        }
      }

      if (errors.length > 0) {
        throw errors[0];
      }

      const archiveApplied = archiveRes.status === 'fulfilled' && archiveRes.value;

      if (
        ovGen === this.overviewGen &&
        trGen === this.treeGen &&
        catGen === this.catalogGen &&
        sumGen === this.summaryGen
      ) {
        const displayedVersions: number[] = [];
        let activeRegisterConsistent = true;
        if (fetchedSummaryVersion !== null) {
          displayedVersions.push(fetchedSummaryVersion);
        } else {
          activeRegisterConsistent = false;
        }
        if (wantArchive) {
          if (archiveApplied && this.archiveIndexLoadedVersion > 0) {
            displayedVersions.push(this.archiveIndexLoadedVersion);
            if (this.needsOpenArchiveMonth && this.archiveMonthLoadedVersion > 0) {
              displayedVersions.push(this.archiveMonthLoadedVersion);
            }
          } else {
            activeRegisterConsistent = false;
          }
        }
        if (wantFlat) {
          if (flatApplied) {
            displayedVersions.push(this.registerLoadedVersion);
          } else {
            activeRegisterConsistent = false;
          }
        }
        if (this.activePage === 'budgets') {
          if (this.budgetLoadedVersion > 0) {
            displayedVersions.push(this.budgetLoadedVersion);
          } else {
            activeRegisterConsistent = false;
          }
        }

        if (activeRegisterConsistent && displayedVersions.length > 0) {
          // Never advance appliedRefreshVersion past what ALL reads are guaranteed to reflect:
          // targeted refreshes prove unversioned reads saw >= targetVersion; untargeted refreshes
          // (e.g. Retry) only prove they saw >= preRefreshVersion.
          const upperBound =
            typeof targetVersion === 'number' && targetVersion > 0
              ? targetVersion
              : preRefreshVersion;
          const consistentVersion = Math.min(upperBound, ...displayedVersions);
          if (consistentVersion > this.appliedRefreshVersion) {
            this.appliedRefreshVersion = consistentVersion;
          }
        }
        this.clearRefreshErrorGuarded(errGen);
      }
    } finally {
      this.inFlightRefreshTargets.delete(sumGen);
    }
  }

  private markFlatRegisterStaleAndRelease(): void {
    this.flatRegisterStale = true;
    this.registerAccountStats = undefined;
    this.registerGen++;
    this.inflightPages.clear();
    this.visibleRange = null;
    if (this.registerRows.size > 0) {
      this.registerRows = new Map();
    }
  }

  private async refreshFilteredViews(errorPrefix: string, preserveWindow = false): Promise<void> {
    if (!preserveWindow) {
      this.selectedRowIndex = 0;
      this.archiveMonthSelectedIndex = 0;
      this.manualBooksOverride = false;
    }
    const loadFlat = () =>
      preserveWindow ? this.reloadRegisterPreservingWindow() : this.reloadRegisterFromStart();
    const errGen = ++this.refreshErrGen;
    const ovGen = ++this.overviewGen;
    const trGen = ++this.treeGen;
    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;
    const wantArchive = this.needsArchiveIndex;
    // A back navigation can change the shared query without showing the dashboard.
    const loadOverview = !preserveWindow || this.activePage === 'dashboard';
    if (!loadOverview) this.overviewStale = true;
    const initiallyWantFlat = this.needsFlatRegister && !wantArchive;
    this.cancelAnalytics();
    const overviewParams =
      this.dashboardRangeMonths === 6
        ? { asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }
        : {
            asOfDate: targetAsOf,
            month: targetMonth,
            filter: globalFilter,
            rangeMonths: this.dashboardRangeMonths,
          };

    try {
      const [overview, tree, , archiveApplied, flatInitialApplied] = await Promise.all([
        loadOverview ? this.api.getOverview(overviewParams) : null,
        this.api.getAccountTree({ asOfDate: targetAsOf, filter: globalFilter }),
        this.refreshFilterOptions(),
        wantArchive ? this.refreshArchiveState(preserveWindow) : Promise.resolve(false),
        initiallyWantFlat ? loadFlat() : Promise.resolve(false),
        this.activePage === 'analytics' ? this.refreshActiveAnalytics() : Promise.resolve(),
      ]);

      // A late archive response must not reset the restored register.
      if (trGen !== this.treeGen) return;
      if (!wantArchive) this.archiveIndexStale = true;
      let flatApplied = flatInitialApplied;
      if (this.needsFlatRegister && !initiallyWantFlat) {
        flatApplied = await loadFlat();
      } else if (!this.needsFlatRegister) {
        this.markFlatRegisterStaleAndRelease();
      }

      if (overview && ovGen === this.overviewGen) {
        this.overview = overview;
        this.overviewStale = false;
      }
      if (trGen === this.treeGen) {
        this.accountTree = tree;
      }
      const viewApplied =
        (!this.needsFlatRegister || flatApplied) && (!wantArchive || archiveApplied);
      if (viewApplied && ovGen === this.overviewGen && trGen === this.treeGen) {
        this.clearRefreshErrorGuarded(errGen);
      }
    } catch (err) {
      if (ovGen === this.overviewGen || trGen === this.treeGen) {
        this.setRefreshErrorGuarded(errGen, `${errorPrefix}: ${this.errMsg(err)}`);
      }
    }
  }

  async syncRegisterForActiveView(): Promise<void> {
    const errGen = ++this.refreshErrGen;
    try {
      if (this.needsArchiveIndex && (this.archiveIndexStale || !this.archiveIndex)) {
        await this.refreshArchiveState(true);
      }
      if (this.needsFlatRegister) {
        if (
          this.flatRegisterStale ||
          (this.registerTotalCount > 0 && this.registerRows.size === 0)
        ) {
          if (this.restoring) await this.reloadRegisterPreservingWindow();
          else await this.reloadRegisterFromStart(false);
        }
      } else {
        this.markFlatRegisterStaleAndRelease();
      }
      if (!this.isBookshelfActive && this.openArchiveMonth !== null) {
        this.closeArchiveMonth();
      }
      this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, t('Failed to load register view: {0}', this.errMsg(err)));
    }
  }

  async setAsOfDate(date: IsoDate): Promise<void> {
    if (date !== this.asOfDate) this.rememberView();
    const wasDefaultDateTo = this.filter.dateTo === this.defaultDateTo;
    this.asOfDate = date;
    this.overviewMonth = currentMonthIso(date);
    this.filter = this.boundedFilter(
      wasDefaultDateTo ? { ...this.filter, dateTo: this.defaultDateTo } : this.filter,
    );
    this.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(
      t('Failed to load workspace as of {0}', this.effectiveAsOfDate),
    );
  }

  private clampAnalyticsActivityYear(): void {
    const maxYear = Number(this.effectiveAsOfDate.slice(0, 4));
    if (
      this.analyticsActivityYear !== null &&
      Number.isInteger(maxYear) &&
      this.analyticsActivityYear > maxYear
    ) {
      this.analyticsActivityYear = maxYear;
    }
  }

  private boundedFilter(filter: RegisterFilter): RegisterFilter {
    const cutoff = this.registerCutoff;
    if (!cutoff) return filter;
    return {
      ...filter,
      dateFrom: filter.dateFrom && filter.dateFrom > cutoff ? cutoff : filter.dateFrom,
      dateTo: filter.dateTo && filter.dateTo > cutoff ? cutoff : filter.dateTo,
    };
  }

  async setFilter(patch: Partial<RegisterFilter>): Promise<void> {
    const next = this.boundedFilter({ ...this.filter, ...patch });
    if (
      (Object.keys(patch) as (keyof RegisterFilter)[]).some((key) => next[key] !== this.filter[key])
    ) {
      this.rememberView();
    }
    await this.applyFilter(next);
  }

  private async applyFilter(next: RegisterFilter): Promise<void> {
    this.filter = next;
    this.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(t('Failed to apply global filter'));
  }

  private cancelAnalytics(): void {
    this.analyticsGen++;
    this.analyticsLoading = false;
    this.analyticsPendingKey = null;
  }

  private markAllAnalyticsStale(): void {
    this.cancelAnalytics();
    this.analyticsLoadedKey.clear();
  }

  // Use exactly the parameters sent to the bridge. Each tab keeps one result.
  private readonly analyticsQuery = memo(() => {
    const asOfDate = this.effectiveAsOfDate;
    const filter = this.globalQueryFilter;
    const tab = this.analyticsTab;
    switch (tab) {
      case 'cashflow':
        return {
          tab,
          params: {
            asOfDate,
            filter,
            rangeMonths: this.analyticsCashflowMonths,
            sankeyDepth: this.analyticsSankeyDepth,
          },
        } as const;
      case 'breakdown':
        return {
          tab,
          params: { asOfDate, filter, rootType: this.analyticsBreakdownRoot },
        } as const;
      case 'networth':
        return {
          tab,
          params: {
            asOfDate,
            filter,
            rangeMonths: this.analyticsNetWorthMonths,
            groupBy:
              !this.ownerMode && this.analyticsNetWorthGroupBy === 'owner'
                ? 'category'
                : this.analyticsNetWorthGroupBy,
          },
        } as const;
      case 'activity': {
        const defaultYear = Number(asOfDate.slice(0, 4));
        return {
          tab,
          params: {
            asOfDate,
            filter,
            year:
              this.analyticsActivityYear ?? (Number.isInteger(defaultYear) ? defaultYear : null),
            dimension: this.analyticsActivityDimension,
            selectedProject: this.analyticsSelectedProject,
            upcomingMonths: this.analyticsUpcomingMonths,
          },
        } as const;
      }
    }
  });

  private readonly analyticsKey = memo(() =>
    JSON.stringify([this.snapshotVersion, this.analyticsQuery()]),
  );

  async refreshActiveAnalytics(): Promise<void> {
    if (this.activePage !== 'analytics') return;
    if (this.analyticsTab === 'activity') this.clampAnalyticsActivityYear();
    const query = this.analyticsQuery();
    const { tab } = query;
    const key = this.analyticsKey();
    if (this.analyticsPendingKey === key) return;
    const gen = ++this.analyticsGen;
    const cached = this.analyticsLoadedKey.get(tab) === key;
    this.analyticsPendingKey = cached ? null : key;
    batch(() => {
      this.analyticsLoading = false;
      this.analyticsError = null;
    });
    if (cached) return;
    // The native bridge resolves synchronous reads in a microtask. Only show
    // a loading state if the response actually spans a frame.
    const frame = requestAnimationFrame(() => {
      if (gen === this.analyticsGen) this.analyticsLoading = true;
    });
    try {
      let publish: () => void;
      switch (query.tab) {
        case 'cashflow': {
          const data = await this.api.getCashflowAnalytics(query.params);
          publish = () => {
            this.cashflowAnalytics = data;
          };
          break;
        }
        case 'breakdown': {
          const data = await this.api.getHierarchyBreakdown(query.params);
          publish = () => {
            this.hierarchyBreakdown = data;
          };
          break;
        }
        case 'networth': {
          const data = await this.api.getNetWorthAnalytics(query.params);
          publish = () => {
            this.netWorthAnalytics = data;
          };
          break;
        }
        case 'activity': {
          const data = await this.api.getActivityAnalytics(query.params);
          publish = () => {
            this.activityAnalytics = data;
          };
          break;
        }
      }
      if (gen !== this.analyticsGen) return;
      batch(() => {
        this.analyticsLoadedKey.set(tab, key);
        this.analyticsPendingKey = null;
        publish();
        this.analyticsLoading = false;
      });
    } catch (err) {
      if (gen === this.analyticsGen)
        batch(() => {
          this.analyticsPendingKey = null;
          this.analyticsError = this.errMsg(err);
          this.analyticsLoading = false;
        });
    } finally {
      cancelAnimationFrame(frame);
    }
  }

  async setDashboardRangeMonths(months: 6 | 12 | 60): Promise<void> {
    if (this.dashboardRangeMonths === months) return;
    this.dashboardRangeMonths = months;
    await this.refreshDashboardOverview();
  }

  private async refreshDashboardOverview(): Promise<void> {
    const months = this.dashboardRangeMonths;
    const errGen = ++this.refreshErrGen;
    const ovGen = ++this.overviewGen;
    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;
    const overviewParams =
      months === 6
        ? { asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }
        : {
            asOfDate: targetAsOf,
            month: targetMonth,
            filter: globalFilter,
            rangeMonths: months,
          };
    try {
      const overview = await this.api.getOverview(overviewParams);
      if (ovGen === this.overviewGen) {
        this.overview = overview;
        this.overviewStale = false;
        this.clearRefreshErrorGuarded(errGen);
      }
    } catch (err) {
      if (ovGen === this.overviewGen) {
        this.setRefreshErrorGuarded(
          errGen,
          t('Failed to load overview window: {0}', this.errMsg(err)),
        );
      }
    }
  }

  async setAnalyticsTab(tab: AnalyticsTab): Promise<void> {
    if (this.activePage === 'analytics' && tab !== this.analyticsTab) this.rememberView();
    await batch(() => {
      this.analyticsTab = tab;
      return this.refreshActiveAnalytics();
    });
  }

  async openAnalytics(tab?: AnalyticsTab): Promise<void> {
    if (this.activePage !== 'analytics' || (tab && tab !== this.analyticsTab)) this.rememberView();
    if (tab) this.analyticsTab = tab;
    await this.showPage('analytics');
  }

  async setAnalyticsCashflowMonths(months: 6 | 12 | 36 | 60): Promise<void> {
    if (this.analyticsCashflowMonths === months) return;
    this.analyticsCashflowMonths = months;
    if (this.activePage === 'analytics' && this.analyticsTab === 'cashflow') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsSankeyDepth(depth: 1 | 2 | 3): Promise<void> {
    if (this.analyticsSankeyDepth === depth) return;
    this.analyticsSankeyDepth = depth;
    if (this.activePage === 'analytics' && this.analyticsTab === 'cashflow') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsBreakdownRoot(
    root: 'expenses' | 'assets' | 'liabilities' | 'income',
  ): Promise<void> {
    if (this.analyticsBreakdownRoot === root) return;
    this.analyticsBreakdownRoot = root;
    if (this.activePage === 'analytics' && this.analyticsTab === 'breakdown') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsNetWorthMonths(months: 6 | 12 | 36 | 60): Promise<void> {
    if (this.analyticsNetWorthMonths === months) return;
    this.analyticsNetWorthMonths = months;
    if (this.activePage === 'analytics' && this.analyticsTab === 'networth') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsNetWorthGroupBy(groupBy: NetWorthGroupBy): Promise<void> {
    if (this.analyticsNetWorthGroupBy === groupBy) return;
    this.analyticsNetWorthGroupBy = groupBy;
    if (this.activePage === 'analytics' && this.analyticsTab === 'networth') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsActivityYear(year: number): Promise<void> {
    if (this.analyticsActivityYear === year) return;
    this.analyticsActivityYear = year;
    if (this.activePage === 'analytics' && this.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsActivityDimension(dim: ActivityDimension): Promise<void> {
    if (this.analyticsActivityDimension === dim) return;
    this.analyticsActivityDimension = dim;
    if (this.activePage === 'analytics' && this.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsSelectedProject(project: string | null): Promise<void> {
    if (this.analyticsSelectedProject === project) return;
    this.analyticsSelectedProject = project;
    if (this.activePage === 'analytics' && this.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsUpcomingMonths(months: 6 | 12): Promise<void> {
    if (this.analyticsUpcomingMonths === months) return;
    this.analyticsUpcomingMonths = months;
    if (this.activePage === 'analytics' && this.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  private releaseCutoffForFutureDate(targetDate: IsoDate): void {
    if (this.registerCutoff && targetDate > this.registerCutoff) {
      this.asOfDate = todayIso();
      this.overviewMonth = currentMonthIso(this.asOfDate);
    }
  }

  // Navigation shares immutable filter and register values, never rows or component instances.
  private previous: ReturnType<LedgerStore['navigationState']> | null = null;
  private readonly returning = cell<ReturnType<LedgerStore['navigationState']> | null>(null);
  get restoring() {
    return this.returning.get() !== null;
  }

  restoredScrollTop(key: string) {
    const target = this.returning.get();
    return target?.scroll.get(target.page + '/' + key)?.[1] ?? 0;
  }

  private navigationState() {
    return {
      page: this.activePage,
      filter: this.filter,
      asOfDate: this.asOfDate,
      version: this.summary?.snapshotVersion,
      tab: this.analyticsTab,
      activityYear: this.analyticsActivityYear,
      envelope: this.activePage === 'budgets' ? this.openBudgetEnvelope : null,
      scroll: readScroll(this.activePage),
      register: this.isRegisterActive
        ? {
            sortDirection: this.sortDirection,
            registerPage: this.registerPage,
            selectedRowIndex: this.selectedRowIndex,
            visibleRange: this.visibleRange,
            expandedTxIds: this.expandedTxIds,
            dayRowLimits: this.dayRowLimits,
            manualBooksOverride: this.manualBooksOverride,
            activeArchiveYear: this.activeArchiveYear,
            openArchiveMonth: this.openArchiveMonth,
            archiveMonthSelectedIndex: this.archiveMonthSelectedIndex,
            archiveMonthVisibleRange: this.archiveMonthVisibleRange,
          }
        : null,
    };
  }

  private rememberView() {
    this.returning.set(null);
    this.previous = this.navigationState();
  }

  get canGoBack() {
    return this.previous !== null;
  }

  async goBack(): Promise<void> {
    const target = this.previous;
    if (!target) return;
    this.previous = null;
    const sameQuery =
      this.filter === target.filter &&
      this.asOfDate === target.asOfDate &&
      this.summary?.snapshotVersion === target.version;
    try {
      await batch(() => {
        this.returning.set(target);
        const registerChanged =
          target.register &&
          (target.register.sortDirection !== this.sortDirection ||
            target.register.registerPage !== this.registerPage);
        if (!sameQuery || registerChanged) {
          // Cancel outstanding reads before exposing a different filter, sort or page.
          this.markFlatRegisterStaleAndRelease();
          this.archiveIndexGen++;
          this.archiveIndexStale = true;
          this.closeArchiveMonth();
        }
        this.pendingScrollReset = false;
        this.filterResetSeq++;
        this.asOfDate = target.asOfDate;
        this.overviewMonth = currentMonthIso(target.asOfDate);
        this.filter = target.filter;
        if (target.page === 'analytics') {
          this.analyticsTab = target.tab;
          this.analyticsActivityYear = target.activityYear;
        }
        if (target.page === 'budgets') this.openBudgetEnvelope = target.envelope;
        if (target.register) {
          const monthChanged = this.openArchiveMonth !== target.register.openArchiveMonth;
          Object.assign(this, target.register);
          if (this.registerViewPref === 'days') {
            this.manualBooksOverride = false;
            if (this.openArchiveMonth) this.closeArchiveMonth();
          } else if (monthChanged && this.openArchiveMonth) {
            this.archiveIndexStale = true;
          }
        }

        if (sameQuery) return this.showPage(target.page);
        this.activePage = target.page;
        return Promise.all([
          this.refreshFilteredViews(t('Failed to refresh view'), true),
          target.page === 'budgets' && this.ensureBudgetOverview(),
        ]);
      });
      if (this.returning.get() === target) restoreScroll(target.scroll);
    } finally {
      if (this.returning.get() === target) this.returning.set(null);
    }
  }

  async drillToFutureMonth(ym: string): Promise<void> {
    const { from, to } = monthDateRange(ym);
    await this.drillToTransactions({ ...EMPTY_REGISTER_FILTER, dateFrom: from, dateTo: to }, to);
  }

  async drillToFutureDate(date: IsoDate): Promise<void> {
    await this.drillToTransactions({ dateFrom: date, dateTo: date }, date);
  }

  async drillToSingleDate(date: IsoDate): Promise<void> {
    await this.drillToTransactions({ dateFrom: date, dateTo: date });
  }

  async navigate(page: AppPage): Promise<void> {
    if (this.activePage !== page) this.rememberView();
    await this.showPage(page);
  }

  private showPage(page: AppPage): Promise<void> {
    return batch(() => {
      const changed = this.activePage !== page;
      if (changed && this.activePage === 'analytics') {
        this.cancelAnalytics();
      }
      this.activePage = page;
      if (page === 'analytics') return this.refreshActiveAnalytics();
      if (page === 'budgets') return this.ensureBudgetOverview();
      if (page === 'dashboard' && this.overviewStale) return this.refreshDashboardOverview();
      // Keep a mounted register's rows and open month on pure tab switches.
      // Query changes and snapshot refreshes still invalidate both representations.
      if (this.isRegisterActive && (changed || (this.needsArchiveIndex && this.archiveIndexStale)))
        return this.syncRegisterForActiveView();
      return Promise.resolve();
    });
  }

  async drillToTransactions(
    patch: Partial<RegisterFilter>,
    releaseThrough?: IsoDate,
  ): Promise<void> {
    this.rememberView();
    if (releaseThrough) {
      this.releaseCutoffForFutureDate(releaseThrough);
      this.filterResetSeq++;
    }
    this.activePage = 'transactions';
    await this.applyFilter(this.boundedFilter({ ...this.filter, ...patch }));
  }

  async openAccountView(accountName: string): Promise<void> {
    const prevPage = this.activePage;
    if (prevPage === 'accounts' && this.filter.accountPrefix === accountName) return;
    this.rememberView();
    if (prevPage === 'analytics') {
      this.cancelAnalytics();
    }
    this.activePage = 'accounts';
    if (this.filter.accountPrefix !== accountName) {
      await this.applyFilter({ ...this.filter, accountPrefix: accountName });
    } else if (prevPage !== 'accounts') {
      await this.syncRegisterForActiveView();
    }
  }

  async resetFilter(): Promise<void> {
    this.filterResetSeq++;
    await this.setFilter({ ...EMPTY_REGISTER_FILTER, dateTo: this.defaultDateTo });
  }

  async resetFilterBar(): Promise<void> {
    this.filterResetSeq++;
    if (!this.hasFilterBarFilter && this.filter.tagScope === 'effective') return;
    await this.setFilter({
      ...EMPTY_REGISTER_FILTER,
      dateTo: this.defaultDateTo,
    });
  }

  async resetAccountTreeFilter(): Promise<void> {
    this.accountTreeSearch = '';
    if (!this.filter.accountPrefix) {
      return;
    }
    await this.setFilter({ accountPrefix: null });
  }

  async toggleSortDirection(): Promise<void> {
    this.sortDirection = this.sortDirection === 'desc' ? 'asc' : 'desc';
    this.selectedRowIndex = 0;
    this.archiveMonthSelectedIndex = 0;
    this.archiveMonthVisibleRange = null;
    this.pendingScrollReset = true;
    const errGen = ++this.refreshErrGen;
    try {
      let applied = true;
      if (this.needsArchiveIndex) {
        applied = await this.refreshArchiveState(false);
      } else {
        this.archiveIndexStale = true;
      }
      if (this.needsFlatRegister) {
        applied = (await this.reloadRegisterFromStart()) && applied;
      } else {
        this.markFlatRegisterStaleAndRelease();
      }
      if (applied) this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, t('Failed to sort register: {0}', this.errMsg(err)));
    }
  }

  setRegisterViewPref(mode: RegisterViewMode): Promise<void> {
    const wasAutoFlattened = this.isArchiveAutoFlattened;
    this.registerViewPref = mode;
    this.manualBooksOverride = mode === 'books' && wasAutoFlattened;
    writePreference(REGISTER_VIEW_STORAGE_KEY, mode);
    if (mode === 'days') {
      this.closeArchiveMonth();
    }
    return this.syncRegisterForActiveView();
  }

  overrideAutoFlattenToBooks(): Promise<void> {
    this.registerViewPref = 'books';
    this.manualBooksOverride = true;
    writePreference(REGISTER_VIEW_STORAGE_KEY, 'books');
    return this.syncRegisterForActiveView();
  }

  setArchiveYear(year: number): void {
    if (this.activeArchiveYear === year) return;
    this.activeArchiveYear = year;
    this.closeArchiveMonth();
  }

  closeArchiveMonth(): void {
    this.archiveMonthGen++;
    this.archiveMonthInflight.clear();
    this.archiveMonthVisibleRange = null;
    this.openArchiveMonth = null;
    this.archiveMonthRows = new Map();
    this.archiveMonthTotalCount = 0;
    this.archiveMonthLoadedVersion = 0;
    this.archiveMonthLoading = false;
    this.archiveMonthError = null;
    this.archiveMonthSelectedIndex = 0;
  }

  openArchiveMonthBook(yearMonth: string): Promise<void> {
    return this.loadArchiveMonth(yearMonth, true);
  }

  async toggleArchiveMonth(yearMonth: string): Promise<void> {
    if (this.openArchiveMonth === yearMonth) {
      this.closeArchiveMonth();
      return;
    }
    await this.openArchiveMonthBook(yearMonth);
  }

  private willIndexAutoFlatten(idx: RegisterArchiveIndexDto): boolean {
    if (this.registerViewPref !== 'books' || this.manualBooksOverride) return false;
    if (!this.hasActiveFilter) return false;
    if (idx.totalCount === 0) return false;
    return idx.totalCount <= ARCHIVE_AUTO_FLATTEN_MAX_ROWS || idx.months.length <= 1;
  }

  private computeOpenMonthRequiredPages(totalCount: number, preserveWindow: boolean): number[] {
    if (!preserveWindow || totalCount <= 0) {
      return [0];
    }
    const maxIdx = totalCount - 1;
    const clamp = (idx: number) => Math.max(0, Math.min(idx, maxIdx));
    const pages = new Set<number>();
    if (this.archiveMonthVisibleRange) {
      const s = clamp(this.archiveMonthVisibleRange.start);
      const e = clamp(this.archiveMonthVisibleRange.end);
      const startPage = Math.floor(s / PAGE_SIZE);
      const endPage = Math.max(startPage, Math.floor(e / PAGE_SIZE));
      for (let p = startPage; p <= endPage; p++) {
        pages.add(p);
      }
    } else {
      pages.add(0);
    }
    pages.add(Math.floor(clamp(this.archiveMonthSelectedIndex) / PAGE_SIZE));
    return [...pages].sort((a, b) => a - b);
  }

  /**
   * Refreshes the monthly archive index and, when a month book is actively open in Bookshelf mode,
   * preserves its visible + selected 200-row pages and converges BOTH index and month rows to one
   * consistent `snapshotVersion` before publishing.
   */
  async refreshArchiveState(preserveWindow = true): Promise<boolean> {
    const idxGen = ++this.archiveIndexGen;
    const monthGen = ++this.archiveMonthGen;
    this.archiveMonthInflight.clear();
    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;
    const MAX_CONVERGENCE_PASSES = 6;

    for (let pass = 0; pass < MAX_CONVERGENCE_PASSES; pass++) {
      const indexRes = await this.api.getRegisterArchiveIndex({
        filter: filterSnapshot,
        sortDirection: sortSnapshot,
      });
      if (idxGen !== this.archiveIndexGen) {
        return false;
      }

      const willFlatten = this.willIndexAutoFlatten(indexRes);
      const openYm =
        this.activePage === 'transactions' && !willFlatten ? this.openArchiveMonth : null;
      const openBucket = openYm
        ? (indexRes.months.find((m) => m.yearMonth === openYm) ?? null)
        : null;

      if (!openYm || !openBucket) {
        this.archiveIndex = indexRes;
        this.archiveIndexLoadedVersion = indexRes.snapshotVersion;
        this.archiveIndexStale = false;
        this.syncArchiveYearSelection(indexRes);
        if (this.openArchiveMonth !== null) {
          this.closeArchiveMonth();
        }
        return true;
      }

      const monthFilter = clampFilterToMonth(filterSnapshot, openYm);
      const bucketCount = openBucket.txCount + openBucket.balanceCount;
      const requiredPages = this.computeOpenMonthRequiredPages(bucketCount, preserveWindow);
      const results = await Promise.all(
        requiredPages.map((p) =>
          this.readRegisterPage({
            filter: monthFilter,
            offset: p * PAGE_SIZE,
            limit: PAGE_SIZE,
            sortDirection: sortSnapshot,
          }),
        ),
      );
      if (idxGen !== this.archiveIndexGen || monthGen !== this.archiveMonthGen) {
        return false;
      }

      const allMatchIndexVersion = results.every(
        (res) => res.snapshotVersion === indexRes.snapshotVersion,
      );
      if (!allMatchIndexVersion) {
        continue;
      }

      const nextRows = new Map<number, RegisterRowDto>();
      let monthTotal = bucketCount;
      for (const res of results) {
        monthTotal = res.totalCount;
        res.rows.forEach((row, idx) => nextRows.set(res.offset + idx, row));
      }

      this.archiveIndex = indexRes;
      this.archiveIndexLoadedVersion = indexRes.snapshotVersion;
      this.archiveIndexStale = false;
      this.syncArchiveYearSelection(indexRes);
      this.archiveMonthRows = nextRows;
      this.archiveMonthTotalCount = monthTotal;
      this.archiveMonthLoadedVersion = indexRes.snapshotVersion;
      this.archiveMonthLoading = false;
      this.archiveMonthError = null;
      if (monthTotal === 0) {
        this.archiveMonthSelectedIndex = 0;
        this.archiveMonthVisibleRange = null;
      } else {
        if (this.archiveMonthSelectedIndex >= monthTotal) {
          this.archiveMonthSelectedIndex = monthTotal - 1;
        }
        if (this.archiveMonthVisibleRange) {
          const maxIndex = monthTotal - 1;
          this.archiveMonthVisibleRange = {
            start: Math.min(this.archiveMonthVisibleRange.start, maxIndex),
            end: Math.min(this.archiveMonthVisibleRange.end, maxIndex),
          };
        }
      }
      return true;
    }

    throw new Error(t('Archive snapshot kept changing during refresh; please retry'));
  }

  private syncArchiveYearSelection(res: RegisterArchiveIndexDto): void {
    if (res.years.length === 0) {
      if (
        !this.activeDraftDate ||
        this.hasSliceFilter ||
        this.isDraftDateOutOfRegisterSpan(this.activeDraftDate)
      ) {
        this.activeArchiveYear = null;
      }
      return;
    }
    const keepTemporaryDraftYear =
      this.activeDraftDate !== null &&
      !this.hasSliceFilter &&
      !this.isDraftDateOutOfRegisterSpan(this.activeDraftDate) &&
      this.activeArchiveYear === Number(this.activeDraftDate.slice(0, 4));
    if (
      !keepTemporaryDraftYear &&
      (this.activeArchiveYear === null || !res.years.includes(this.activeArchiveYear))
    ) {
      this.activeArchiveYear = res.years[0] ?? null;
    }
  }

  async refreshArchiveIndex(): Promise<void> {
    await this.refreshArchiveState(true);
  }

  async reloadOpenArchiveMonth(): Promise<void> {
    const ym = this.openArchiveMonth;
    if (!ym) {
      this.archiveMonthRows = new Map();
      this.archiveMonthTotalCount = 0;
      this.archiveMonthLoading = false;
      this.archiveMonthError = null;
      return;
    }
    await this.loadArchiveMonth(ym, false);
  }

  private async loadArchiveMonth(ym: string, opening: boolean): Promise<void> {
    const gen = ++this.archiveMonthGen;
    const errGen = this.refreshErrGen;
    this.archiveMonthInflight.clear();
    // Publish the month and rows together on fast reads. Slow reads can show
    // the empty book next frame, never the previous month's transactions.
    const showMonth = () => {
      if (!opening) return;
      opening = false;
      const year = Number(ym.slice(0, 4));
      if (Number.isInteger(year)) this.activeArchiveYear = year;
      this.archiveMonthVisibleRange = null;
      this.openArchiveMonth = ym;
      this.archiveMonthRows = new Map();
      this.archiveMonthTotalCount = 0;
      this.archiveMonthLoadedVersion = 0;
      this.archiveMonthSelectedIndex = 0;
      this.archiveMonthOpenSeq++;
    };
    const loading = () =>
      batch(() => {
        if (gen !== this.archiveMonthGen) return;
        showMonth();
        this.archiveMonthLoading = true;
        this.archiveMonthError = null;
      });
    const frame = requestAnimationFrame(loading);
    const monthFilter = clampFilterToMonth(this.globalQueryFilter, ym);
    const sortSnapshot = this.sortDirection;

    try {
      const res = await this.readRegisterPage({
        filter: monthFilter,
        offset: 0,
        limit: PAGE_SIZE,
        sortDirection: sortSnapshot,
      });
      if (gen !== this.archiveMonthGen) return;
      if (
        this.archiveIndexLoadedVersion > 0 &&
        res.snapshotVersion !== this.archiveIndexLoadedVersion
      ) {
        // Snapshot moved since archive index loaded; converge index + month atomically.
        loading();
        await this.refreshArchiveState(false);
        return;
      }
      const next = new Map<number, RegisterRowDto>();
      res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
      batch(() => {
        showMonth();
        this.archiveMonthLoading = false;
        this.archiveMonthRows = next;
        this.archiveMonthTotalCount = res.totalCount;
        this.archiveMonthLoadedVersion = res.snapshotVersion;
        this.archiveMonthError = null;
        if (res.totalCount === 0) {
          this.archiveMonthSelectedIndex = 0;
        } else if (this.archiveMonthSelectedIndex >= res.totalCount) {
          this.archiveMonthSelectedIndex = Math.max(0, res.totalCount - 1);
        }
      });
    } catch (err) {
      if (gen === this.archiveMonthGen)
        batch(() => {
          showMonth();
          this.archiveMonthLoading = false;
          const msg = this.errMsg(err);
          this.archiveMonthError = msg;
          this.setRefreshErrorGuarded(errGen, t('Failed to load {0} ledger: {1}', ym, msg));
        });
    } finally {
      cancelAnimationFrame(frame);
    }
  }

  private async loadArchiveMonthChunksQuietly(
    startIndex: number,
    endIndex: number,
  ): Promise<boolean> {
    const ym = this.openArchiveMonth;
    if (!ym || this.archiveMonthTotalCount === 0 || endIndex < startIndex) return true;
    const gen = this.archiveMonthGen;
    const monthFilter = clampFilterToMonth(this.globalQueryFilter, ym);
    const sortSnapshot = this.sortDirection;

    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.archiveMonthTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (this.archiveMonthRows.has(offset)) continue;
      const inflightKey = `${gen}:${page}`;
      let reqPromise = this.archiveMonthInflight.get(inflightKey);
      if (!reqPromise) {
        reqPromise = this.readRegisterPage({
          filter: monthFilter,
          offset,
          limit: PAGE_SIZE,
          sortDirection: sortSnapshot,
        });
        this.archiveMonthInflight.set(inflightKey, reqPromise);
        void reqPromise
          .finally(() => {
            if (this.archiveMonthInflight.get(inflightKey) === reqPromise) {
              this.archiveMonthInflight.delete(inflightKey);
            }
          })
          .catch(() => {});
      }
      try {
        const res = await reqPromise;
        if (
          gen === this.archiveMonthGen &&
          this.openArchiveMonth === ym &&
          res.snapshotVersion === this.archiveMonthLoadedVersion
        ) {
          const next = new Map(this.archiveMonthRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.archiveMonthRows = next;
          this.archiveMonthTotalCount = res.totalCount;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  async ensureArchiveMonthRangeLoaded(startIndex: number, endIndex: number): Promise<void> {
    if (!this.needsOpenArchiveMonth || this.restoring) return;
    const ym = this.openArchiveMonth;
    if (!ym || this.archiveMonthTotalCount === 0) return;
    const safeStart = Math.max(0, startIndex);
    const safeEnd = Math.max(safeStart, endIndex);
    this.archiveMonthVisibleRange = { start: safeStart, end: safeEnd };
    const gen = this.archiveMonthGen;
    const errGen = this.refreshErrGen;
    const monthFilter = clampFilterToMonth(this.globalQueryFilter, ym);
    const sortSnapshot = this.sortDirection;

    const startPage = Math.max(0, Math.floor(safeStart / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.archiveMonthTotalCount - 1) / PAGE_SIZE),
      Math.floor(safeEnd / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (this.archiveMonthRows.has(offset)) continue;
      const inflightKey = `${gen}:${page}`;
      let reqPromise = this.archiveMonthInflight.get(inflightKey);
      if (!reqPromise) {
        reqPromise = this.readRegisterPage({
          filter: monthFilter,
          offset,
          limit: PAGE_SIZE,
          sortDirection: sortSnapshot,
        });
        this.archiveMonthInflight.set(inflightKey, reqPromise);
        void reqPromise
          .finally(() => {
            if (this.archiveMonthInflight.get(inflightKey) === reqPromise) {
              this.archiveMonthInflight.delete(inflightKey);
            }
          })
          .catch(() => {});
      }
      try {
        const res = await reqPromise;
        if (
          gen === this.archiveMonthGen &&
          this.openArchiveMonth === ym &&
          res.snapshotVersion === this.archiveMonthLoadedVersion
        ) {
          const next = new Map(this.archiveMonthRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.archiveMonthRows = next;
          this.archiveMonthTotalCount = res.totalCount;
        }
      } catch (err) {
        if (gen === this.archiveMonthGen) {
          this.setRefreshErrorGuarded(
            errGen,
            t('Failed to load month page: {0}', this.errMsg(err)),
          );
        }
      }
    }
  }

  async setRegisterPage(page: number): Promise<void> {
    const maxPage = Math.max(0, this.registerTotalPages - 1);
    const targetPage = Math.max(0, Math.min(Math.floor(page), maxPage));
    const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
    if (targetPage === this.registerPage && this.registerRows.has(pageStart)) {
      return;
    }
    this.registerPage = targetPage;
    this.selectedRowIndex = pageStart;
    this.pendingScrollReset = true;
    const errGen = ++this.refreshErrGen;
    try {
      const applied = await this.reloadRegisterFromStart(false);
      if (applied) this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, t('Failed to load register page: {0}', this.errMsg(err)));
    }
  }

  async reloadRegisterFromStart(resetPage = true): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();
    this.visibleRange = null;
    this.pendingScrollReset = true;
    if (resetPage) {
      this.registerPage = 0;
    }

    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;
    let targetPage = Math.max(0, this.registerPage);
    let offset = targetPage * REGISTER_VIEW_PAGE_SIZE;

    let res = await this.readRegisterPage({
      filter: filterSnapshot,
      offset,
      limit: PAGE_SIZE,
      sortDirection: sortSnapshot,
    });

    if (gen !== this.registerGen) {
      return false; // Superseded by a newer filter/sort/reload request (P1.5)
    }

    const maxValidPage = Math.max(0, Math.ceil(res.totalCount / REGISTER_VIEW_PAGE_SIZE) - 1);
    if (targetPage > maxValidPage) {
      targetPage = maxValidPage;
      offset = targetPage * REGISTER_VIEW_PAGE_SIZE;
      res = await this.readRegisterPage({
        filter: filterSnapshot,
        offset,
        limit: PAGE_SIZE,
        sortDirection: sortSnapshot,
      });
      if (gen !== this.registerGen) {
        return false;
      }
    }

    const next = new Map<number, RegisterRowDto>();
    res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
    this.registerRows = next;
    this.registerTotalCount = res.totalCount;
    this.registerPage = targetPage;
    this.registerFinalBalance = res.finalBalance;
    this.registerAccountStats = res.accountStats;
    this.registerLoadedVersion = res.snapshotVersion;
    this.flatRegisterStale = false;
    const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
    const pageEnd = Math.min(res.totalCount, pageStart + REGISTER_VIEW_PAGE_SIZE);
    if (res.totalCount === 0) {
      this.selectedRowIndex = 0;
    } else if (this.selectedRowIndex < pageStart || this.selectedRowIndex >= pageEnd) {
      this.selectedRowIndex = pageStart;
    }
    this.pendingScrollReset = false;
    this.selectionNavSeq++;
    return true;
  }

  async reloadRegisterPreservingWindow(): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();

    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;

    const fetchPage = (page: number) =>
      this.readRegisterPage({
        filter: filterSnapshot,
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
        sortDirection: sortSnapshot,
      });

    const computeRequiredPages = (knownTotalCount: number | null): number[] => {
      if (this.pendingScrollReset) {
        return [0];
      }
      if (knownTotalCount === 0) {
        return [];
      }
      const maxIdx = knownTotalCount !== null ? knownTotalCount - 1 : null;
      const clamp = (idx: number) =>
        maxIdx !== null ? Math.max(0, Math.min(idx, maxIdx)) : Math.max(0, idx);

      const pages = new Set<number>();
      if (this.visibleRange) {
        const startIdx = clamp(this.visibleRange.start);
        const endIdx = clamp(this.visibleRange.end);
        const startPage = Math.floor(startIdx / PAGE_SIZE);
        const endPage = Math.max(startPage, Math.floor(endIdx / PAGE_SIZE));
        for (let p = startPage; p <= endPage; p++) {
          pages.add(p);
        }
      } else {
        pages.add(0);
      }
      pages.add(Math.floor(clamp(this.selectedRowIndex) / PAGE_SIZE));
      return [...pages].sort((a, b) => a - b);
    };

    const fetchedPages = new Map<number, RegisterPageResponse>();
    let targetVersion = 0;
    let totalCount: number | null = null;
    let finalBalance: CurrencyAmount[] | undefined;
    let accountStats: RegisterAccountStatsDto | undefined;
    let lastPassHadVersionChurn = false;
    const MAX_CONVERGENCE_PASSES = 6;

    for (let pass = 0; pass < MAX_CONVERGENCE_PASSES; pass++) {
      const requiredPages = computeRequiredPages(totalCount);
      const pagesToFetch =
        pass === 0 && requiredPages.length === 0
          ? [0]
          : requiredPages.filter((page) => {
              const existing = fetchedPages.get(page);
              return !existing || existing.snapshotVersion !== targetVersion;
            });

      if (pagesToFetch.length === 0 && totalCount !== null) {
        lastPassHadVersionChurn = false;
        break;
      }

      const prevTargetVersion = targetVersion;
      const batch = pagesToFetch.length > 0 ? pagesToFetch : [0];
      const results = await Promise.all(batch.map((p) => fetchPage(p)));
      if (gen !== this.registerGen) {
        return false; // Superseded by a newer filter/sort/reload request (P1.5)
      }

      const batchVersions = new Set<number>();
      batch.forEach((page, i) => {
        const res = results[i]!;
        batchVersions.add(res.snapshotVersion);
        fetchedPages.set(page, res);
        if (totalCount === null || res.snapshotVersion >= targetVersion) {
          targetVersion = res.snapshotVersion;
          totalCount = res.totalCount;
          finalBalance = res.finalBalance;
          accountStats = res.accountStats;
        }
      });
      lastPassHadVersionChurn =
        batchVersions.size > 1 || (pass > 0 && targetVersion > prevTargetVersion);
    }

    const finalTotalCount = totalCount ?? 0;
    const finalRequired = computeRequiredPages(finalTotalCount);
    const hasRequiredVersionSkew = finalRequired.some((page) => {
      const res = fetchedPages.get(page);
      return res !== undefined && res.snapshotVersion !== targetVersion;
    });
    const allRequiredConsistent = finalRequired.every((page) => {
      const res = fetchedPages.get(page);
      return Boolean(res && res.snapshotVersion === targetVersion);
    });

    if (!allRequiredConsistent && (hasRequiredVersionSkew || lastPassHadVersionChurn)) {
      // Backend kept changing snapshotVersion across every convergence pass; fail so Retry surfaces
      throw new Error(t('Register snapshot kept changing during refresh; please retry'));
    }

    const next = new Map<number, RegisterRowDto>();
    for (const res of fetchedPages.values()) {
      if (res.snapshotVersion === targetVersion) {
        res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
      }
    }

    this.registerRows = next;
    this.registerTotalCount = finalTotalCount;
    const maxValidPage = Math.max(0, Math.ceil(finalTotalCount / REGISTER_VIEW_PAGE_SIZE) - 1);
    if (this.registerPage > maxValidPage) {
      this.registerPage = maxValidPage;
    }
    this.registerFinalBalance = finalBalance;
    this.registerAccountStats = accountStats;
    this.registerLoadedVersion = targetVersion;
    this.flatRegisterStale = false;
    if (this.selectedRowIndex >= finalTotalCount) {
      this.selectedRowIndex = Math.max(0, finalTotalCount - 1);
    }
    if (this.pendingScrollReset) {
      this.pendingScrollReset = false;
      this.visibleRange = null;
      this.selectionNavSeq++;
    } else if (finalTotalCount === 0) {
      this.visibleRange = null;
    } else if (this.visibleRange) {
      const maxIndex = finalTotalCount - 1;
      this.visibleRange = {
        start: Math.min(this.visibleRange.start, maxIndex),
        end: Math.min(this.visibleRange.end, maxIndex),
      };
    }

    // If rapid viewport movement outran MAX_CONVERGENCE_PASSES on a stable snapshotVersion,
    // actively fetch the latest visible range at targetVersion (propagating errors) so scrolled rows are never stranded.
    if (!allRequiredConsistent && this.visibleRange && finalTotalCount > 0) {
      const MAX_FALLBACK_PASSES = 6;
      for (let fb = 0; fb < MAX_FALLBACK_PASSES; fb++) {
        if (!this.visibleRange) break;
        await this.ensureRangeLoaded(this.visibleRange.start, this.visibleRange.end, true);
        if (gen !== this.registerGen) {
          return false;
        }
        if (!this.visibleRange) break;
        const maxIdx = Math.max(0, this.registerTotalCount - 1);
        const sPage = Math.max(
          0,
          Math.floor(Math.min(this.visibleRange.start, maxIdx) / PAGE_SIZE),
        );
        const ePage = Math.max(
          sPage,
          Math.floor(Math.min(this.visibleRange.end, maxIdx) / PAGE_SIZE),
        );
        let allVisibleLoaded = true;
        for (let p = sPage; p <= ePage; p++) {
          if (!this.registerRows.has(p * PAGE_SIZE)) {
            allVisibleLoaded = false;
            break;
          }
        }
        if (allVisibleLoaded) break;
        if (fb === MAX_FALLBACK_PASSES - 1) {
          throw new Error(t('Register viewport kept moving during refresh; please retry'));
        }
      }
    }
    return true;
  }

  async ensureRangeLoaded(
    startIndex: number,
    endIndex: number,
    throwOnError = false,
  ): Promise<void> {
    // The back action loads the saved range. Let the virtualizer fill gaps only after it settles.
    if (this.pendingScrollReset) return;
    if (!throwOnError) {
      const page = PageScope();
      if (this.restoring || !this.needsFlatRegister || (page && page !== this.activePage)) return;
    }
    const safeStart = Math.max(0, startIndex);
    const safeEnd = Math.max(safeStart, endIndex);
    this.visibleRange = { start: safeStart, end: safeEnd };
    if (this.registerTotalCount === 0) return;
    const gen = this.registerGen;
    const errGen = this.refreshErrGen;
    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;

    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.registerTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (this.registerRows.has(offset)) continue;
      const inflightKey = `${gen}:${page}`;
      let reqPromise = this.inflightPages.get(inflightKey);
      if (!reqPromise) {
        reqPromise = this.readRegisterPage({
          filter: filterSnapshot,
          offset,
          limit: PAGE_SIZE,
          sortDirection: sortSnapshot,
        });
        this.inflightPages.set(inflightKey, reqPromise);
        void reqPromise
          .finally(() => {
            if (this.inflightPages.get(inflightKey) === reqPromise) {
              this.inflightPages.delete(inflightKey);
            }
          })
          .catch(() => {
            // Handled by awaiting callers below
          });
      }
      try {
        const res = await reqPromise;
        if (gen === this.registerGen) {
          if (res.snapshotVersion === this.registerLoadedVersion) {
            const next = new Map(this.registerRows);
            res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
            this.registerRows = next;
            this.registerTotalCount = res.totalCount;
          } else if (throwOnError) {
            throw new Error(t('Register snapshot changed during fallback page load; please retry'));
          }
        }
      } catch (err) {
        if (gen === this.registerGen) {
          if (throwOnError) {
            throw err;
          }
          this.setRefreshErrorGuarded(
            errGen,
            t('Failed to load register page: {0}', this.errMsg(err)),
          );
        }
      }
    }
  }

  getRowAt(index: number): RegisterRowDto | null {
    return this.registerRows.get(index) ?? null;
  }

  getSelectedRow(): RegisterRowDto | null {
    if (this.isBookshelfActive) {
      if (!this.openArchiveMonth) return null;
      return this.archiveMonthRows.get(this.archiveMonthSelectedIndex) ?? null;
    }
    return this.getRowAt(this.selectedRowIndex);
  }

  getSelectedRowDate(): IsoDate | null {
    const row = this.getSelectedRow();
    return row ? getRowDate(row) : null;
  }

  moveSelection(delta: number): void {
    if (this.isBookshelfActive) {
      if (!this.openArchiveMonth || this.archiveMonthTotalCount === 0) return;
      const next = Math.max(
        0,
        Math.min(this.archiveMonthTotalCount - 1, this.archiveMonthSelectedIndex + delta),
      );
      this.archiveMonthSelectedIndex = next;
      this.selectionNavSeq++;
      return;
    }
    if (this.registerTotalCount === 0) return;
    const minIdx = this.registerPageStart;
    const maxIdx = Math.max(minIdx, this.registerPageEnd - 1);
    const next = Math.max(minIdx, Math.min(maxIdx, this.selectedRowIndex + delta));
    this.selectedRowIndex = next;
    this.pendingScrollReset = false;
    this.selectionNavSeq++;
  }

  private getActiveDayStepWindow(): {
    rows: ReadonlyMap<number, RegisterRowDto>;
    minIdx: number;
    maxIdx: number;
    selectedIdx: number;
    setSelectedIdx: (next: number) => void;
    loadChunk: (start: number, end: number) => Promise<boolean>;
  } | null {
    if (this.isBookshelfActive) {
      if (!this.openArchiveMonth || this.archiveMonthTotalCount === 0) return null;
      return {
        rows: this.archiveMonthRows,
        minIdx: 0,
        maxIdx: this.archiveMonthTotalCount,
        selectedIdx: this.archiveMonthSelectedIndex,
        setSelectedIdx: (next) => {
          this.archiveMonthSelectedIndex = next;
          this.selectionNavSeq++;
        },
        loadChunk: (s, e) => this.loadArchiveMonthChunksQuietly(s, e),
      };
    }
    if (this.registerTotalCount === 0) return null;
    return {
      rows: this.registerRows,
      minIdx: this.registerPageStart,
      maxIdx: Math.max(this.registerPageStart, this.registerPageEnd),
      selectedIdx: this.selectedRowIndex,
      setSelectedIdx: (next) => {
        this.selectedRowIndex = next;
        this.pendingScrollReset = false;
        this.selectionNavSeq++;
      },
      loadChunk: (s, e) => this.loadPageChunksQuietly(s, e),
    };
  }

  private tryStepByDay(
    dayDelta: -1 | 1,
  ): { kind: 'moved' | 'at-edge' } | { kind: 'needs-load'; missingIdx: number } {
    const win = this.getActiveDayStepWindow();
    if (!win || win.maxIdx <= win.minIdx) return { kind: 'at-edge' };
    const { rows, minIdx, maxIdx } = win;
    const clampedCur = Math.max(minIdx, Math.min(maxIdx - 1, win.selectedIdx));
    const curRow = rows.get(clampedCur);
    if (!curRow) return { kind: 'needs-load', missingIdx: clampedCur };
    const curDate = getRowDate(curRow) ?? 'unknown';

    // Always locate curStart (left boundary of current day) to preserve within-day ordinal
    let curStart = clampedCur;
    while (curStart > minIdx) {
      const prev = rows.get(curStart - 1);
      if (!prev) return { kind: 'needs-load', missingIdx: curStart - 1 };
      if ((getRowDate(prev) ?? 'unknown') !== curDate) break;
      curStart--;
    }
    const ordinal = Math.max(0, clampedCur - curStart);

    if (dayDelta < 0) {
      // Stepping left does NOT require curEnd (right boundary of current day), avoiding wasted rightward chunk loads
      const targetEnd = curStart - 1;
      if (targetEnd < minIdx) return { kind: 'at-edge' };
      const targetEndRow = rows.get(targetEnd);
      if (!targetEndRow) return { kind: 'needs-load', missingIdx: targetEnd };
      const targetDate = getRowDate(targetEndRow) ?? 'unknown';

      let targetStart = targetEnd;
      while (targetStart > minIdx) {
        const prev = rows.get(targetStart - 1);
        if (!prev) return { kind: 'needs-load', missingIdx: targetStart - 1 };
        if ((getRowDate(prev) ?? 'unknown') !== targetDate) break;
        targetStart--;
      }
      win.setSelectedIdx(Math.min(targetEnd, targetStart + ordinal));
      return { kind: 'moved' };
    }

    // Stepping right: scan right to curEnd, then into the next day up to `ordinal`
    let curEnd = clampedCur;
    while (curEnd + 1 < maxIdx) {
      const next = rows.get(curEnd + 1);
      if (!next) return { kind: 'needs-load', missingIdx: curEnd + 1 };
      if ((getRowDate(next) ?? 'unknown') !== curDate) break;
      curEnd++;
    }

    const targetStart = curEnd + 1;
    if (targetStart >= maxIdx) return { kind: 'at-edge' };
    const targetStartRow = rows.get(targetStart);
    if (!targetStartRow) return { kind: 'needs-load', missingIdx: targetStart };
    const targetDate = getRowDate(targetStartRow) ?? 'unknown';

    let targetEnd = targetStart;
    while (targetEnd < targetStart + ordinal && targetEnd + 1 < maxIdx) {
      const next = rows.get(targetEnd + 1);
      if (!next) return { kind: 'needs-load', missingIdx: targetEnd + 1 };
      if ((getRowDate(next) ?? 'unknown') !== targetDate) break;
      targetEnd++;
    }
    win.setSelectedIdx(targetEnd);
    return { kind: 'moved' };
  }

  private async loadAndMoveSelectionByDay(dayDelta: -1 | 1): Promise<void> {
    if (this.dayNavInFlight) return;
    this.dayNavInFlight = true;
    try {
      const win = this.getActiveDayStepWindow();
      const maxSpan = win ? Math.max(1, win.maxIdx - win.minIdx) : REGISTER_VIEW_PAGE_SIZE;
      const maxAttempts = Math.min(24, Math.ceil(maxSpan / PAGE_SIZE) + 2);
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = this.tryStepByDay(dayDelta);
        if (res.kind !== 'needs-load') return;
        const activeWin = this.getActiveDayStepWindow();
        if (!activeWin) return;
        const ok = await activeWin.loadChunk(res.missingIdx, res.missingIdx);
        if (!ok) return;
      }
    } finally {
      this.dayNavInFlight = false;
    }
  }

  moveSelectionByDay(dayDelta: -1 | 1): void {
    const res = this.tryStepByDay(dayDelta);
    if (res.kind === 'needs-load') {
      void this.loadAndMoveSelectionByDay(dayDelta);
    }
  }

  // ---- Modals & Command Palette (P1.1 keyed seq, P1.7 palette never unmounts forms) ----

  private resolveLockToastMessage(lkgFallback: string): string {
    if (this.gitBackup?.mutationsLocked && !this.health?.mutationsLocked) {
      return t('Ledger edits are locked until Git divergence is resolved. Open Git Backup & Sync.');
    }
    return lkgFallback;
  }

  private openGuardedModal(
    buildModal: (seq: number) => ActiveModal,
    lockedMessage = t('Writes are locked while viewing LKG snapshot.'),
    force = false,
  ): boolean {
    if (this.isMutationsLocked) {
      this.pushToast('warning', this.resolveLockToastMessage(lockedMessage));
      return false;
    }
    if (!force && this.activeModal.kind === 'transaction' && this.isDraftDirty) {
      this.commandPaletteOpen = false;
      this.shortcutsHelpOpen = false;
      this.gitBackupModalOpen = false;
      this.pendingGuardedAction = () => {
        this.openGuardedModal(buildModal, lockedMessage, true);
      };
      this.discardConfirmOpen = true;
      return false;
    }
    this.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.isDraftDirty = false;
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.gitBackupModalOpen = false;
    const nextModal = buildModal(this.nextModalSeq++);
    if (nextModal.kind === 'transaction') {
      this.cancelExitingPrinterRetract();
    }
    this.activeModal = nextModal;
    return true;
  }

  openNewTransaction(initialDate?: IsoDate | null, initialAccount?: string | null): void {
    this.openGuardedModal(
      (seq) => ({
        kind: 'transaction',
        seq,
        mode: 'create',
        initial: null,
        initialDate: initialDate ?? null,
        initialAccount: initialAccount ?? null,
      }),
      t('Writes are locked while viewing LKG snapshot. Fix diagnostics first.'),
    );
  }

  async clearSelectedTransaction(): Promise<void> {
    if (!this.isRegisterActive || this.busy) return;
    const row = this.getSelectedRow();
    if (row?.kind !== 'transaction' || row.transaction?.status !== 'pending') return;
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        this.resolveLockToastMessage(t('Editing is locked while viewing LKG snapshot.')),
      );
      return;
    }
    const source = this.transactionSource(row.transaction);
    if (!source || source.sourceVersion !== this.summary?.snapshotVersion) return;
    await this.saveTransaction(
      { ...buildTransactionInput(row.transaction), status: 'cleared' },
      source,
    );
  }

  // All edit entry points (including shortcuts and posting actions) meet here.
  // A detached transaction has no trustworthy version. Use the entire fresh
  // object, not just the version accompanying the re-read.
  private async openFromTransaction(
    tx: TransactionDto,
    build: (row: TransactionDto, source: TransactionSource, seq: number) => ActiveModal,
  ) {
    if (this.busy || this.switchingWorkspace) return;
    const epoch = this.workspaceEpoch;
    const modal = this.activeModal;
    const nextSeq = this.nextModalSeq;
    try {
      let source = this.transactionSource(tx);
      if (!source) {
        const page = await this.readRegisterPage({
          filter: { ...EMPTY_REGISTER_FILTER, txIds: [tx.id] },
          offset: 0,
          limit: 1,
          sortDirection: 'asc',
        });
        if (
          epoch !== this.workspaceEpoch ||
          modal !== this.activeModal ||
          nextSeq !== this.nextModalSeq ||
          this.switchingWorkspace ||
          this.busy
        )
          return;
        const fresh = page.rows[0]?.transaction;
        if (!fresh || fresh.id !== tx.id) throw Error(t('SOURCE_CHANGED Transaction changed'));
        tx = fresh;
        source = this.transactionSource(tx);
      }
      if (
        !source ||
        source.workspaceEpoch !== epoch ||
        source.entityId !== tx.id ||
        source.sourceVersion !== this.summary?.snapshotVersion
      ) {
        throw Error(t('SOURCE_CHANGED Transaction changed'));
      }
      const origin = source;
      this.openGuardedModal((seq) => build(tx, origin, seq));
    } catch (err) {
      if (epoch === this.workspaceEpoch) this.pushToast('error', this.transactionError(err));
    }
  }

  openEditTransaction(tx: TransactionDto) {
    return this.openFromTransaction(tx, (initial, source, seq) => ({
      kind: 'transaction',
      seq,
      mode: 'edit',
      initial,
      source,
    }));
  }

  openDuplicateTransaction(tx: TransactionDto): void {
    this.openGuardedModal((seq) => ({
      kind: 'transaction',
      seq,
      mode: 'duplicate',
      initial: tx,
    }));
  }

  openNewBalanceAssertion(defaultAccount?: string | null): void {
    this.openGuardedModal((seq) => ({
      kind: 'balance',
      seq,
      defaultAccount: defaultAccount ?? this.filter.accountPrefix ?? null,
    }));
  }

  openPostingActions(tx: TransactionDto) {
    return this.openFromTransaction(tx, (transaction, _source, seq) => ({
      kind: 'posting-actions',
      seq,
      transaction,
    }));
  }

  openRefundTransaction(tx: TransactionDto, businessPostingIndex: number) {
    return this.openFromTransaction(tx, (row, source, seq) => {
      const today = todayIso();
      const { draft, refund, link } = buildRefundDraft(row, businessPostingIndex, today);
      return {
        kind: 'transaction',
        seq,
        mode: 'refund',
        initial: draft,
        initialDate: today,
        source,
        refund,
        refundLink: link,
      };
    });
  }

  openInstallmentPlan(tx: TransactionDto, postingIndex: number) {
    return this.openFromTransaction(tx, (transaction, source, seq) => ({
      kind: 'installment',
      seq,
      transaction,
      source,
      postingIndex,
    }));
  }

  openRepeatTransaction(tx: TransactionDto, postingIndex: number) {
    return this.openFromTransaction(tx, (transaction, source, seq) => ({
      kind: 'repeat',
      seq,
      transaction,
      source,
      postingIndex,
    }));
  }

  async filterByLink(link: string | null): Promise<void> {
    const normalized = link ? link.trim().replace(/^\^+/, '') : null;
    const next = this.filter.link === normalized ? null : normalized;
    const patch: Partial<RegisterFilter> = { link: next };
    if (next !== null && this.filter.dateTo === this.defaultDateTo && !this.registerCutoff) {
      patch.dateTo = null;
    } else if (next === null && this.filter.dateTo === null && !this.registerCutoff) {
      patch.dateTo = this.defaultDateTo;
    }
    await this.setFilter(patch);
  }

  openCommandPalette(): void {
    this.shortcutsHelpOpen = false;
    this.gitBackupModalOpen = false;
    this.commandPaletteOpen = true;
  }

  closeCommandPalette(): void {
    this.commandPaletteOpen = false;
  }

  openShortcutsHelp(): void {
    this.commandPaletteOpen = false;
    this.gitBackupModalOpen = false;
    this.shortcutsHelpOpen = true;
  }

  closeShortcutsHelp(): void {
    this.shortcutsHelpOpen = false;
  }

  openGitBackupModal(): void {
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.gitBackupError = null;
    this.gitBackupModalOpen = true;
    if (!this.gitBackupBusy) {
      void this.refreshGitBackupStatus();
    }
  }

  closeGitBackupModal(): void {
    this.gitBackupModalOpen = false;
    this.gitBackupError = null;
  }

  toggleShortcutsHelp(): void {
    if (this.shortcutsHelpOpen) {
      this.closeShortcutsHelp();
    } else {
      this.openShortcutsHelp();
    }
  }

  requestCloseModal(expectedSeq?: number): void {
    if (expectedSeq !== undefined) {
      if (this.activeModal.kind === 'none' || this.activeModal.seq !== expectedSeq) {
        return;
      }
    }
    if (this.activeModal.kind === 'transaction' && this.isDraftDirty) {
      const seq = this.activeModal.seq;
      this.pendingGuardedAction = () => {
        this.closeModal(seq);
      };
      this.discardConfirmOpen = true;
      return;
    }
    this.closeModal(expectedSeq);
  }

  closeModal(expectedSeq?: number): void {
    if (expectedSeq !== undefined) {
      if (this.activeModal.kind === 'none' || this.activeModal.seq !== expectedSeq) {
        return; // Never close an unrelated newly opened modal (P1.2)
      }
    }
    if (this.activeModal.kind === 'transaction') {
      this.clearDraftSync(this.activeModal.seq);
      this.triggerExitingPrinterRetract();
    }
    this.isDraftDirty = false;
    this.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.activeModal = { kind: 'none' };
  }

  // ---- Mutations (P1.2: Commit returns immediately; read refresh runs asynchronously) ----

  private async runMutation<T extends { summary: WorkspaceSummaryDto; snapshotVersion: number }>(
    execute: () => Promise<T>,
    toastTone: ToastNotice['tone'],
    getToastMessage: (res: T) => string,
    refreshFailurePrefix: string,
    describeError: (error: unknown) => string = (error) => this.errMsg(error),
  ): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    const hGen = this.healthGen;
    let res: T;
    try {
      res = await execute();
    } catch (err) {
      const message = describeError(err);
      if (message !== 'Change cancelled') this.pushToast('error', message);
      if (/STALE_SNAPSHOT|SOURCE_CHANGED/.test(message)) void this.refreshBudgetOverview();
      this.busy = false;
      return false;
    }

    // Acknowledged writes must leave the submit path even if updating the
    // view fails. Async reads report their errors through refreshAllSafe.
    try {
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast(toastTone, getToastMessage(res));
      this.requestRefreshForVersion(res.snapshotVersion, refreshFailurePrefix);
    } catch (err) {
      this.setRefreshErrorGuarded(
        ++this.refreshErrGen,
        `${refreshFailurePrefix}: ${this.errMsg(err)}`,
      );
    } finally {
      this.busy = false;
    }
    return true;
  }

  private acceptImpact: ((answer: boolean) => void) | null = null;
  finishBudgetImpact(answer: boolean) {
    const accept = this.acceptImpact;
    this.acceptImpact = null;
    this.budgetImpact = null;
    accept?.(answer);
  }
  private mutationVersion(snapshot: { snapshotVersion: number } | null = this.summary) {
    if (!snapshot) throw Error(t('STALE_SNAPSHOT Load the workspace before saving'));
    return snapshot.snapshotVersion;
  }

  private async reviewBudgetChange(
    kind: BudgetImpact['kind'],
    payload: BudgetImpact['payload'],
    expectedVersion: number,
  ) {
    if (kind === 'transaction') {
      const id = payload.transaction?.id ?? payload.deleteId;
      if (!id) return;
      const page = await this.api.getBudgetResolutionItems({
        asOfDate: todayIso(),
        transactionId: id,
        limit: 1,
      });
      if (page.snapshotVersion !== expectedVersion)
        throw Error(t('SOURCE_CHANGED Transaction changed'));
      if (!page.items[0]?.history.length) return;
    }
    const result = await this.api.previewBudgetImpact({
      kind,
      payload,
      expectedVersion,
      asOfDate: todayIso(),
    });
    if (kind === 'transaction' && result.snapshotVersion !== expectedVersion)
      throw Error(t('SOURCE_CHANGED Transaction changed'));
    if (!result.affected.length) return;
    if (this.budgetImpact) throw Error(t('Another change is being reviewed'));
    this.budgetImpact = result;
    const accepted = await new Promise<boolean>((resolve) => (this.acceptImpact = resolve));
    if (!accepted) throw Error('Change cancelled');
  }

  private transactionError(error: unknown) {
    const message = this.errMsg(error);
    return /STALE_SNAPSHOT|SOURCE_CHANGED/.test(message)
      ? `${message} · ${t('Reload workspace')} → ${t('Reopen')} → ${t('Review')}`
      : message;
  }

  private transactionVersion(id: EntityId | null, source?: TransactionSource) {
    if (this.switchingWorkspace) throw Error(t('SOURCE_CHANGED Transaction changed'));
    if (!source && id === null) return this.mutationVersion();
    if (
      !source ||
      source.workspaceEpoch !== this.workspaceEpoch ||
      (id !== null && id !== source.entityId)
    ) {
      throw Error(t('SOURCE_CHANGED Transaction changed'));
    }
    return source.sourceVersion;
  }

  saveTransaction(input: UpsertTransactionInput, source?: TransactionSource): Promise<boolean> {
    return this.runMutation(
      async () => {
        const version = this.transactionVersion(input.id, source);
        if (this.summary?.hasBudgetResolutions && input.id)
          await this.reviewBudgetChange('transaction', { transaction: input }, version);
        const res = await this.api.upsertTransaction(input, version);
        this.lastSavedEntityId = res.entityId ?? input.id;
        return res;
      },
      'success',
      () => (input.id !== null ? t('Transaction updated') : t('Transaction saved')),
      t('Transaction was saved, but view refresh failed'),
      (error) => this.transactionError(error),
    );
  }

  saveTransactionsBatch(
    input: CreateTransactionsBatchInput,
    successMessage?: string,
    source?: TransactionSource,
  ): Promise<boolean> {
    return this.runMutation(
      async () => {
        if (input.sourceTxUpdate && input.sourceTxUpdate.id === null)
          throw Error(t('SOURCE_CHANGED Transaction changed'));
        const version = this.transactionVersion(
          input.refund?.sourceId ?? input.sourceTxUpdate?.id ?? null,
          source,
        );
        if (this.summary?.hasBudgetResolutions && input.sourceTxUpdate)
          await this.reviewBudgetChange(
            'transaction',
            { transaction: input.sourceTxUpdate },
            version,
          );
        const res = await this.api.createTransactionsBatch(input, version);
        this.lastSavedEntityId = res.entityIds[0] ?? null;
        return res;
      },
      'success',
      (res) =>
        successMessage ??
        (res.entityIds.length === 1
          ? t('Transaction saved')
          : t('{0} transactions saved', res.entityIds.length)),
      t('Transactions were saved, but view refresh failed'),
      (error) => this.transactionError(error),
    );
  }

  async removeTransaction(id: EntityId): Promise<void> {
    await this.runMutation(
      async () => {
        const version = this.mutationVersion();
        if (this.summary?.hasBudgetResolutions)
          await this.reviewBudgetChange('transaction', { deleteId: id }, version);
        return this.api.deleteTransaction(id, version);
      },
      'info',
      () => t('Transaction deleted'),
      t('Transaction deleted, but view refresh failed'),
    );
  }

  saveBalanceAssertion(input: CreateBalanceAssertionInput): Promise<boolean> {
    return this.runMutation(
      () => this.api.createBalanceAssertion(input),
      'success',
      () => t('Balance assertion recorded for {0} ({1})', input.account, input.date),
      t('Balance assertion was saved, but view refresh failed'),
    );
  }

  async removeBalanceAssertion(id: EntityId): Promise<void> {
    await this.runMutation(
      () => this.api.deleteBalanceAssertion(id),
      'info',
      () => t('Balance assertion deleted'),
      t('Balance assertion deleted, but view refresh failed'),
    );
  }

  private async runHistoryAction(direction: 'undo' | 'redo'): Promise<void> {
    const label = direction === 'undo' ? t('Undo') : t('Redo');
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        this.resolveLockToastMessage(t('{0} is locked while workspace is invalid.', label)),
      );
      return;
    }
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res =
        direction === 'undo' ? await this.api.undoLastAction() : await this.api.redoLastAction();
      this.applyMutationSummary(res.summary, hGen);
      this.busy = false;
      if (res.conflictReason) {
        this.pushToast('warning', t('{0} refused: {1}', label, res.conflictReason));
      } else if (res.applied) {
        this.pushToast('info', direction === 'undo' ? t('Undid last change') : t('Redid change'));
        this.requestRefreshForVersion(
          res.summary.snapshotVersion,
          t('{0} succeeded, but view refresh failed', label),
        );
      }
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
    }
  }

  undo(): Promise<void> {
    return this.runHistoryAction('undo');
  }

  redo(): Promise<void> {
    return this.runHistoryAction('redo');
  }

  get canSwitchWorkspace(): boolean {
    return (
      !this.loading &&
      !this.switchingWorkspace &&
      !this.busy &&
      !this.fxSyncing &&
      !this.gitBackupBusy &&
      !this.budgetModalOpen &&
      this.activeModal.kind === 'none'
    );
  }

  private async pickWorkspace(): Promise<WorkspaceSwitchOutcome> {
    if (this.api.switchWorkspaceOutcome) return this.api.switchWorkspaceOutcome();
    // Legacy false conflates same-root rollback with picker cancellation.
    // Re-read in place so a muted update cannot be lost in either case.
    return (await this.api.switchWorkspace()) ? 'switched' : 'same_root';
  }

  async switchWorkspace(): Promise<void> {
    if (!this.canSwitchWorkspace) return;
    this.switchingWorkspace = true;
    try {
      const outcome = await this.pickWorkspace().catch((err) => {
        this.pushToast('error', t('Could not switch workspace: {0}', this.errMsg(err)));
        return null;
      });
      if (outcome === 'cancelled') return;
      if (outcome !== 'switched') {
        // The old session is live again. Health is part of the summary,
        // while Git has an independent version even if no ledger rows changed.
        await Promise.all([this.refreshAllSafe(), this.refreshGitBackupStatus()]);
        return;
      }
      batch(() => this.resetWorkspace());
      await this.init();
    } finally {
      this.switchingWorkspace = false;
    }
  }

  private resetWorkspace() {
    this.destroy();
    this.finishBudgetImpact(false);
    clearAmountCache();
    // Never reuse request generations. A late result from the old workspace
    // may have a higher snapshot version than the new workspace.
    this.summaryGen++;
    this.healthGen++;
    this.overviewGen++;
    this.treeGen++;
    this.catalogGen++;
    this.optionsGen++;
    this.archiveIndexGen++;
    this.archiveMonthGen++;
    this.gitBackupGen++;
    this.refreshErrGen++;
    this.markFlatRegisterStaleAndRelease();
    this.archiveMonthInflight.clear();
    this.inFlightRefreshTargets.clear();
    this.appliedRefreshVersion = 0;
    this.suppressSnapshotEvents = false;
    this.suppressedSnapshotVersion = 0;
    this.archiveIndexStale = true;
    this.archiveMonthVisibleRange = null;
    this.pendingScrollReset = false;
    this.budgetDialog.set(null);
    this.overviewStale = false;
    this.budgetLoadedVersion = 0;
    this.budgetLoadedAsOf = null;
    this.pendingGuardedAction = null;
    this.draftPageResolvingKey = null;
    this.dayNavInFlight = false;

    // Write defaults through the existing signals. Keep app preferences
    // and remount workspace-local controls, resources and keyboard bindings.
    const fresh = new LedgerState(false);
    fresh.theme = this.theme;
    fresh.registerViewPref = this.registerViewPref;
    fresh.switchingWorkspace = true;
    Object.assign(this, fresh);
    this.workspaceGeneration.set(this.workspaceEpoch + 1);
  }

  async reload(): Promise<void> {
    this.busy = true;
    const errGen = ++this.refreshErrGen;
    this.suppressSnapshotEvents = true;
    this.suppressedSnapshotVersion = 0;
    try {
      const startedHealthGen = this.healthGen;
      const summary = await this.api.reloadWorkspace();
      let effectiveHealthGen = startedHealthGen;
      if (this.healthGen === startedHealthGen) {
        effectiveHealthGen = ++this.healthGen;
        this.pendingHealthEvent = null;
      }
      this.applyMutationSummary(summary, effectiveHealthGen);
      await this.refreshAll(errGen, summary.snapshotVersion);
      void this.refreshGitBackupStatus();
      this.pushToast('info', t('Workspace reloaded'));
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, t('Reload failed: {0}', this.errMsg(err)));
      this.pushToast('error', this.errMsg(err));
    } finally {
      const pendingVersion = this.suppressedSnapshotVersion;
      this.suppressSnapshotEvents = false;
      this.suppressedSnapshotVersion = 0;
      this.busy = false;
      const covered = Math.max(this.appliedRefreshVersion, this.maxInFlightRefreshVersion());
      if (pendingVersion > covered) {
        this.requestRefreshForVersion(
          pendingVersion,
          t('Snapshot updated, but view refresh failed'),
        );
      }
    }
  }

  async syncLatestFxRates(): Promise<SyncFxRatesResultDto | null> {
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        this.resolveLockToastMessage(
          t('Writes are locked while viewing LKG snapshot. Fix diagnostics first.'),
        ),
      );
      return null;
    }
    if (this.fxSyncing) return null;
    this.fxSyncing = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.syncLatestFxRates();
      this.lastFxSync = res;
      this.applyMutationSummary(res.summary, hGen);
      this.fxSyncing = false;

      if (res.syncedCount > 0) {
        const missingNote =
          res.missingCurrencies.length > 0
            ? t(' ({0} left blank)', res.missingCurrencies.join(', '))
            : '';
        this.pushToast(
          'success',
          t(
            'Synced {0} FX {1} to {2}{3}',
            res.syncedCount,
            res.syncedCount === 1 ? t('rate') : t('rates'),
            res.priceFile,
            missingNote,
          ),
        );
        this.requestRefreshForVersion(
          res.snapshotVersion,
          t('FX rates were saved, but view refresh failed'),
        );
      } else if (res.missingCurrencies.length > 0) {
        this.pushToast(
          'warning',
          t('No matching FX rates found for {0} (left blank)', res.missingCurrencies.join(', ')),
        );
      } else {
        this.pushToast('info', t('No foreign currencies to sync (base {0})', res.displayCurrency));
      }
      return res;
    } catch (err) {
      this.pushToast('error', t('FX sync failed: {0}', this.errMsg(err)));
      this.fxSyncing = false;
      return null;
    }
  }

  private applyGitBackupStatus(next: GitBackupStatusDto, announceLockTransition = true): boolean {
    const minAcceptedVersion = Math.max(
      this.appliedGitStatusVersion,
      this.gitBackup?.statusVersion ?? 0,
    );
    if (next.statusVersion < minAcceptedVersion) {
      return false;
    }
    this.appliedGitStatusVersion = next.statusVersion;

    const prevPhase = this.gitBackup?.phase ?? null;
    this.gitBackup = next;
    if (announceLockTransition && next.mutationsLocked && next.phase !== prevPhase) {
      if (next.phase === 'diverged-mergeable') {
        this.pushToast(
          'warning',
          t(
            'Git history diverged from remote (clean merge available). Editing is locked until resolved.',
          ),
        );
      } else if (next.phase === 'diverged-conflict') {
        this.pushToast('error', t('Git sync conflict detected. Editing is locked until resolved.'));
      }
    }
    return true;
  }

  private async loadInitialGitBackupStatus(): Promise<void> {
    const gen = ++this.gitBackupGen;
    try {
      const status = await this.api.getGitBackupStatus();
      if (gen === this.gitBackupGen) {
        this.applyGitBackupStatus(status, true);
      }
    } catch (err) {
      if (gen === this.gitBackupGen) {
        this.gitBackupError = this.errMsg(err);
      }
    }
  }

  async refreshGitBackupStatus(): Promise<GitBackupStatusDto | null> {
    const gen = ++this.gitBackupGen;
    try {
      const status = await this.api.getGitBackupStatus();
      if (gen === this.gitBackupGen && this.applyGitBackupStatus(status, true)) {
        this.gitBackupError = null;
      }
      return this.gitBackup;
    } catch (err) {
      const msg = this.errMsg(err);
      if (gen === this.gitBackupGen) {
        this.gitBackupError = msg;
      }
      return null;
    }
  }

  async initGitBackup(allowNested = false): Promise<GitBackupStatusDto | null> {
    if (this.gitBackupBusy) return null;
    this.gitBackupBusy = true;
    this.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.api.initGitBackup(allowNested);
      this.gitBackupGen++;
      this.applyGitBackupStatus(status, true);
      this.pushToast('success', t('Git backup initialized for workspace'));
      return status;
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
      return null;
    } finally {
      this.gitBackupBusy = false;
    }
  }

  async updateGitBackupSettings(
    settings: GitBackupSettingsDto,
  ): Promise<GitBackupStatusDto | null> {
    if (this.gitBackupBusy) return null;
    this.gitBackupBusy = true;
    this.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.api.updateGitBackupSettings(settings);
      this.gitBackupGen++;
      this.applyGitBackupStatus(status, true);
      this.pushToast('success', t('Git backup settings saved'));
      return status;
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
      return null;
    } finally {
      this.gitBackupBusy = false;
    }
  }

  async syncGitBackupNow(): Promise<GitBackupStatusDto | null> {
    if (this.gitBackupBusy) return null;
    this.gitBackupBusy = true;
    this.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.api.syncGitBackupNow();
      this.gitBackupGen++;
      const applied = this.applyGitBackupStatus(status, true);
      if (applied && !status.mutationsLocked) {
        if (status.phase === 'local-only') {
          this.pushToast('success', t('Committed workspace changes locally'));
        } else if (status.phase === 'idle') {
          this.pushToast('success', t('Git backup synced'));
        } else if (status.lastError) {
          this.pushToast('warning', status.lastError);
        }
      }
      return applied ? status : this.gitBackup;
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
      return null;
    } finally {
      this.gitBackupBusy = false;
    }
  }

  async resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto | null> {
    if (this.gitBackupBusy) return null;
    this.gitBackupBusy = true;
    this.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.api.resolveGitConflict(action);
      this.gitBackupGen++;
      const applied = this.applyGitBackupStatus(status, false);
      if (applied) {
        if (status.phase === 'idle') {
          const label =
            action === 'merge'
              ? t('Merged remote changes cleanly')
              : action === 'keep-local'
                ? t('Kept local ledger and archived remote backup branch')
                : t('Switched to remote ledger and archived local backup branch');
          this.pushToast('success', label);
        } else if (status.phase === 'auth-required' || status.phase === 'sync-error') {
          const detail = status.lastError ? ` (${status.lastError})` : '';
          const warningMsg =
            action === 'use-remote'
              ? t(
                  'Switched to remote branch locally, but workspace check reported an error{0}',
                  detail,
                )
              : t('Resolved Git conflict locally, but pushing to remote failed{0}', detail);
          this.pushToast('warning', warningMsg);
        } else if (status.phase === 'local-only' || status.phase === 'needs-upstream') {
          this.pushToast(
            'info',
            t('Resolved Git conflict locally (remote upstream is not configured)'),
          );
        }
      }
      void this.refreshAllSafe(t('Git resolution succeeded, but view refresh failed'));
      return applied ? status : this.gitBackup;
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
      return null;
    } finally {
      this.gitBackupBusy = false;
    }
  }

  async openWorkspaceInTerminal(): Promise<void> {
    try {
      await this.api.openWorkspaceInTerminal();
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
    }
  }

  async openWorkspaceInFolder(): Promise<void> {
    try {
      await this.api.openWorkspaceInFolder();
    } catch (err) {
      const msg = this.errMsg(err);
      this.gitBackupError = msg;
      this.pushToast('error', msg);
    }
  }

  // ---- Zero-Based Multi-Currency Budgets & Project Lifecycle ----

  private detailRequest = 0;
  private previewRequest = 0;
  async budgetPayments(filter: ResolutionFilter) {
    const request = ++this.detailRequest;
    const page = await this.api.getBudgetResolutionItems(filter);
    if (
      request !== this.detailRequest ||
      page.snapshotVersion !== this.budgetOverview?.snapshotVersion ||
      page.asOfDate !== this.budgetAsOfDate
    )
      throw Error(t('STALE_SNAPSHOT Refresh payments'));
    return page;
  }
  async previewSettlement(input: ResolutionRequest) {
    const request = ++this.previewRequest;
    const result = await this.api.previewBudgetResolution(input);
    if (
      request !== this.previewRequest ||
      result.snapshotVersion !== this.budgetOverview?.snapshotVersion ||
      input.asOfDate !== this.budgetAsOfDate
    )
      throw Error(t('STALE_SNAPSHOT Refresh payments'));
    return result;
  }
  cancelSettlement() {
    this.previewRequest++;
    this.detailRequest++;
  }
  async applySettlement(input: ResolutionRequest) {
    if (
      this.busy ||
      this.budgetSnapshotStale ||
      this.isMutationsLocked ||
      this.budgetOverview?.snapshotVersion !== input.expectedVersion
    )
      return false;
    return this.runMutation(
      () => this.api.applyBudgetResolution(input),
      'success',
      () => t('Budget payments updated'),
      t('Payment saved, refresh failed'),
    );
  }
  async openBudgetTransaction(id: number) {
    await this.drillToTransactions({
      ...EMPTY_REGISTER_FILTER,
      txIds: [id],
      dateTo: this.budgetAsOfDate,
    });
  }
  private markBudgetStale(): void {
    this.cancelSettlement();
    this.budgetGen++;
    this.budgetPending = null;
    this.budgetLoading = false;
    this.budgetStale = true;
  }

  private budgetPending: { date: IsoDate; version: number; promise: Promise<void> } | null = null;
  private ensureBudgetOverview(): Promise<void> {
    const pending = this.budgetPending;
    if (pending?.date === this.budgetAsOfDate && pending.version === this.snapshotVersion)
      return pending.promise;
    if (
      this.budgetOverview &&
      !this.budgetSnapshotStale &&
      this.budgetLoadedAsOf === this.budgetAsOfDate
    )
      return Promise.resolve();
    return this.refreshBudgetOverview();
  }

  refreshBudgetOverview(): Promise<void> {
    const date = this.budgetAsOfDate;
    const gen = ++this.budgetGen;
    const promise = this.loadBudgetOverview(date, gen).finally(() => {
      if (gen === this.budgetGen) this.budgetPending = null;
    });
    this.budgetPending = { date, version: this.snapshotVersion, promise };
    return promise;
  }

  private async loadBudgetOverview(targetAsOf: IsoDate, gen: number): Promise<void> {
    const frame = requestAnimationFrame(() => {
      if (gen === this.budgetGen) this.budgetLoading = true;
    });

    try {
      const res = await this.api.getBudgetOverview({ asOfDate: targetAsOf });
      if (gen !== this.budgetGen) return;
      batch(() => {
        this.budgetLoading = false;
        this.budgetError = null;
        const expectedVersion = this.snapshotVersion;
        const minVersion = Math.max(
          this.budgetLoadedVersion,
          this.budgetOverview?.snapshotVersion ?? 0,
        );
        if (res.snapshotVersion < minVersion) {
          this.budgetStale = true;
          return;
        }
        this.budgetOverview = res;
        this.budgetLoadedVersion = res.snapshotVersion;
        this.budgetLoadedAsOf = res.asOfDate;
        this.budgetStale = expectedVersion > 0 && res.snapshotVersion < expectedVersion;

        if (
          this.selectedBudgetProject !== null &&
          !res.projects.some((p) => p.name === this.selectedBudgetProject)
        ) {
          this.selectedBudgetProject = null;
        }
        if (
          this.selectedBudgetCurrency !== null &&
          res.pools.length > 0 &&
          !res.pools.some((p) => p.currency === this.selectedBudgetCurrency)
        ) {
          this.selectedBudgetCurrency = null;
        }
      });
    } catch (err) {
      if (gen === this.budgetGen)
        batch(() => {
          this.budgetError = this.errMsg(err);
          this.budgetLoading = false;
        });
    } finally {
      cancelAnimationFrame(frame);
    }
  }

  async setBudgetAsOfDate(date: IsoDate): Promise<void> {
    const trimmed = date.trim();
    if (!isValidPersistedIsoDate(trimmed)) return;
    if (
      this.budgetOverview !== null &&
      this.budgetOverview.asOfDate === trimmed &&
      this.budgetOverview.snapshotVersion >= this.snapshotVersion
    ) {
      this.budgetGen++;
      this.budgetPending = null;
      this.budgetAsOfDate = trimmed;
      this.budgetLoadedAsOf = trimmed;
      this.budgetError = null;
      this.budgetLoading = false;
      this.budgetStale = false;
      return;
    }
    this.markBudgetStale();
    this.budgetAsOfDate = trimmed;
    if (this.activePage === 'budgets') {
      await this.refreshBudgetOverview();
    }
  }

  async openNewProjectInBudgets(): Promise<void> {
    const workspace = this.workspaceEpoch;
    await this.navigate('budgets');
    if (this.workspaceEpoch === workspace && this.activePage === 'budgets' && this.budgetOverview)
      this.budgetDialog.set({ kind: 'project' });
  }

  async reviewBudgetEnvelope(env: BudgetEnvelopeEvaluationDto, date: IsoDate) {
    await this.setBudgetAsOfDate(date);
    this.selectedBudgetProject = env.project;
    this.selectedBudgetCurrency = env.currency;
    this.openBudgetEnvelope = env.id;
    await this.navigate('budgets');
  }

  getBudgetAllocations(filter?: BudgetAllocationFilterDto | null): Promise<BudgetAllocationDto[]> {
    return this.api.getBudgetAllocations(filter);
  }

  upsertProject(input: RawProjectDto, successMessage?: string): Promise<boolean> {
    const cleanInput: RawProjectDto = {
      name: input.name.trim(),
      status: input.status,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
      description: input.description ?? null,
    };
    const existed = this.catalog.projects.some((p) => p.name === cleanInput.name);
    return this.runMutation(
      () => this.api.upsertProject(cleanInput),
      'success',
      () =>
        successMessage ??
        (existed
          ? t('Updated project {0}', cleanInput.name)
          : t('Created project {0}', cleanInput.name)),
      t('Project was saved, but view refresh failed'),
    );
  }

  upsertProjectWithCaps(
    input: UpsertProjectWithCapsInputDto,
    successMessage?: string,
  ): Promise<boolean> {
    const cleanName = input.project.name.trim();
    const cleanInput: UpsertProjectWithCapsInputDto = {
      project: {
        name: cleanName,
        status: input.project.status,
        startDate: input.project.startDate ?? null,
        endDate: input.project.endDate ?? null,
        description: input.project.description ?? null,
      },
      caps: input.caps.map((c) => ({
        project: c.project.trim(),
        currency: c.currency.trim().toUpperCase(),
        target: c.target,
      })),
    };
    const existed = this.catalog.projects.some((p) => p.name === cleanName);
    return this.runMutation(
      () => this.api.upsertProjectWithCaps(cleanInput),
      'success',
      () =>
        successMessage ??
        (existed ? t('Updated project {0}', cleanName) : t('Created project {0}', cleanName)),
      t('Project was saved, but view refresh failed'),
    );
  }

  closeProject(input: CloseProjectInputDto): Promise<boolean> {
    const cleanInput: CloseProjectInputDto = {
      name: input.name.trim(),
      status: input.status,
      endDate: input.endDate ?? null,
      closeDate: input.closeDate,
      sweepRemainingBalances: Boolean(input.sweepRemainingBalances),
    };
    return this.runMutation(
      () =>
        this.api.closeProject(
          cleanInput,
          this.mutationVersion(this.budgetOverview ?? this.summary),
        ),
      'success',
      () =>
        cleanInput.status === 'archived'
          ? t('Archived project {0}', cleanInput.name)
          : t('Completed project {0}', cleanInput.name),
      t('Project was closed, but view refresh failed'),
    );
  }

  reopenProject(
    project: Pick<ProjectBudgetSummaryDto, 'name' | 'startDate' | 'endDate' | 'description'>,
  ): Promise<boolean> {
    return this.upsertProject(
      {
        name: project.name,
        status: 'active',
        startDate: project.startDate ?? null,
        endDate: project.endDate ?? null,
        description: project.description ?? null,
      },
      t('Reopened project {0}', project.name),
    );
  }

  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    budgetStartDate?: IsoDate | null,
  ): Promise<boolean> {
    return this.runMutation(
      async () => {
        const version = this.mutationVersion(this.budgetOverview ?? this.summary);
        if (this.summary?.hasBudgetResolutions)
          await this.reviewBudgetChange(
            'accounts',
            { updates, startDate: budgetStartDate },
            version,
          );
        return this.api.setAccountsOnBudget(updates, budgetStartDate, version);
      },
      'success',
      () =>
        updates.length === 1
          ? t('Updated on-budget status for {0}', updates[0]!.name)
          : t('Updated {0} on-budget accounts', updates.length),
      t('On-budget accounts saved, but view refresh failed'),
    );
  }

  setBudgetStartDate(startDate: IsoDate | null): Promise<boolean> {
    const norm = startDate?.trim() || null;
    return this.runMutation(
      async () => {
        const version = this.mutationVersion(this.budgetOverview ?? this.summary);
        if (this.summary?.hasBudgetResolutions)
          await this.reviewBudgetChange('startDate', { startDate: norm }, version);
        return this.api.setBudgetStartDate(norm, version);
      },
      'success',
      () =>
        norm
          ? t('Budget start date set to {0}', norm)
          : t('Cleared budget start date (all history)'),
      t('Budget start date saved, but view refresh failed'),
    );
  }

  upsertBudgetEnvelope(
    input: UpsertBudgetEnvelopeInput,
    successMessage?: string,
  ): Promise<boolean> {
    const isUpdate = Boolean(input.id && input.id > 0);
    const archived = Boolean(input.archived);
    const archivedAt = archived
      ? (input.archivedAt ?? this.budgetOverview?.asOfDate ?? this.budgetAsOfDate)
      : null;
    const cleanInput: UpsertBudgetEnvelopeInput = {
      id: isUpdate ? input.id! : null,
      name: input.name.trim(),
      project: input.project ?? null,
      currency: input.currency.trim().toUpperCase(),
      categories: [...input.categories],
      matchAllOutflows: Boolean(input.matchAllOutflows),
      cadence:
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
            },
      target: input.target,
      ...(input.autoAllocateRules?.length
        ? {
            autoAllocateRules: input.autoAllocateRules.map(({ from, target }) => ({
              from,
              target,
            })),
          }
        : {}),
      archived,
      ...(archivedAt !== null ? { archivedAt } : {}),
    };
    return this.runMutation(
      async () => {
        const version = this.mutationVersion(this.budgetOverview ?? this.summary);
        if (this.summary?.hasBudgetResolutions)
          await this.reviewBudgetChange('envelope', { envelope: cleanInput }, version);
        return this.api.upsertBudgetEnvelope(cleanInput, version);
      },
      'success',
      () =>
        successMessage ??
        (isUpdate
          ? t('Updated envelope {0}', cleanInput.name)
          : t('Created envelope {0}', cleanInput.name)),
      t('Budget envelope saved, but view refresh failed'),
    );
  }

  deleteBudgetEnvelope(id: EntityId, name?: string): Promise<boolean> {
    return this.runMutation(
      () =>
        this.api.deleteBudgetEnvelope(
          id,
          this.mutationVersion(this.budgetOverview ?? this.summary),
        ),
      'info',
      () => (name ? t('Deleted envelope {0}', name) : t('Deleted budget envelope')),
      t('Budget envelope deleted, but view refresh failed'),
    );
  }

  archiveBudgetEnvelope(
    env: Pick<
      BudgetEnvelopeEvaluationDto,
      | 'id'
      | 'name'
      | 'project'
      | 'currency'
      | 'categories'
      | 'matchAllOutflows'
      | 'cadence'
      | 'autoAllocateRules'
      | 'target'
      | 'archivedAt'
    >,
    archived = true,
  ): Promise<boolean> {
    const defaultArchiveDate = this.budgetOverview?.asOfDate ?? this.budgetAsOfDate;
    return this.upsertBudgetEnvelope(
      {
        id: env.id,
        name: env.name,
        project: env.project,
        currency: env.currency,
        categories: [...env.categories],
        matchAllOutflows: env.matchAllOutflows,
        cadence: env.cadence,
        target: env.target,
        autoAllocateRules: env.autoAllocateRules,
        archived,
        archivedAt: archived ? (env.archivedAt ?? defaultArchiveDate) : null,
      },
      archived ? t('Archived envelope {0}', env.name) : t('Unarchived envelope {0}', env.name),
    );
  }

  upsertProjectBudgetCap(input: ProjectBudgetCapDto): Promise<boolean> {
    const cleanInput: ProjectBudgetCapDto = {
      project: input.project.trim(),
      currency: input.currency.trim().toUpperCase(),
      target: input.target,
    };
    return this.runMutation(
      () => this.api.upsertProjectBudgetCap(cleanInput),
      'success',
      () => t('Saved {0} cap for {1}', cleanInput.currency, cleanInput.project),
      t('Project budget cap saved, but view refresh failed'),
    );
  }

  deleteProjectBudgetCap(project: string, currency: string): Promise<boolean> {
    return this.runMutation(
      () => this.api.deleteProjectBudgetCap(project, currency),
      'info',
      () => t('Removed {0} cap for {1}', currency, project),
      t('Project budget cap removed, but view refresh failed'),
    );
  }

  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    successMessage?: string,
  ): Promise<boolean> {
    const isUpdate = Boolean(input.id && input.id > 0);
    const cleanInput: UpsertBudgetAllocationInput = {
      id: isUpdate ? input.id! : null,
      date: input.date,
      currency: input.currency.trim().toUpperCase(),
      fromEnvelope: input.fromEnvelope ?? null,
      toEnvelope: input.toEnvelope ?? null,
      amount: input.amount,
      memo: input.memo ?? null,
    };
    return this.runMutation(
      () =>
        this.api.upsertBudgetAllocation(
          cleanInput,
          this.mutationVersion(this.budgetOverview ?? this.summary),
        ),
      'success',
      () =>
        successMessage ??
        (isUpdate ? t('Budget allocation updated') : t('Budget allocation recorded')),
      t('Budget allocation saved, but view refresh failed'),
    );
  }

  deleteBudgetAllocation(id: EntityId): Promise<boolean> {
    return this.runMutation(
      () =>
        this.api.deleteBudgetAllocation(
          id,
          this.mutationVersion(this.budgetOverview ?? this.summary),
        ),
      'info',
      () => t('Budget allocation deleted'),
      t('Budget allocation deleted, but view refresh failed'),
    );
  }

  createBudgetAllocationsBatch(
    allocations: UpsertBudgetAllocationInput[],
    description?: string | null,
  ): Promise<boolean> {
    const cleanAllocations: UpsertBudgetAllocationInput[] = allocations.map((a) => ({
      id: null,
      date: a.date,
      currency: a.currency.trim().toUpperCase(),
      fromEnvelope: a.fromEnvelope ?? null,
      toEnvelope: a.toEnvelope ?? null,
      amount: a.amount,
      memo: a.memo ?? null,
    }));
    return this.runMutation(
      () =>
        this.api.createBudgetAllocationsBatch(
          {
            allocations: cleanAllocations,
            description: description ?? null,
          },
          this.mutationVersion(this.budgetOverview ?? this.summary),
        ),
      'success',
      (res) =>
        description ??
        (res.entityIds.length === 1
          ? t('Budget allocation recorded')
          : t('{0} budget allocations recorded', res.entityIds.length)),
      t('Budget allocations saved, but view refresh failed'),
    );
  }

  async drillBudgetEnvelopeToTransactions(env: BudgetEnvelopeEvaluationDto): Promise<void> {
    if (env.periodActivityTxIds.length === 0) return;
    const loadedAsOf = this.budgetOverview?.asOfDate ?? this.budgetAsOfDate;
    const effectiveTo = env.periodEnd && env.periodEnd < loadedAsOf ? env.periodEnd : loadedAsOf;
    const accountPrefix =
      !env.matchAllOutflows && env.categories.length === 1 ? env.categories[0]! : null;
    await this.drillToTransactions(
      {
        ...EMPTY_REGISTER_FILTER,
        project: env.project ?? null,
        accountPrefix,
        dateFrom: env.periodStart ?? null,
        dateTo: effectiveTo,
        txIds: [...env.periodActivityTxIds],
      },
      effectiveTo,
    );
  }

  async drillUnbudgetedToTransactions(
    item: UnbudgetedOutflowItemDto,
    asOfDate: IsoDate,
  ): Promise<void> {
    if (item.txIds.length === 0) return;
    await this.drillToTransactions(
      {
        ...EMPTY_REGISTER_FILTER,
        project: item.project ?? null,
        accountPrefix: item.account,
        dateFrom: null,
        dateTo: asOfDate,
        txIds: [...item.txIds],
      },
      asOfDate,
    );
  }

  private errMsg(err: unknown): string {
    if (err instanceof Error) return systemLabel(err.message);
    return systemLabel(String(err));
  }
}

export const ledger = new LedgerStore();
