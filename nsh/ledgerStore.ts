import * as budget from './api/budgetInput';
import type { BudgetDialog, BudgetSource, OpenBudgetDialog } from './budgets/types';
import { clearAmountCache } from './lib/ledger/currency';
import { batch, computed, signal, setColorScheme } from 'nsh';
import { createNavStack } from 'nsh/base';
import { PageScope, readScroll, restoreScroll, LoadingFrame } from './runtime';
import { writePreference, THEME_KEY, REGISTER_VIEW_STORAGE_KEY } from './lib/preferences';
import { createNativeLedgerClient, type LedgerApi } from './api/nativeClient';
import { t, systemLabel } from './i18n';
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
  type BudgetImpact,
  type BudgetOverviewDto,
  type BudgetPreview,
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
  type MutationResultDto,
  type NetWorthAnalyticsDto,
  type NetWorthGroupBy,
  type OverviewDto,
  type ProjectBudgetCapDto,
  type PreviewCloseProjectInputDto,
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
  type RegisterWindowResponse,
  type ResolutionFilter,
  type ResolutionRequest,
  type SyncFxRatesResultDto,
  type TransactionDto,
  type UnbudgetedOutflowItemDto,
  type UpsertBudgetAllocationInput,
  type UpsertBudgetEnvelopeInput,
  type UpsertProjectWithCapsInputDto,
  type UpsertTransactionInput,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from './api/types';
import { clampFilterToMonth } from './register/registerLayout';
import { currentMonthIso, isValidIsoDate, monthDateRange, todayIso } from './lib/date';
import { detectKnownOwners, getRowDate, OWNER_TAB_ALL } from './lib/ledger/account';
import { isValidPersistedIsoDate } from './lib/ledger/budget';
import { draftRefund, buildTransactionInput } from './lib/ledger/links';

export { REGISTER_VIEW_STORAGE_KEY };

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
  | { kind: 'balance'; seq: number; sourceVersion?: number; defaultAccount: string | null }
  | { kind: 'posting-actions'; seq: number; transaction: TransactionDto }
  | {
      kind: 'installment' | 'repeat';
      seq: number;
      transaction: TransactionDto;
      source?: TransactionSource;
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

interface PastedSlipFeedback {
  id: EntityId | null;
  date: IsoDate;
  mutationKind: 'create' | 'update';
}

export type RegisterViewMode = 'books' | 'days';

const PAGE_SIZE = 200;
const WINDOW_PAGES = 600 / PAGE_SIZE;
type RowRange = { start: number; end: number };

function registerWindow(range: RowRange | null, selected: number) {
  // Keep the visible chunks contiguous. A distant selection comes separately by ID.
  const cursor = Math.floor(selected / PAGE_SIZE);
  let first = range ? Math.floor(range.start / PAGE_SIZE) : cursor;
  let last = range ? Math.floor(range.end / PAGE_SIZE) : cursor;
  if (Math.max(last, cursor) - Math.min(first, cursor) < WINDOW_PAGES) {
    first = Math.min(first, cursor);
    last = Math.max(last, cursor);
  }
  return { offset: first * PAGE_SIZE, limit: Math.min(WINDOW_PAGES, last - first + 1) * PAGE_SIZE };
}

function clampRange(range: RowRange | null, total: number) {
  if (!range || !total) return null;
  return { start: Math.min(range.start, total - 1), end: Math.min(range.end, total - 1) };
}

function registerId(row?: RegisterRowDto) {
  return row?.transaction?.id ?? row?.balanceAssertion?.id;
}

// A separately returned selection can occupy the very first slot of an unloaded chunk.
function chunkLoaded(rows: Map<number, RegisterRowDto>, offset: number, total: number) {
  return rows.has(offset) && rows.has(Math.min(offset + PAGE_SIZE, total) - 1);
}

const EMPTY_OWNER_EMOJIS: Readonly<Record<string, string>> = {};
// Normalize editable fields before previewing or saving a change.
function cleanProject(input: RawProjectDto) {
  return { ...budget.project(input), name: input.name.trim() };
}

function cleanCap({ project, currency, target }: ProjectBudgetCapDto) {
  return { project: project.trim(), currency: currency.trim().toUpperCase(), target };
}

function cleanAllocation(input: UpsertBudgetAllocationInput, id: EntityId | null) {
  return { ...budget.allocation(input), id, currency: input.currency.trim().toUpperCase() };
}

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
  // A fresh workspace owns a fresh stack. History stores the ID, never native state.
  budgetStack = createNavStack<'register' | EntityId>(['register']);

  get openBudgetEnvelope(): EntityId | null {
    const route = this.budgetStack.routes()[1];
    return typeof route === 'number' ? route : null;
  }

  set openBudgetEnvelope(id: EntityId | null) {
    if (this.openBudgetEnvelope === id) return;
    this.budgetStack.setRoutes(id === null ? ['register'] : ['register', id]);
  }

  asOfDate: IsoDate = todayIso();

  // Filter updates replace the entire value. History can share even large txIds arrays.
  filter: Readonly<RegisterFilter> = { ...EMPTY_REGISTER_FILTER, dateTo: todayIso() };
  protected options: RegisterFilterOptions | null = null;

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

  protected failedDraftChunkPageKey: string | null = null;
  protected pendingHealthEvent: { gen: number; health: WorkspaceHealthDto } | null = null;
  protected budgetStale: boolean = true;

  budgetImpact: BudgetPreview | null = null;

  constructor(reactive = true) {
    if (!reactive) return;
    for (const [name, initial] of Object.entries(this)) {
      const value = signal(initial);
      Object.defineProperty(this, name, { get: value, set: value.set });
    }
  }
}

/** One ledger per window. */
export class LedgerStore extends LedgerState {
  private client?: LedgerApi;

  get api(): LedgerApi {
    return (this.client ??= createNativeLedgerClient());
  }

  constructor(override?: LedgerApi) {
    super();
    this.client = override;
  }

  private readonly workspaceGeneration = signal(0);

  get workspaceEpoch() {
    return this.workspaceGeneration();
  }

  get ownerMode() {
    return this.summary?.ownerMode ?? false;
  }

  get ownerEmojis() {
    return (this.ownerMode ? this.summary?.ownerEmojis : undefined) ?? EMPTY_OWNER_EMOJIS;
  }

  private readonly computeKnownOwners = computed(() => {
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

  get effectiveCutoff(): IsoDate | null {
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

  private readonly computePeriodAccounts = computed(() => {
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

  private readonly computeFilterCatalog = computed(() => {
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

  get globalQueryFilter(): RegisterFilter {
    return { ...this.filter, dateTo: this.filter.dateTo ?? this.registerCutoff };
  }

  async refreshCatalog(full: boolean) {
    const gen = ++this.catalogGen;
    const version = this.snapshotVersion;
    const filter = { ...this.filter };
    const asOfDate = this.effectiveCutoff;
    const options = !!(this.hasActiveFilter || asOfDate || filter.tagScope !== 'effective');
    const autocomplete = full || this.catalogStale;
    if (!options && !autocomplete) {
      this.options = null;
      return;
    }
    const result = await this.api.readCatalog({
      filter,
      asOfDate,
      includeFilterOptions: options,
      includeAutocompleteCatalog: autocomplete,
    });
    if (gen !== this.catalogGen || version !== this.snapshotVersion) return;
    if (result.snapshotVersion !== version) throw Error('STALE_SNAPSHOT Refresh catalog');
    const { autocompleteCatalog: catalog, filterOptions: choices } = result;
    if ((autocomplete && !catalog) || (options && !choices))
      throw Error('Incomplete catalog response');
    batch(() => {
      if (catalog) {
        this.catalog = catalog;
        this.catalogStale = false;
      }
      this.options = choices ?? null;
    });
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

  private toastTimers = new Set<ReturnType<typeof setTimeout>>();
  private nextToastId = 1;
  private nextModalSeq = 1;

  private previewGen = 0;
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingGuardedAction: (() => void) | null = null;
  private dayNavInFlight = false;
  private draftPageResolvingKey: string | null = null;
  private pastedHighlightTimer: ReturnType<typeof setTimeout> | null = null;

  private inflightPages = new Map<string, Promise<RegisterPageResponse>>();
  private archiveMonthInflight = new Map<string, Promise<RegisterPageResponse>>();

  private unsubEvents: (() => void) | null = null;

  private gitBackupGen = 0;
  private appliedGitStatusVersion = 0;

  // These only suppress duplicate watcher and mutation notifications. View
  // caches always use their own response version, never this event cursor.
  private handledSnapshot = 0;
  private refreshTarget = 0;
  private suppressSnapshotEvents = false;
  private suppressedSnapshotVersion = 0;

  /** Last visible register row window reported by VirtualRegister / ensureRangeLoaded */
  private visibleRange: RowRange | null = null;
  /** Last visible open-month row window reported by VirtualRegister / ensureArchiveMonthRangeLoaded */
  private archiveMonthVisibleRange: RowRange | null = null;
  /** Durable scroll-to-row-0 request set by filter/sort resets so background refreshes never swallow it */
  private pendingScrollReset = false;

  // Inactive views are fetched on demand when re-entered.
  private catalogStale = true;
  private flatRegisterStale = true;
  archiveIndexStale = true;
  overviewStale = false;
  accountTreeStale = true;

  // Monotonic async request & validity generation counters (P1.5, P2)
  private summaryGen = 0;
  healthGen = 0;
  private analyticsGen = 0;
  private overviewGen = 0;
  private treeGen = 0;
  private catalogGen = 0;
  private registerGen = 0;
  private archiveIndexGen = 0;
  private archiveMonthGen = 0;
  refreshErrGen = 0;
  private budgetGen = 0;

  private readonly registerFrame = new LoadingFrame();
  private readonly analyticsFrame = new LoadingFrame();
  private readonly budgetsFrame = new LoadingFrame();

  private budgetLoadedVersion = 0;
  private budgetLoadedAsOf: IsoDate | null = null;
  readonly budgetDialog = signal<OpenBudgetDialog | null>(null);

  captureSource(snapshot: BudgetOverviewDto): BudgetSource {
    return {
      snapshot,
      sourceVersion: snapshot.snapshotVersion,
      workspaceEpoch: this.workspaceEpoch,
    };
  }

  openDialog(dialog: BudgetDialog, source?: BudgetSource) {
    const snapshot = this.budgetOverview;
    if (!snapshot) return;
    this.budgetDialog.set({ ...dialog, source: source ?? this.captureSource(snapshot) });
  }

  sourceChanged({ snapshot, sourceVersion, workspaceEpoch }: BudgetSource) {
    return (
      this.switchingWorkspace ||
      workspaceEpoch !== this.workspaceEpoch ||
      sourceVersion !== this.summary?.snapshotVersion ||
      sourceVersion !== this.budgetOverview?.snapshotVersion ||
      snapshot.asOfDate !== this.budgetAsOfDate ||
      snapshot.asOfDate !== this.budgetOverview.asOfDate
    );
  }

  conflictMessage() {
    return t('The budget changed. Reopen this dialog to review the latest values.');
  }

  // Always check the snapshot the dialog opened on, even after a refresh.
  private checkedSourceVersion(source: BudgetSource) {
    if (this.sourceChanged(source) || this.budgetSnapshotStale)
      throw Error('STALE_SNAPSHOT ' + this.conflictMessage());
    return source.sourceVersion;
  }

  get budgetModalOpen() {
    return this.budgetDialog() !== null;
  }

  get health(): WorkspaceHealthDto | null {
    return this.summary?.health ?? this.pendingHealthEvent?.health ?? null;
  }

  get isMutationsLocked() {
    return Boolean(this.health?.mutationsLocked || this.gitBackup?.mutationsLocked);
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

  private readonly computeActiveArchiveYearMonths = computed(() => {
    if (!this.archiveIndex || this.activeArchiveYear === null) return [];
    return this.archiveIndex.months.filter((m) => m.year === this.activeArchiveYear);
  });

  get activeArchiveYearMonths(): RegisterMonthBucketDto[] {
    return this.computeActiveArchiveYearMonths();
  }

  // A visible draft may be the only entry in its year, until it is saved.
  private get draftArchiveYear() {
    const date = this.activeDraftDate;
    return date && !this.hasSliceFilter && !this.isDraftDateOutOfRegisterSpan(date)
      ? Number(date.slice(0, 4))
      : null;
  }

  private readonly computeArchiveYearsForPager = computed(() => {
    const base = this.archiveIndex?.years ?? [];
    const draft = this.isBookshelfActive ? this.draftArchiveYear : null;
    if (draft === null || !Number.isInteger(draft) || base.includes(draft)) return base;
    return [...base, draft].sort((a, b) => (this.sortDirection === 'asc' ? a - b : b - a));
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

  applyTheme(theme: 'dark' | 'light' = this.theme): void {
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
    const timer = setTimeout(() => {
      this.toastTimers.delete(timer);
      this.toasts = this.toasts.filter((t) => t.id !== id);
    }, 4200);
    this.toastTimers.add(timer);
  }

  dismissToast(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  dismissRefreshError(): void {
    this.refreshErrGen++;
    this.refreshError = null;
  }

  setRefreshErrorGuarded(errGen: number, message: string): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.refreshError = message;
    }
  }

  clearRefreshErrorGuarded(errGen: number): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.refreshError = null;
    }
  }

  get snapshotVersion() {
    return this.summary?.snapshotVersion ?? 0;
  }

  private lifecycle = 0;

  captureSession() {
    const life = this.lifecycle;
    return () => this.lifecycle === life;
  }

  async init(): Promise<void> {
    const life = ++this.lifecycle;
    this.unsubEvents?.();
    this.unsubEvents = null;
    this.loading = true;
    const epoch = this.workspaceEpoch;
    this.appliedGitStatusVersion = 0;
    this.gitBackup = null;
    const errGen = ++this.refreshErrGen;
    try {
      const unsubscribe = await this.api.subscribeEvents({
        onSnapshotPublished: (evt) => {
          if (life !== this.lifecycle || epoch !== this.workspaceEpoch) return;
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
          if (life !== this.lifecycle || epoch !== this.workspaceEpoch) return;
          this.publishHealth(health);
        },
        onGitBackupStatusChanged: (status) => {
          if (life !== this.lifecycle || epoch !== this.workspaceEpoch) return;
          if (this.applyGitBackupStatus(status, true)) {
            this.gitBackupGen++;
          }
        },
      });
      if (life !== this.lifecycle) {
        unsubscribe();
        return;
      }
      this.unsubEvents = unsubscribe;
      // Pass errGen so initial read failures are NOT discarded by double-incrementing refreshErrGen (P2)
      await Promise.all([this.refreshAll(errGen), this.loadInitialGitBackupStatus()]);
    } catch (err) {
      if (life !== this.lifecycle) return;
      const msg = this.errMsg(err);
      this.setRefreshErrorGuarded(errGen, t('Failed to load workspace: {0}', msg));
      this.pushToast('error', t('Failed to load workspace: {0}', msg));
    } finally {
      if (life === this.lifecycle) this.loading = false;
    }
  }

  destroy(): void {
    this.lifecycle++;
    this.unsubEvents?.();
    this.unsubEvents = null;
    // Keep generations monotone even when a new workspace starts at version one.
    this.summaryGen++;
    this.healthGen++;
    this.gitBackupGen++;
    this.refreshTarget = 0;
    this.handledSnapshot = 0;

    this.refreshErrGen++;
    for (const timer of this.toastTimers) clearTimeout(timer);
    this.toastTimers.clear();
    this.toasts = [];

    this.previous = null;
    this.returning.set(null);
    this.accountTreeSearch = '';

    this.registerFrame.cancel();
    this.analyticsFrame.cancel();
    this.budgetsFrame.cancel();
    this.archiveIndexGen++;
    this.archiveMonthGen++;
    this.markFlatRegisterStaleAndRelease();
    this.archiveMonthInflight.clear();
    this.archiveIndexStale = true;
    this.archiveMonthVisibleRange = null;
    this.pendingScrollReset = false;
    this.dayNavInFlight = false;

    this.overviewGen++;
    this.treeGen++;
    this.catalogGen++;
    this.catalogStale = true;
    this.overviewStale = this.accountTreeStale = true;
    this.ratesVisible = false;

    this.markAllAnalyticsStale();
    this.markBudgetStale();
    this.budgetDialog.set(null);
    this.budgetLoadedVersion = 0;
    this.budgetLoadedAsOf = null;

    this.finishBudgetImpact(false);
    this.previewGen++;
    this.cancelDraftPreviewTimer();
    this.pendingGuardedAction = null;
    this.draftPageResolvingKey = null;
    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = null;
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
      if (!chunkLoaded(this.registerRows, probe, this.registerTotalCount)) return false;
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

  get currentDraftChunkScopeKey(): string {
    return `${this.registerGen}:${this.registerPage}`;
  }

  canDateExistInUnloadedCurrentPage(date: IsoDate): boolean {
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

  private registerQuery() {
    const epoch = this.workspaceEpoch;
    const key = this.filter;
    const filter = this.globalQueryFilter;
    const sortDirection = this.sortDirection;
    return {
      filter,
      sortDirection,
      current: () =>
        epoch === this.workspaceEpoch &&
        key === this.filter &&
        sortDirection === this.sortDirection &&
        filter.dateTo === (key.dateTo ?? this.registerCutoff),
    };
  }

  private rememberRows(
    rows: Iterable<RegisterRowDto>,
    sourceVersion: number,
    workspaceEpoch: number,
  ) {
    if (!Number.isSafeInteger(sourceVersion)) return;
    for (const { transaction } of rows) {
      if (transaction)
        this.transactionSources.set(transaction, {
          workspaceEpoch,
          entityId: transaction.id,
          sourceVersion,
        });
    }
  }

  async readRegisterPage(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    const epoch = this.workspaceEpoch;
    const page = await this.api.queryRegister(request);
    this.rememberRows(page.rows, page.snapshotVersion, epoch);
    return page;
  }

  private windowRows(page: RegisterPageResponse, selected?: RegisterWindowResponse['selected']) {
    const rows = new Map<number, RegisterRowDto>();
    page.rows.forEach((row, i) => rows.set(page.offset + i, row));
    if (selected && !rows.has(selected.index)) rows.set(selected.index, selected.row);
    this.rememberRows(rows.values(), page.snapshotVersion, this.workspaceEpoch);
    return rows;
  }

  private publishRegisterPage(
    page: RegisterPageResponse,
    selected?: RegisterWindowResponse['selected'],
  ) {
    this.registerRows = this.windowRows(page, selected);
    this.registerTotalCount = page.totalCount;
    this.registerFinalBalance = page.finalBalance;
    this.registerAccountStats = page.accountStats;
    this.registerLoadedVersion = page.snapshotVersion;
    this.flatRegisterStale = false;
  }

  loadPageChunksQuietly(start: number, end: number) {
    return this.loadChunks(start, end, null, 'quiet');
  }

  // Draft previews, day navigation and scrolling can ask for the same page
  // concurrently. They share the read, but handle failure differently.
  private async loadChunks(
    start: number,
    end: number,
    month: string | null,
    mode: 'quiet' | 'visible' | 'explicit',
  ): Promise<boolean> {
    const total = month ? this.archiveMonthTotalCount : this.registerTotalCount;
    if (!total || end < start) return true;
    const generation = () => (month ? this.archiveMonthGen : this.registerGen);
    const gen = generation();
    const errGen = this.refreshErrGen;
    const scopeKey = mode === 'quiet' && !month ? this.currentDraftChunkScopeKey : null;
    const query = this.registerQuery();
    const filter = month ? clampFilterToMonth(query.filter, month) : query.filter;
    const inflight = month ? this.archiveMonthInflight : this.inflightPages;
    const first = Math.max(0, Math.floor(start / PAGE_SIZE));
    const last = Math.min(
      // Only virtualizer callbacks are limited to one window.
      mode === 'visible' ? first + WINDOW_PAGES - 1 : Infinity,
      Math.floor((total - 1) / PAGE_SIZE),
      Math.floor(end / PAGE_SIZE),
    );

    for (let page = first; page <= last; page++) {
      const offset = page * PAGE_SIZE;
      const rows = month ? this.archiveMonthRows : this.registerRows;
      if (chunkLoaded(rows, offset, total)) continue;
      const key = `${gen}:${page}`;
      let request = inflight.get(key);
      if (!request) {
        request = this.readRegisterPage({
          filter,
          offset,
          limit: PAGE_SIZE,
          sortDirection: query.sortDirection,
        }).finally(() => {
          if (inflight.get(key) === request) inflight.delete(key);
        });
        inflight.set(key, request);
      }

      let errorGeneration = gen;
      try {
        const result = await request;
        if (gen !== generation() || !query.current() || (month && this.openArchiveMonth !== month))
          return false;
        const version = month ? this.archiveMonthLoadedVersion : this.registerLoadedVersion;
        if (result.snapshotVersion !== version) {
          if (mode === 'quiet') continue;
          const refresh = month
            ? this.refreshArchiveState()
            : this.reloadRegisterPreservingWindow();
          errorGeneration = generation();
          await refresh;
          return false;
        }
        // Another page may have arrived while this request was outstanding.
        const next = new Map(month ? this.archiveMonthRows : this.registerRows);
        result.rows.forEach((row, index) => next.set(result.offset + index, row));
        batch(() => {
          if (month) {
            this.archiveMonthRows = next;
            this.archiveMonthTotalCount = result.totalCount;
          } else {
            this.registerRows = next;
            this.registerTotalCount = result.totalCount;
          }
        });
      } catch (err) {
        if (mode === 'quiet') {
          if (scopeKey !== null && gen === this.registerGen)
            this.failedDraftChunkPageKey = scopeKey;
          return false;
        }
        if (!query.current() || errorGeneration !== generation()) return false;
        if (mode === 'explicit') throw err;
        const message = month
          ? 'Failed to load month page: {0}'
          : 'Failed to load register page: {0}';
        this.setRefreshErrorGuarded(errGen, t(message, this.errMsg(err)));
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

  syncDraftPreviewForCurrentState(date: IsoDate): void {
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
      this.draftDatePreview = {
        ...pending,
        loading: false,
        error: this.errMsg(err),
      };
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
      !this.openArchiveMonth &&
      this.activeArchiveYear !== null &&
      !this.archiveIndex.years.includes(this.activeArchiveYear)
    ) {
      this.activeArchiveYear = this.archiveIndex.years[0] ?? null;
    }
  }

  markJustPasted(feedback: PastedSlipFeedback) {
    this.lastPastedTx = feedback;
    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = setTimeout(() => {
      this.pastedHighlightTimer = null;
      this.lastPastedTx = null;
    }, 760);
  }

  applyMutationSummary(nextSummary: WorkspaceSummaryDto, startedHealthGen: number): void {
    const latestKnownVersion = Math.max(
      this.summary?.snapshotVersion ?? 0,
      this.registerLoadedVersion,
    );
    if (nextSummary.snapshotVersion < latestKnownVersion) {
      return; // Never let a delayed mutation reply revert a newer snapshot summary or write lock
    }
    this.publishSummary(nextSummary, startedHealthGen);
  }

  private publishHealth(health: WorkspaceHealthDto) {
    batch(() => {
      this.pendingHealthEvent = { gen: ++this.healthGen, health };
      if (this.summary) this.summary = { ...this.summary, health };
    });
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
      if (summary.snapshotVersion !== this.summary?.snapshotVersion) clearAmountCache();
      this.summary = health === summary.health ? summary : { ...summary, health };
      // Off-register receipts don't observe registerRows. Invalidate both
      // completed and debounced reads as soon as their snapshot is superseded.
      const preview = this.draftDatePreview;
      if (preview && preview.snapshotVersion !== this.snapshotVersion)
        this.syncDraftPreviewForCurrentState(preview.date);
    });
  }

  requestRefreshForVersion(version: number | undefined, prefix: string): void {
    if (typeof version === 'number' && version > 0) {
      const covered = Math.max(this.handledSnapshot, this.refreshTarget);
      if (version <= covered) {
        return;
      }
    }
    void this.refreshAllSafe(prefix, version);
  }

  async refreshAllSafe(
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

  private reportScope() {
    return { asOfDate: this.effectiveAsOfDate, filter: this.globalQueryFilter };
  }

  private overviewRequest(scope = this.reportScope()) {
    const rangeMonths = this.dashboardRangeMonths;
    return {
      ...scope,
      month: currentMonthIso(scope.asOfDate),
      rangeMonths,
    };
  }

  async refreshAll(passedErrGen?: number, targetVersion?: number): Promise<void> {
    const epoch = this.workspaceEpoch;
    const errGen = passedErrGen ?? ++this.refreshErrGen;
    const sumGen = ++this.summaryGen;
    const hGen = this.healthGen;
    this.refreshTarget = targetVersion ?? 0;
    try {
      const summary = await this.api.getWorkspaceSummary().catch(async (error) => {
        if (epoch === this.workspaceEpoch && sumGen === this.summaryGen) {
          const health = await this.api.getWorkspaceHealth().catch(() => null);
          if (health && sumGen === this.summaryGen && hGen === this.healthGen)
            this.publishHealth(health);
        }
        throw error;
      });
      if (
        epoch !== this.workspaceEpoch ||
        sumGen !== this.summaryGen ||
        summary.snapshotVersion < this.snapshotVersion
      )
        return;
      this.refreshTarget = summary.snapshotVersion;
      this.publishSummary(summary, hGen);
      this.markAllAnalyticsStale();
      this.markBudgetStale();
      this.invalidate(true);
      const reads = await Promise.allSettled(this.viewReads(true, true));
      if (epoch !== this.workspaceEpoch || sumGen !== this.summaryGen) return;
      for (const result of reads) if (result.status === 'rejected') throw result.reason;
      this.handledSnapshot = summary.snapshotVersion;
      this.clearRefreshErrorGuarded(errGen);
    } finally {
      if (sumGen === this.summaryGen) this.refreshTarget = 0;
    }
  }

  async refreshRegisterViews(preserve: boolean) {
    const { current } = this.registerQuery();
    const version = this.summary?.snapshotVersion;
    if (this.needsArchiveIndex) {
      if (!(await this.refreshArchiveState(preserve, version)) || !current()) return false;
    } else this.archiveIndexStale = true;
    if (this.needsFlatRegister)
      return preserve
        ? this.reloadRegisterPreservingWindow(version)
        : this.reloadRegisterFromStart(true, version);
    this.markFlatRegisterStaleAndRelease();
    return true;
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

  async refreshFilteredViews(errorPrefix: string, preserveWindow = false): Promise<void> {
    if (!preserveWindow) {
      this.selectedRowIndex = 0;
      this.archiveMonthSelectedIndex = 0;
      this.manualBooksOverride = false;
    }
    const errGen = ++this.refreshErrGen;
    this.invalidate(false);
    this.cancelAnalytics();
    try {
      await Promise.all(this.viewReads(false, preserveWindow));
      this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, `${errorPrefix}: ${this.errMsg(err)}`);
    }
  }

  private viewReads(full: boolean, preserveWindow: boolean) {
    return [
      this.refreshCatalog(full),
      this.readActiveDashboard(),
      this.refreshRegisterViews(preserveWindow),
      this.refreshActiveAnalytics(),
      full && this.activePage === 'budgets' ? this.refreshBudgetOverview() : undefined,
    ];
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
    this.filter = this.boundedFilter(
      wasDefaultDateTo ? { ...this.filter, dateTo: this.defaultDateTo } : this.filter,
    );
    this.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(
      t('Failed to load workspace as of {0}', this.effectiveAsOfDate),
    );
  }

  private readonly analyticsLoadedKey = new Map<AnalyticsTab, string>();

  private analyticsPendingKey: string | null = null;

  clampAnalyticsActivityYear(): void {
    const maxYear = Number(this.effectiveAsOfDate.slice(0, 4));
    if (
      this.analyticsActivityYear !== null &&
      Number.isInteger(maxYear) &&
      this.analyticsActivityYear > maxYear
    ) {
      this.analyticsActivityYear = maxYear;
    }
  }

  boundedFilter(filter: RegisterFilter): RegisterFilter {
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

  async applyFilter(next: RegisterFilter): Promise<void> {
    this.filter = next;
    this.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(t('Failed to apply global filter'));
  }

  cancelAnalytics(): void {
    this.analyticsGen++;
    this.analyticsLoading = false;
    this.analyticsPendingKey = null;
  }

  markAllAnalyticsStale(): void {
    this.cancelAnalytics();
    this.analyticsLoadedKey.clear();
  }

  // Keep each report's arguments, read and destination together. Build the
  // cache key without issuing a read and defer publication until it is current.
  private readonly analyticsQuery = computed(() => {
    const tab = this.analyticsTab;
    const scope = this.reportScope();
    function report<P, T>(
      params: P,
      read: (request: P) => Promise<{ snapshotVersion: number; data: T }>,
      apply: (data: T) => void,
    ) {
      return {
        tab,
        params,
        async load() {
          const { data, snapshotVersion } = await read(params);
          return { version: snapshotVersion, publish: () => apply(data) };
        },
      };
    }
    switch (tab) {
      case 'cashflow':
        return report(
          {
            ...scope,
            rangeMonths: this.analyticsCashflowMonths,
            sankeyDepth: this.analyticsSankeyDepth,
          },
          (p) => this.api.readCashflow(p),
          (data) => (this.cashflowAnalytics = data),
        );
      case 'breakdown':
        return report(
          { ...scope, rootType: this.analyticsBreakdownRoot },
          (p) => this.api.readHierarchy(p),
          (data) => (this.hierarchyBreakdown = data),
        );
      case 'networth': {
        const group = this.analyticsNetWorthGroupBy;
        const groupBy = !this.ownerMode && group === 'owner' ? 'category' : group;
        return report(
          { ...scope, rangeMonths: this.analyticsNetWorthMonths, groupBy },
          (p) => this.api.readNetWorth(p),
          (data) => (this.netWorthAnalytics = data),
        );
      }
      case 'activity': {
        const year = Number(scope.asOfDate.slice(0, 4));
        return report(
          {
            ...scope,
            year: this.analyticsActivityYear ?? (Number.isInteger(year) ? year : null),
            dimension: this.analyticsActivityDimension,
            selectedProject: this.analyticsSelectedProject,
            upcomingMonths: this.analyticsUpcomingMonths,
          },
          (p) => this.api.readActivity(p),
          (data) => (this.activityAnalytics = data),
        );
      }
    }
  });

  private readonly analyticsKey = computed(() => {
    const { tab, params } = this.analyticsQuery();
    return JSON.stringify([this.workspaceEpoch, this.snapshotVersion, tab, params]);
  });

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
    const cancelLoading = this.analyticsFrame.schedule(() => {
      if (gen === this.analyticsGen) this.analyticsLoading = true;
    });
    try {
      const { version, publish } = await query.load();
      if (gen !== this.analyticsGen) return;
      if (key !== this.analyticsKey() || this.activePage !== 'analytics') {
        this.cancelAnalytics();
        return;
      }
      if (version !== this.snapshotVersion) throw Error('STALE_SNAPSHOT Refresh analytics');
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
      cancelLoading();
    }
  }

  invalidate(full: boolean) {
    if (full) this.catalogStale = true;
    this.accountTreeStale = this.overviewStale = true;
  }

  async setDashboardRangeMonths(months: 6 | 12 | 60): Promise<void> {
    if (this.dashboardRangeMonths === months) return;
    this.dashboardRangeMonths = months;
    await this.refreshDashboardOverview();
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
    }
  }

  // Navigation shares immutable filter and register values, never rows or component instances.
  private previous: ReturnType<LedgerStore['navigationState']> | null = null;

  private readonly returning = signal<ReturnType<LedgerStore['navigationState']> | null>(null);

  get restoring() {
    return this.returning() !== null;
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
      register: this.captureNavigation(),
    };
  }

  rememberView() {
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
        this.prepareRestore(target.register, sameQuery);
        this.filterResetSeq++;
        this.asOfDate = target.asOfDate;
        this.filter = target.filter;
        if (target.page === 'analytics') {
          this.analyticsTab = target.tab;
          this.analyticsActivityYear = target.activityYear;
        }
        if (target.page === 'budgets') this.openBudgetEnvelope = target.envelope;
        this.restoreNavigation(target.register);
        if (sameQuery) return this.showPage(target.page);
        this.activePage = target.page;
        return Promise.all([
          this.refreshFilteredViews(t('Failed to refresh view'), true),
          target.page === 'budgets' && this.ensureBudgetOverview(),
        ]);
      });
      if (this.returning() === target) await restoreScroll(target.page, target.scroll);
    } finally {
      if (this.returning() === target) this.returning.set(null);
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

  showPage(page: AppPage): Promise<void> {
    return batch(() => {
      const changed = this.activePage !== page;
      if (changed && this.activePage === 'analytics') {
        this.cancelAnalytics();
      }
      this.activePage = page;
      if (page === 'analytics') return this.refreshActiveAnalytics();
      if (page === 'budgets') return this.ensureBudgetOverview();
      if (page === 'dashboard' && this.overviewStale) return this.refreshDashboardOverview();
      if (page === 'accounts' && this.accountTreeStale)
        return Promise.all([
          this.refreshDashboardOverview(),
          this.syncRegisterForActiveView(),
        ]).then(() => {});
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
      await Promise.all([
        this.syncRegisterForActiveView(),
        this.accountTreeStale ? this.refreshDashboardOverview() : undefined,
      ]);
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
    this.resetArchiveMonth(null);
    this.archiveMonthLoading = false;
    this.archiveMonthError = null;
  }

  private resetArchiveMonth(month: string | null) {
    this.archiveMonthVisibleRange = null;
    this.openArchiveMonth = month;
    this.archiveMonthRows = new Map();
    this.archiveMonthTotalCount = 0;
    this.archiveMonthLoadedVersion = 0;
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

  async refreshArchiveState(preserveWindow = true, expected?: number): Promise<boolean> {
    const idxGen = ++this.archiveIndexGen;
    const monthGen = ++this.archiveMonthGen;
    this.archiveMonthInflight.clear();
    const { filter, sortDirection, current } = this.registerQuery();
    const ym = this.activePage === 'transactions' ? this.openArchiveMonth : null;
    const cursor = preserveWindow ? this.archiveMonthSelectedIndex : 0;
    const selectedId =
      ym && preserveWindow ? registerId(this.archiveMonthRows.get(cursor)) : undefined;
    const range = registerWindow(preserveWindow ? this.archiveMonthVisibleRange : null, cursor);
    const valid = () =>
      current() && idxGen === this.archiveIndexGen && monthGen === this.archiveMonthGen;
    const query = { filter, sortDirection };
    const result = await this.api.readRegisterWindow({
      ...query,
      limit: 0,
      selectedId,
      includeArchiveIndex: true,
      expandedMonths: ym ? [{ yearMonth: ym, ...range }] : [],
    });
    const index = result.archiveIndex;
    if (!valid()) return false;
    if (!index || index.snapshotVersion !== result.snapshotVersion)
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));

    const keep =
      ym && !this.willIndexAutoFlatten(index) && index.months.some((m) => m.yearMonth === ym);
    const page = result.months.find((m) => m.yearMonth === ym)?.page;
    if (
      (expected !== undefined && index.snapshotVersion !== expected) ||
      (keep && page?.snapshotVersion !== index.snapshotVersion)
    )
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));

    // The selected position is global. Month buckets follow display order.
    let selected: RegisterWindowResponse['selected'];
    if (result.selected && getRowDate(result.selected.row)?.slice(0, 7) === ym) {
      let local = result.selected.index;
      for (const bucket of index.months) {
        if (bucket.yearMonth === ym) break;
        local -= bucket.txCount + bucket.balanceCount;
      }
      selected = { index: local, row: result.selected.row };
    }
    batch(() => {
      this.publishArchiveIndex(index);
      if (!keep || !page) {
        if (this.openArchiveMonth !== null) this.closeArchiveMonth();
        return;
      }
      // A draft can close before the index contains the newly created year.
      // Publish the year with its committed book and rows.
      this.activeArchiveYear = Number(ym.slice(0, 4));
      const next = this.archiveMonthSelectedIndex === cursor ? selected?.index : undefined;
      this.publishArchiveMonth(page, this.windowRows(page, selected), next);
      this.archiveMonthVisibleRange = clampRange(this.archiveMonthVisibleRange, page.totalCount);
    });
    return true;
  }

  private publishArchiveMonth(
    page: Pick<RegisterPageResponse, 'totalCount' | 'snapshotVersion'>,
    rows: Map<number, RegisterRowDto>,
    selection = this.archiveMonthSelectedIndex,
  ) {
    this.archiveMonthRows = rows;
    this.archiveMonthTotalCount = page.totalCount;
    this.archiveMonthLoadedVersion = page.snapshotVersion;
    this.archiveMonthLoading = false;
    this.archiveMonthError = null;
    this.archiveMonthSelectedIndex = Math.max(0, Math.min(selection, page.totalCount - 1));
  }

  private publishArchiveIndex(res: RegisterArchiveIndexDto) {
    this.archiveIndex = res;
    this.archiveIndexLoadedVersion = res.snapshotVersion;
    this.archiveIndexStale = false;
    const draft = this.draftArchiveYear;
    if (draft !== null && (!res.years.length || this.activeArchiveYear === draft)) return;
    if (this.activeArchiveYear === null || !res.years.includes(this.activeArchiveYear)) {
      this.activeArchiveYear = res.years[0] ?? null;
    }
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
    const { filter, sortDirection, current } = this.registerQuery();
    const gen = ++this.archiveMonthGen;
    let errorGeneration = gen;
    const errGen = this.refreshErrGen;
    this.archiveMonthInflight.clear();
    // Publish the month and rows together on fast reads. Slow reads can show
    // the empty book next frame, never the previous month's transactions.
    const showMonth = () => {
      if (!opening) return;
      opening = false;
      const year = Number(ym.slice(0, 4));
      if (Number.isInteger(year)) this.activeArchiveYear = year;
      this.resetArchiveMonth(ym);
      this.archiveMonthOpenSeq++;
    };
    const loading = () =>
      batch(() => {
        if (gen !== this.archiveMonthGen || !current()) return;
        showMonth();
        this.archiveMonthLoading = true;
        this.archiveMonthError = null;
      });
    // A committed cross-month receipt can race the summary-triggered refresh.
    // Publish its target before either request chooses the expanded month.
    if (opening && this.snapshotVersion > this.archiveIndexLoadedVersion) loading();
    const cancelLoading = this.registerFrame.schedule(loading);

    try {
      const res = await this.api.queryRegister({
        filter: clampFilterToMonth(filter, ym),
        offset: 0,
        limit: PAGE_SIZE,
        sortDirection,
      });
      if (gen !== this.archiveMonthGen || !current()) return;
      if (
        this.archiveIndexLoadedVersion > 0 &&
        res.snapshotVersion !== this.archiveIndexLoadedVersion
      ) {
        // Snapshot moved since archive index loaded; converge index + month atomically.
        loading();
        const refresh = this.refreshArchiveState(false);
        errorGeneration = this.archiveMonthGen;
        await refresh;
        return;
      }
      batch(() => {
        showMonth();
        this.publishArchiveMonth(res, this.windowRows(res));
      });
    } catch (err) {
      if (errorGeneration === this.archiveMonthGen && current())
        batch(() => {
          showMonth();
          this.archiveMonthLoading = false;
          const msg = this.errMsg(err);
          this.archiveMonthError = msg;
          this.setRefreshErrorGuarded(errGen, t('Failed to load {0} ledger: {1}', ym, msg));
        });
    } finally {
      cancelLoading();
    }
  }

  private async loadArchiveMonthChunksQuietly(start: number, end: number) {
    const month = this.openArchiveMonth;
    return month ? this.loadChunks(start, end, month, 'quiet') : true;
  }

  async ensureArchiveMonthRangeLoaded(startIndex: number, endIndex: number): Promise<void> {
    if (!this.needsOpenArchiveMonth || this.restoring) return;
    const ym = this.openArchiveMonth;
    if (!ym || this.archiveMonthTotalCount === 0) return;
    const safeStart = Math.max(0, startIndex);
    const safeEnd = Math.max(safeStart, endIndex);
    this.archiveMonthVisibleRange = { start: safeStart, end: safeEnd };
    await this.loadChunks(safeStart, safeEnd, ym, 'visible');
  }

  async setRegisterPage(page: number): Promise<void> {
    const maxPage = Math.max(0, this.registerTotalPages - 1);
    const targetPage = Math.max(0, Math.min(Math.floor(page), maxPage));
    const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
    if (
      targetPage === this.registerPage &&
      chunkLoaded(this.registerRows, pageStart, this.registerTotalCount)
    ) {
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

  async reloadRegisterFromStart(resetPage = true, expected?: number): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();
    this.visibleRange = null;
    this.pendingScrollReset = true;
    if (resetPage) {
      this.registerPage = 0;
    }

    const { filter, sortDirection, current } = this.registerQuery();
    const valid = () => gen === this.registerGen && current();
    const read = (page: number) =>
      this.api.queryRegister({
        filter,
        sortDirection,
        offset: page * REGISTER_VIEW_PAGE_SIZE,
        limit: PAGE_SIZE,
      });
    let targetPage = Math.max(0, this.registerPage);
    let res = await read(targetPage);
    if (!valid()) return false;
    const maxValidPage = Math.max(0, Math.ceil(res.totalCount / REGISTER_VIEW_PAGE_SIZE) - 1);
    if (targetPage > maxValidPage) {
      targetPage = maxValidPage;
      res = await read(targetPage);
      if (!valid()) return false;
    }
    if (expected !== undefined && res.snapshotVersion !== expected)
      throw Error(t('Register snapshot kept changing during refresh; please retry'));
    batch(() => {
      this.publishRegisterPage(res);
      this.registerPage = targetPage;
      const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
      const pageEnd = Math.min(res.totalCount, pageStart + REGISTER_VIEW_PAGE_SIZE);
      if (res.totalCount === 0) {
        this.selectedRowIndex = 0;
      } else if (this.selectedRowIndex < pageStart || this.selectedRowIndex >= pageEnd) {
        this.selectedRowIndex = pageStart;
      }
      this.pendingScrollReset = false;
      this.selectionNavSeq++;
    });
    return true;
  }

  async reloadRegisterPreservingWindow(expected?: number): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();
    const { filter, sortDirection, current } = this.registerQuery();
    const cursor = this.pendingScrollReset ? 0 : this.selectedRowIndex;
    const selectedId = this.pendingScrollReset
      ? undefined
      : registerId(this.registerRows.get(cursor));
    const range = registerWindow(this.pendingScrollReset ? null : this.visibleRange, cursor);
    const request = { filter, sortDirection, ...range };
    const valid = () => gen === this.registerGen && current();
    const result = await this.api.readRegisterWindow({
      ...request,
      selectedId,
      includeAccountStats: !!filter.accountPrefix,
    });
    if (!valid()) return false;
    if (expected !== undefined && result.snapshotVersion !== expected)
      throw Error(t('Register snapshot kept changing during refresh; please retry'));
    const { totalCount, selected } = result;
    const next =
      this.selectedRowIndex === cursor ? (selected?.index ?? cursor) : this.selectedRowIndex;
    batch(() => {
      this.publishRegisterPage(result, selected);
      this.selectedRowIndex = Math.max(0, Math.min(next, totalCount - 1));
      this.registerPage = Math.floor(this.selectedRowIndex / REGISTER_VIEW_PAGE_SIZE);
      this.visibleRange = clampRange(this.visibleRange, totalCount);
      if (this.pendingScrollReset) {
        this.pendingScrollReset = false;
        this.visibleRange = null;
        this.selectionNavSeq++;
      }
    });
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
    await this.loadChunks(startIndex, endIndex, null, throwOnError ? 'explicit' : 'visible');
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

  resolveLockToastMessage(lkgFallback: string): string {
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
    const version = source?.sourceVersion;
    if (version === undefined || version !== this.summary?.snapshotVersion) return;
    await this.saveTransaction(
      { ...buildTransactionInput(row.transaction), status: 'cleared' },
      source,
    );
  }

  // A detached transaction has no trustworthy version. Load the
  // entire row again before opening the editor, even from a shortcut.
  private async openFromTransaction(
    tx: TransactionDto,
    build: (row: TransactionDto, seq: number, origin: { source: TransactionSource }) => ActiveModal,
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
        source.sourceVersion !== this.snapshotVersion
      ) {
        throw Error(t('SOURCE_CHANGED Transaction changed'));
      }
      const origin = { source };
      this.openGuardedModal((seq) => build(tx, seq, origin));
    } catch (err) {
      if (epoch === this.workspaceEpoch) this.pushToast('error', this.transactionError(err));
    }
  }

  openEditTransaction(tx: TransactionDto) {
    return this.openFromTransaction(tx, (initial, seq, origin) => ({
      kind: 'transaction',
      seq,
      mode: 'edit',
      initial,
      ...origin,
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
      sourceVersion: this.mutationVersion(),
      defaultAccount: defaultAccount ?? this.filter.accountPrefix ?? null,
    }));
  }

  openPostingActions(tx: TransactionDto) {
    return this.openFromTransaction(tx, (transaction, seq) => ({
      kind: 'posting-actions',
      seq,
      transaction,
    }));
  }

  openRefundTransaction(tx: TransactionDto, businessPostingIndex: number) {
    return this.openFromTransaction(tx, (row, seq, { source }) => {
      const today = todayIso();
      const { draft, link } = draftRefund(row, businessPostingIndex, today);
      const refund = {
        sourceId: row.id,
        sourcePostingIndex: businessPostingIndex,
        refundPostingIndex: 0,
      };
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

  private openSchedule(kind: 'installment' | 'repeat', tx: TransactionDto, postingIndex: number) {
    return this.openFromTransaction(tx, (transaction, seq, origin) => ({
      kind,
      seq,
      transaction,
      ...origin,
      postingIndex,
    }));
  }

  openInstallmentPlan(tx: TransactionDto, postingIndex: number) {
    return this.openSchedule('installment', tx, postingIndex);
  }

  openRepeatTransaction(tx: TransactionDto, postingIndex: number) {
    return this.openSchedule('repeat', tx, postingIndex);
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
    }
    this.isDraftDirty = false;
    this.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.activeModal = { kind: 'none' };
  }

  // ---- Mutations (P1.2: Commit returns immediately; read refresh runs asynchronously) ----

  async runMutation<T extends { summary: WorkspaceSummaryDto; snapshotVersion: number }>(
    execute: () => Promise<T>,
    toastTone: ToastNotice['tone'],
    getToastMessage: (res: T) => string,
    refreshFailurePrefix: string,
    describeError: (error: unknown) => string = (error) => this.errMsg(error),
  ): Promise<boolean> {
    if (this.busy) return false;
    const current = this.captureSession();
    this.busy = true;
    const hGen = this.healthGen;
    let res: T;
    try {
      res = await execute();
      if (!current()) return true;
    } catch (err) {
      if (!current()) return false;
      const message = describeError(err);
      if (message !== 'Change cancelled') this.pushToast('error', message);
      if (/STALE_SNAPSHOT|SOURCE_CHANGED/.test(message) && this.activePage === 'budgets')
        void this.refreshAllSafe();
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

  mutationVersion(snapshot: { snapshotVersion: number } | null = this.summary) {
    if (!snapshot) throw Error(t('STALE_SNAPSHOT Load the workspace before saving'));
    return snapshot.snapshotVersion;
  }

  checkedVersion(version = this.mutationVersion(this.budgetOverview ?? this.summary)) {
    if (version !== this.mutationVersion())
      throw Error('STALE_SNAPSHOT ' + t('Refresh the budget to see the latest projections.'));
    return version;
  }

  async reviewBudgetChange(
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
    if (result.snapshotVersion !== expectedVersion) {
      if (kind === 'transaction') throw Error(t('SOURCE_CHANGED Transaction changed'));
      throw Error('STALE_SNAPSHOT ' + t('Refresh the budget to see the latest projections.'));
    }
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
      () =>
        this.api.createBalanceAssertion(
          input,
          this.checkedVersion(
            this.activeModal.kind === 'balance'
              ? this.activeModal.sourceVersion
              : this.snapshotVersion,
          ),
        ),
      'success',
      () => t('Balance assertion recorded for {0} ({1})', input.account, input.date),
      t('Balance assertion was saved, but view refresh failed'),
    );
  }

  async removeBalanceAssertion(id: EntityId, version = this.snapshotVersion): Promise<void> {
    await this.runMutation(
      () => this.api.deleteBalanceAssertion(id, this.checkedVersion(version)),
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

  async switchWorkspace(): Promise<void> {
    if (!this.canSwitchWorkspace) return;
    const current = this.captureSession();
    this.switchingWorkspace = true;
    try {
      const outcome = await this.api.switchWorkspaceOutcome().catch((err) => {
        if (current())
          this.pushToast('error', t('Could not switch workspace: {0}', this.errMsg(err)));
        // A failed switch resumes the original session, just like a same-root selection.
        return 'same_root' as const;
      });
      if (!current() || outcome === 'cancelled') return;
      if (outcome !== 'switched') {
        // The old session is live again. Health is part of the summary,
        // while Git has an independent version even if no ledger rows changed.
        await Promise.all([this.refreshAllSafe(), this.refreshGitBackupStatus()]);
        return;
      }
      batch(() => this.resetWorkspace());
      await this.init();
    } catch (err) {
      if (current())
        this.pushToast('error', t('Could not switch workspace: {0}', this.errMsg(err)));
    } finally {
      this.switchingWorkspace = false;
    }
  }

  private resetWorkspace() {
    this.destroy();
    clearAmountCache();
    this.suppressSnapshotEvents = false;
    this.suppressedSnapshotVersion = 0;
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
      const covered = Math.max(this.handledSnapshot, this.refreshTarget);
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
    const life = this.lifecycle;
    const hGen = this.healthGen;
    try {
      const before = this.snapshotVersion;
      const res = await this.api.syncLatestFxRates();
      if (life !== this.lifecycle) return null;
      this.lastFxSync = res;
      this.applyMutationSummary(res.summary, hGen);
      this.fxSyncing = false;

      if (this.snapshotVersion !== before)
        this.requestRefreshForVersion(
          res.snapshotVersion,
          t('FX rates were saved, but view refresh failed'),
        );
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
      if (life !== this.lifecycle) return null;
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

  async applySettlement(input: ResolutionRequest, source: BudgetSource) {
    if (
      this.busy ||
      this.budgetSnapshotStale ||
      this.isMutationsLocked ||
      this.budgetOverview?.snapshotVersion !== input.expectedVersion ||
      this.sourceChanged(source) ||
      source.snapshot.asOfDate !== input.asOfDate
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

  markBudgetStale(): void {
    this.cancelSettlement();
    this.budgetGen++;
    this.budgetPending = null;
    this.budgetLoading = false;
    this.budgetStale = true;
  }

  private budgetPending: { date: IsoDate; version: number; promise: Promise<void> } | null = null;

  // Reconcile a deep link or historical selection only against its loaded overview.
  private reconcileBudgetEnvelope(overview: BudgetOverviewDto) {
    const opened = this.openBudgetEnvelope;
    if (opened !== null && !overview.envelopes.some((env) => env.id === opened))
      this.openBudgetEnvelope = null;
  }

  ensureBudgetOverview(): Promise<void> {
    const pending = this.budgetPending;
    if (pending?.date === this.budgetAsOfDate && pending.version === this.snapshotVersion)
      return pending.promise;
    if (
      this.budgetOverview &&
      !this.budgetSnapshotStale &&
      this.budgetLoadedAsOf === this.budgetAsOfDate
    ) {
      this.reconcileBudgetEnvelope(this.budgetOverview);
      return Promise.resolve();
    }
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
    const cancelLoading = this.budgetsFrame.schedule(() => {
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
        if (
          res.asOfDate !== targetAsOf ||
          (expectedVersion > 0 && res.snapshotVersion !== expectedVersion)
        )
          throw Error('STALE_SNAPSHOT Refresh budget');
        if (res.snapshotVersion < minVersion) {
          this.budgetStale = true;
          return;
        }
        this.budgetOverview = res;
        this.reconcileBudgetEnvelope(res);
        this.budgetLoadedVersion = res.snapshotVersion;
        this.budgetLoadedAsOf = res.asOfDate;
        this.budgetStale = res.snapshotVersion < expectedVersion;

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
      cancelLoading();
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
      this.openDialog({ kind: 'project' });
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
    const cleanInput = cleanProject(input);
    const existed = this.catalog.projects.some((p) => p.name === cleanInput.name);
    return this.runMutation(
      () => this.api.upsertProject(cleanInput, this.checkedVersion()),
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
    sourceVersion?: number,
  ): Promise<boolean> {
    const project = cleanProject(input.project);
    const cleanName = project.name;
    const cleanInput = { project, caps: input.caps.map(cleanCap) };
    const existed = this.catalog.projects.some((p) => p.name === cleanName);
    return this.runMutation(
      () => this.api.upsertProjectWithCaps(cleanInput, this.checkedVersion(sourceVersion)),
      'success',
      () =>
        successMessage ??
        (existed ? t('Updated project {0}', cleanName) : t('Created project {0}', cleanName)),
      t('Project was saved, but view refresh failed'),
    );
  }

  async previewCloseProject(input: PreviewCloseProjectInputDto, version: number) {
    const res = await this.api.readPreviewCloseProject(input);
    if (res.snapshotVersion !== version)
      throw Error(t('Refresh the budget to see the latest projections.'));
    return res;
  }

  closeProject(input: CloseProjectInputDto, previewVersion?: number): Promise<boolean> {
    const cleanInput = {
      ...budget.closeProject(input),
      name: input.name.trim(),
      sweepRemainingBalances: Boolean(input.sweepRemainingBalances),
    };
    return this.runMutation(
      () => this.api.closeProject(cleanInput, this.checkedVersion(previewVersion)),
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

  private budgetWrite(
    source: BudgetSource,
    kind: 'accounts' | 'startDate' | 'envelope',
    payload: BudgetImpact['payload'],
    save: (version: number) => Promise<MutationResultDto>,
  ) {
    return async () => {
      const version = this.checkedSourceVersion(source);
      if (this.summary?.hasBudgetResolutions) {
        await this.reviewBudgetChange(kind, payload, version);
        // A dialog may outlive its workspace. Never rebase an approved preview.
        this.checkedSourceVersion(source);
      }
      return save(version);
    };
  }

  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    source: BudgetSource,
    budgetStartDate?: IsoDate | null,
  ): Promise<boolean> {
    return this.runMutation(
      this.budgetWrite(source, 'accounts', { updates, startDate: budgetStartDate }, (version) =>
        this.api.setAccountsOnBudget(updates, budgetStartDate, version),
      ),
      'success',
      () =>
        updates.length === 1
          ? t('Updated on-budget status for {0}', updates[0]!.name)
          : t('Updated {0} on-budget accounts', updates.length),
      t('On-budget accounts saved, but view refresh failed'),
    );
  }

  setBudgetStartDate(startDate: IsoDate | null, source: BudgetSource): Promise<boolean> {
    const norm = startDate?.trim() || null;
    return this.runMutation(
      this.budgetWrite(source, 'startDate', { startDate: norm }, (version) =>
        this.api.setBudgetStartDate(norm, version),
      ),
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
    source: BudgetSource,
    successMessage?: string,
  ) {
    const isUpdate = Boolean(input.id && input.id > 0);
    const archived = Boolean(input.archived);
    const archivedAt = archived ? (input.archivedAt ?? source.snapshot.asOfDate) : null;
    const cleanInput = budget.envelope({
      ...input,
      id: isUpdate ? input.id! : null,
      name: input.name.trim(),
      currency: input.currency.trim().toUpperCase(),
      matchAllOutflows: Boolean(input.matchAllOutflows),
      autoAllocateRules: input.autoAllocateRules?.length ? input.autoAllocateRules : undefined,
      archived,
      archivedAt,
    });
    return this.runMutation(
      this.budgetWrite(source, 'envelope', { envelope: cleanInput }, (version) =>
        this.api.upsertBudgetEnvelope(cleanInput, version),
      ),
      'success',
      () =>
        successMessage ??
        (isUpdate
          ? t('Updated envelope {0}', cleanInput.name)
          : t('Created envelope {0}', cleanInput.name)),
      t('Budget envelope saved, but view refresh failed'),
    );
  }

  deleteBudgetEnvelope(id: EntityId, source: BudgetSource, name?: string): Promise<boolean> {
    return this.runMutation(
      () => this.api.deleteBudgetEnvelope(id, this.checkedSourceVersion(source)),
      'info',
      () => (name ? t('Deleted envelope {0}', name) : t('Deleted budget envelope')),
      t('Budget envelope deleted, but view refresh failed'),
    );
  }

  archiveBudgetEnvelope(
    env: Omit<UpsertBudgetEnvelopeInput, 'archived'> & { id: EntityId },
    source: BudgetSource,
    archived = true,
  ): Promise<boolean> {
    const defaultArchiveDate = source.snapshot.asOfDate;
    return this.upsertBudgetEnvelope(
      {
        ...env,
        archived,
        archivedAt: archived ? (env.archivedAt ?? defaultArchiveDate) : null,
      },
      source,
      archived ? t('Archived envelope {0}', env.name) : t('Unarchived envelope {0}', env.name),
    );
  }

  upsertProjectBudgetCap(input: ProjectBudgetCapDto): Promise<boolean> {
    const cleanInput = cleanCap(input);
    return this.runMutation(
      () => this.api.upsertProjectBudgetCap(cleanInput, this.checkedVersion()),
      'success',
      () => t('Saved {0} cap for {1}', cleanInput.currency, cleanInput.project),
      t('Project budget cap saved, but view refresh failed'),
    );
  }

  deleteProjectBudgetCap(project: string, currency: string): Promise<boolean> {
    return this.runMutation(
      () => this.api.deleteProjectBudgetCap(project, currency, this.checkedVersion()),
      'info',
      () => t('Removed {0} cap for {1}', currency, project),
      t('Project budget cap removed, but view refresh failed'),
    );
  }

  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    source: BudgetSource,
    successMessage?: string,
  ): Promise<boolean> {
    const isUpdate = Boolean(input.id && input.id > 0);
    const cleanInput = cleanAllocation(input, isUpdate ? input.id! : null);
    return this.runMutation(
      () => this.api.upsertBudgetAllocation(cleanInput, this.checkedSourceVersion(source)),
      'success',
      () =>
        successMessage ??
        (isUpdate ? t('Budget allocation updated') : t('Budget allocation recorded')),
      t('Budget allocation saved, but view refresh failed'),
    );
  }

  deleteBudgetAllocation(id: EntityId, source: BudgetSource): Promise<boolean> {
    return this.runMutation(
      () => this.api.deleteBudgetAllocation(id, this.checkedSourceVersion(source)),
      'info',
      () => t('Budget allocation deleted'),
      t('Budget allocation deleted, but view refresh failed'),
    );
  }

  createBudgetAllocationsBatch(
    allocations: UpsertBudgetAllocationInput[],
    source: BudgetSource,
    description?: string | null,
  ): Promise<boolean> {
    const cleanAllocations = allocations.map((a) => cleanAllocation(a, null));
    return this.runMutation(
      () =>
        this.api.createBudgetAllocationsBatch(
          {
            allocations: cleanAllocations,
            description: description ?? null,
          },
          this.checkedSourceVersion(source),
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

  errMsg(err: unknown): string {
    if (err instanceof Error) return systemLabel(err.message);
    return systemLabel(String(err));
  }

  captureNavigation() {
    return this.isRegisterActive
      ? {
          sortDirection: this.sortDirection,
          registerPage: this.registerPage,
          selectedRowIndex: this.selectedRowIndex,
          visibleRange: this.visibleRange,
          dayRowLimits: this.dayRowLimits,
          manualBooksOverride: this.manualBooksOverride,
          activeArchiveYear: this.activeArchiveYear,
          openArchiveMonth: this.openArchiveMonth,
          archiveMonthSelectedIndex: this.archiveMonthSelectedIndex,
          archiveMonthVisibleRange: this.archiveMonthVisibleRange,
        }
      : null;
  }

  prepareRestore(target: ReturnType<LedgerStore['captureNavigation']>, sameQuery: boolean) {
    const registerChanged =
      target &&
      (target.sortDirection !== this.sortDirection || target.registerPage !== this.registerPage);
    if (!sameQuery || registerChanged) {
      // Cancel outstanding reads before exposing a different filter, sort or page.
      this.markFlatRegisterStaleAndRelease();
      this.archiveIndexGen++;
      this.archiveIndexStale = true;
      this.closeArchiveMonth();
    }
    this.pendingScrollReset = false;
  }

  restoreNavigation(target: ReturnType<LedgerStore['captureNavigation']>) {
    if (target) {
      const monthChanged = this.openArchiveMonth !== target.openArchiveMonth;
      Object.assign(this, target);
      if (this.registerViewPref === 'days') {
        this.manualBooksOverride = false;
        if (this.openArchiveMonth) this.closeArchiveMonth();
      } else if (monthChanged && this.openArchiveMonth) {
        this.archiveIndexStale = true;
      }
    }
  }

  private ratesVisible = false;

  setRatesVisible(visible: boolean) {
    this.ratesVisible = visible;
    if (visible && this.overviewStale) void this.refreshDashboardOverview();
  }

  async readAccountTree(asOfDate: IsoDate, version: number) {
    const res = await this.api.readDashboard({ asOfDate, includeAccountTree: true });
    if (res.snapshotVersion !== version || !res.accountTree)
      throw Error('STALE_SNAPSHOT Refresh accounts');
    return res.accountTree;
  }

  async readActiveDashboard() {
    const gen = ++this.overviewGen;
    const tree = this.activePage === 'accounts';
    const wantOverview = this.ratesVisible || this.activePage === 'dashboard';
    if (!tree && !wantOverview) return;
    const version = this.snapshotVersion;
    const params = wantOverview ? this.overviewRequest() : this.reportScope();
    const response = await this.api.readDashboard({ ...params, includeAccountTree: tree });
    const { overview, accountTree: accounts } = response;
    if (gen !== this.overviewGen || version !== this.snapshotVersion) return;
    if (response.snapshotVersion !== version) throw Error('STALE_SNAPSHOT Refresh dashboard');
    if (tree && !accounts) throw Error('Missing account tree');
    batch(() => {
      if (tree && accounts) {
        this.accountTree = accounts;
        this.accountTreeStale = false;
      }
      if (wantOverview && overview) {
        this.overview = overview;
        this.overviewStale = false;
      }
    });
  }

  async refreshDashboardOverview(): Promise<void> {
    const errGen = ++this.refreshErrGen;
    try {
      await this.readActiveDashboard();
      this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(
        errGen,
        t('Failed to load overview window: {0}', this.errMsg(err)),
      );
    }
  }
}

export const ledger = new LedgerStore();
