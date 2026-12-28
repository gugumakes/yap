import * as budget from '../api/budgetInput';
import type { BudgetDialog, BudgetSource, OpenBudgetDialog } from './budget';
import { clearAmountCache } from '../lib/ledger/currency';
import {
  batch,
  cell,
  memo,
  PageScope,
  readScroll,
  restoreScroll,
  LoadingFrame,
  writePreference,
  setColorScheme,
  getLedgerClient,
  native,
  captureFocus,
  initPreferences,
  reloadWindow,
  setDemoHealthMode,
  THEME_KEY,
  REGISTER_VIEW_STORAGE_KEY,
  type DemoHealthMode,
  type LedgerStoreApi,
  type RegisterWindowResponse,
  type WorkspaceSwitchOutcome,
  type BudgetEdit,
  budgetEdit,
} from '#yap-runtime';
export { REGISTER_VIEW_STORAGE_KEY };
import { t, systemLabel } from '#yap-i18n';
import type {
  BudgetImpact,
  BudgetPreview,
  ResolutionFilter,
  ResolutionRequest,
} from '../api/types';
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
  type SyncFxRatesResultDto,
  type TransactionDto,
  type UnbudgetedOutflowItemDto,
  type UpsertBudgetAllocationInput,
  type UpsertBudgetEnvelopeInput,
  type UpsertProjectWithCapsInputDto,
  type UpsertTransactionInput,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from '../api/types';
import { clampFilterToMonth } from '../features/register/registerLayout';
import { currentMonthIso, isValidIsoDate, monthDateRange, todayIso } from '../lib/date';
import { detectKnownOwners, getRowDate, OWNER_TAB_ALL } from '../lib/ledger/account';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import { buildRefundDraft, draftRefund, buildTransactionInput } from '../lib/ledger/links';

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
      sourceTxUpdate?: UpsertTransactionInput | null;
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
// Normalize user edits once. The same field pickers also guard the two
// transport boundaries against read-only fields from display models.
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
  openBudgetEnvelope: EntityId | null = null;
  budgetProjectModalSignal = 0;
  protected localBudgetModal = false;
  demoHealthMode: DemoHealthMode = 'healthy';

  asOfDate: IsoDate = todayIso();
  get overviewMonth() {
    return currentMonthIso(this.asOfDate);
  }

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

/** One ledger per window. The runtime supplies cells, navigation, and the typed client. */
export class LedgerStore extends LedgerState {
  private client?: LedgerStoreApi;

  get api(): LedgerStoreApi {
    return (this.client ??= getLedgerClient());
  }

  constructor(override?: LedgerStoreApi) {
    super();
    this.client = override;
    initPreferences(this);
  }

  private readonly workspaceGeneration = cell(0);

  get workspaceEpoch() {
    return this.workspaceGeneration.get();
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

  get globalQueryFilter(): RegisterFilter {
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
    const result = (await this.api.readCatalog?.({
      filter,
      asOfDate,
      includeFilterOptions: options,
      includeAutocompleteCatalog: autocomplete,
    })) ?? {
      snapshotVersion: version,
      autocompleteCatalog: autocomplete ? await this.api.getAutocompleteCatalog() : undefined,
      filterOptions: options
        ? await this.api.getRegisterFilterOptions(filter, asOfDate)
        : undefined,
    };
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
  private focusBeforePalette: (() => void) | undefined;
  private focusBeforeShortcutsHelp: (() => void) | undefined;
  private focusBeforeGitBackup: (() => void) | undefined;

  private gitBackupGen = 0;
  private appliedGitStatusVersion = 0;

  // These only suppress duplicate watcher and mutation notifications. View
  // caches always use their own response version, never this event cursor.
  private handledSnapshot = 0;
  private refreshTarget = 0;
  private inFlightRefreshTargets = new Map<number, number>();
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
  accountTreeStale = native;

  // Monotonic async request & validity generation counters (P1.5, P2)
  private summaryGen = 0;
  healthGen = 0;
  private analyticsGen = 0;
  private optionsGen = 0;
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
  readonly budgetDialog = cell<OpenBudgetDialog | null>(null);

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

  // Native dialogs keep their opening version across refreshes. Classic
  // dialogs verify their local state and supply the current snapshot.
  private checkedSourceVersion(source?: BudgetSource) {
    if (!native) return this.mutationVersion(this.budgetOverview ?? this.summary);
    if (!source || this.sourceChanged(source) || this.budgetSnapshotStale)
      throw Error('STALE_SNAPSHOT ' + this.conflictMessage());
    return source.sourceVersion;
  }

  set budgetModalOpen(open: boolean) {
    this.localBudgetModal = open;
  }

  get budgetModalOpen() {
    return this.localBudgetModal || this.budgetDialog.get() !== null;
  }

  get health(): WorkspaceHealthDto | null {
    return this.summary?.health ?? this.pendingHealthEvent?.health ?? null;
  }

  get isMutationsLocked() {
    return Boolean(this.health?.mutationsLocked || this.gitBackup?.mutationsLocked);
  }

  private get budgetVersion() {
    return native ? this.snapshotVersion : Math.max(this.handledSnapshot, this.snapshotVersion);
  }

  get budgetSnapshotStale() {
    if (this.budgetError) return true;
    if (this.budgetOverview === null) return false;
    if (this.budgetOverview.asOfDate !== this.budgetAsOfDate) return true;
    const expectedVersion = this.budgetVersion;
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

  // A visible draft may be the only entry in its year, until it is saved.
  private get draftArchiveYear() {
    const date = this.activeDraftDate;
    return date && !this.hasSliceFilter && !this.isDraftDateOutOfRegisterSpan(date)
      ? Number(date.slice(0, 4))
      : null;
  }

  private readonly computeArchiveYearsForPager = memo(() => {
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
    this.cancelExitingPrinterRetract();
    if (this.tornGhostTimer !== null) clearTimeout(this.tornGhostTimer);
    this.unsubEvents?.();
    this.unsubEvents = null;
    // Keep generations monotone even when a new workspace starts at version one.
    this.summaryGen++;
    this.healthGen++;
    this.gitBackupGen++;
    this.refreshTarget = 0;
    this.handledSnapshot = 0;
    this.inFlightRefreshTargets.clear();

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
    this.optionsGen++;
    this.catalogGen++;
    this.catalogStale = true;
    this.overviewStale = this.accountTreeStale = native;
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
    if (!native || !Number.isSafeInteger(sourceVersion)) return;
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

  // Compatibility for an injected client without readWindow. Never combine versions.
  private async legacyRange(request: RegisterPageRequest, current: () => boolean) {
    const page = await this.api.queryRegister(request);
    if (!current() || !page.totalCount || request.offset < page.totalCount) return page;
    const offset = Math.floor((page.totalCount - 1) / request.limit) * request.limit;
    return this.api.queryRegister({ ...request, offset });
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
      (!native ||
        this.draftSyncSeq === null ||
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
      if (native && res.snapshotVersion !== snapshotVersion) {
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
      const covered = Math.max(
        this.handledSnapshot,
        this.refreshTarget,
        this.maxInFlightRefreshVersion(),
      );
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
      ...(native || rangeMonths !== 6 ? { rangeMonths } : {}),
    };
  }

  // NSH pins each composite response to the summary. Classic reads can race
  // an edit, so advance the event watermark only after all visible reads agree.
  async refreshAll(passedErrGen?: number, targetVersion?: number): Promise<void> {
    if (native) return this.refreshAllNative(passedErrGen, targetVersion);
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
      this.handledSnapshot,
      this.summary?.snapshotVersion ?? 0,
      this.registerLoadedVersion,
      this.archiveIndexLoadedVersion,
    );

    const scope = this.reportScope();
    const wantArchive = this.needsArchiveIndex;
    const prevOwnerMode = this.ownerMode;
    this.markAllAnalyticsStale();
    this.budgetStale = true;

    try {
      const [summaryRes, overviewRes, treeRes, catalogRes, optionsRes, archiveRes] =
        await Promise.allSettled([
          this.api.getWorkspaceSummary(),
          this.api.getOverview(this.overviewRequest(scope)),
          this.api.getAccountTree(scope),
          this.api.getAutocompleteCatalog(),
          this.refreshFilterOptions(),
          wantArchive ? this.refreshArchiveState(true) : Promise.resolve(false),
          this.activePage === 'analytics' ? this.refreshActiveAnalytics() : Promise.resolve(),
          this.activePage === 'budgets' ? this.refreshBudgetOverview() : Promise.resolve(),
        ]);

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
          // Never let a stale healthy summary overwrite a newer onValidityChanged event,
          // including events received before summary finished initial load (P2)
          if (this.pendingHealthEvent && this.pendingHealthEvent.gen > hGen) {
            this.summary = { ...summary, health: this.pendingHealthEvent.health };
          } else if (hGen !== this.healthGen && this.summary) {
            this.summary = { ...summary, health: this.summary.health };
          } else {
            this.summary = summary;
          }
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
          } else if (typeof this.api.getRegisterArchiveIndex === 'function') {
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
        if (this.activePage === 'budgets' && typeof this.api.getBudgetOverview === 'function') {
          if (this.budgetLoadedVersion > 0) {
            displayedVersions.push(this.budgetLoadedVersion);
          } else {
            activeRegisterConsistent = false;
          }
        }

        if (activeRegisterConsistent && displayedVersions.length > 0) {
          // Never advance handledSnapshot past what ALL reads are guaranteed to reflect:
          // targeted refreshes prove unversioned reads saw >= targetVersion; untargeted refreshes
          // (e.g. Retry) only prove they saw >= preRefreshVersion.
          const upperBound =
            typeof targetVersion === 'number' && targetVersion > 0
              ? targetVersion
              : preRefreshVersion;
          const consistentVersion = Math.min(upperBound, ...displayedVersions);
          if (consistentVersion > this.handledSnapshot) {
            this.handledSnapshot = consistentVersion;
          }
        }
        this.clearRefreshErrorGuarded(errGen);
      }
    } finally {
      this.inFlightRefreshTargets.delete(sumGen);
    }
  }

  private async refreshAllNative(passedErrGen?: number, targetVersion?: number): Promise<void> {
    const epoch = this.workspaceEpoch;
    const errGen = passedErrGen ?? ++this.refreshErrGen;
    const sumGen = ++this.summaryGen;
    const hGen = this.healthGen;
    this.refreshTarget = targetVersion ?? 0;
    try {
      const summary = await this.api.getWorkspaceSummary().catch(async (error) => {
        if (
          this.api.getWorkspaceHealth &&
          epoch === this.workspaceEpoch &&
          sumGen === this.summaryGen
        ) {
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
      const reads = await Promise.allSettled(this.nativeViewReads(true, true));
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
    if (native) {
      const errGen = ++this.refreshErrGen;
      this.invalidate(false);
      this.cancelAnalytics();
      try {
        await Promise.all(this.nativeViewReads(false, preserveWindow));
        this.clearRefreshErrorGuarded(errGen);
      } catch (err) {
        this.setRefreshErrorGuarded(errGen, `${errorPrefix}: ${this.errMsg(err)}`);
      }
      return;
    }
    const loadFlat = () =>
      preserveWindow ? this.reloadRegisterPreservingWindow() : this.reloadRegisterFromStart();
    const errGen = ++this.refreshErrGen;
    const ovGen = ++this.overviewGen;
    const trGen = ++this.treeGen;
    const scope = this.reportScope();
    const wantArchive = this.needsArchiveIndex;
    const initiallyWantFlat = this.needsFlatRegister && !wantArchive;
    this.markAllAnalyticsStale();

    try {
      const [overview, tree, , archiveApplied, flatInitialApplied] = await Promise.all([
        this.api.getOverview(this.overviewRequest(scope)),
        this.api.getAccountTree(scope),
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

      if (ovGen === this.overviewGen) {
        this.overview = overview;
      }
      if (trGen === this.treeGen) {
        this.accountTree = tree;
      }
      const viewApplied =
        (!this.needsFlatRegister || flatApplied) &&
        (!wantArchive || archiveApplied || typeof this.api.getRegisterArchiveIndex !== 'function');
      if (viewApplied && ovGen === this.overviewGen && trGen === this.treeGen) {
        this.clearRefreshErrorGuarded(errGen);
      }
    } catch (err) {
      if (ovGen === this.overviewGen || trGen === this.treeGen) {
        this.setRefreshErrorGuarded(errGen, `${errorPrefix}: ${this.errMsg(err)}`);
      }
    }
  }

  private nativeViewReads(full: boolean, preserveWindow: boolean) {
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
  private readonly analyticsQuery = memo(() => {
    const tab = this.analyticsTab;
    const scope = this.reportScope();
    function report<P, T>(
      params: P,
      versioned: (request: P) => Promise<{ snapshotVersion: number; data: T }> | undefined,
      classic: (request: P) => Promise<T>,
      apply: (data: T) => void,
    ) {
      return {
        tab,
        params,
        async load() {
          const response = await versioned(params);
          const data = response ? response.data : await classic(params);
          return { version: response?.snapshotVersion, publish: () => apply(data) };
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
          (p) => this.api.readCashflowAnalyticsVersioned?.(p),
          (p) => this.api.getCashflowAnalytics(p),
          (data) => (this.cashflowAnalytics = data),
        );
      case 'breakdown':
        return report(
          { ...scope, rootType: this.analyticsBreakdownRoot },
          (p) => this.api.readHierarchyBreakdownVersioned?.(p),
          (p) => this.api.getHierarchyBreakdown(p),
          (data) => (this.hierarchyBreakdown = data),
        );
      case 'networth': {
        const group = this.analyticsNetWorthGroupBy;
        const groupBy = !this.ownerMode && group === 'owner' ? 'category' : group;
        return report(
          { ...scope, rangeMonths: this.analyticsNetWorthMonths, groupBy },
          (p) => this.api.readNetWorthAnalyticsVersioned?.(p),
          (p) => this.api.getNetWorthAnalytics(p),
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
          (p) => this.api.readActivityAnalyticsVersioned?.(p),
          (p) => this.api.getActivityAnalytics(p),
          (data) => (this.activityAnalytics = data),
        );
      }
    }
  });

  private readonly analyticsKey = memo(() => {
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
      if (version !== undefined && version !== this.snapshotVersion)
        throw Error('STALE_SNAPSHOT Refresh analytics');
      batch(() => {
        if (!native || version !== undefined) this.analyticsLoadedKey.set(tab, key);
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

  private readonly returning = cell<ReturnType<LedgerStore['navigationState']> | null>(null);

  get restoring() {
    return this.returning.get() !== null;
  }

  restoredScrollTop(key: string) {
    const target = this.returning.get();
    return target?.scroll.get(key)?.[1] ?? 0;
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
      if (this.returning.get() === target) await restoreScroll(target.page, target.scroll);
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

  showPage(page: AppPage): Promise<void> {
    return batch(() => {
      const changed = this.activePage !== page;
      if (changed && this.activePage === 'analytics') {
        this.cancelAnalytics();
      }
      if (!native && changed && this.activePage === 'budgets') {
        this.budgetGen++;
        this.budgetLoading = false;
      }
      this.activePage = page;
      // Classic unmounts the register on navigation. Release both the flat
      // and month views, and refresh a report when its page mounts again.
      if (!native && changed) {
        const register = this.syncRegisterForActiveView();
        if (page === 'budgets')
          return Promise.all([register, this.refreshBudgetOverview()]).then(() => {});
        if (page !== 'analytics') return register;
        this.analyticsLoadedKey.delete(this.analyticsTab);
        return register.then(() => this.refreshActiveAnalytics());
      }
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

  async refreshArchiveState(preserveWindow = true, expected?: number): Promise<boolean> {
    if (native) return this.refreshArchiveStateNative(preserveWindow, expected);
    if (typeof this.api.getRegisterArchiveIndex !== 'function') {
      this.archiveIndexStale = false;
      return false;
    }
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
        this.publishArchiveIndex(indexRes);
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
          this.api.queryRegister({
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

      this.publishArchiveIndex(indexRes);
      this.publishArchiveMonth(
        { totalCount: monthTotal, snapshotVersion: indexRes.snapshotVersion },
        nextRows,
      );
      this.archiveMonthVisibleRange = clampRange(this.archiveMonthVisibleRange, monthTotal);
      return true;
    }

    throw new Error(t('Archive snapshot kept changing during refresh; please retry'));
  }

  private async refreshArchiveStateNative(
    preserveWindow = true,
    expected?: number,
  ): Promise<boolean> {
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
    const result = this.api.readRegisterWindow
      ? await this.api.readRegisterWindow({
          ...query,
          limit: 0,
          selectedId,
          includeArchiveIndex: true,
          expandedMonths: ym ? [{ yearMonth: ym, ...range }] : [],
        })
      : undefined;
    const index = result ? result.archiveIndex : await this.api.getRegisterArchiveIndex(query);
    if (!valid()) return false;
    if (!index || (result && index.snapshotVersion !== result.snapshotVersion))
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));

    const keep =
      ym && !this.willIndexAutoFlatten(index) && index.months.some((m) => m.yearMonth === ym);
    let page = result?.months.find((m) => m.yearMonth === ym)?.page;
    if (keep && !result) {
      const month = { filter: clampFilterToMonth(filter, ym), sortDirection, ...range };
      page = await this.legacyRange(month, valid);
      if (!valid()) return false;
    }
    if (
      (expected !== undefined && index.snapshotVersion !== expected) ||
      (keep && page?.snapshotVersion !== index.snapshotVersion)
    )
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));

    // The selected position is global. Month buckets follow display order.
    let selected: RegisterWindowResponse['selected'];
    if (result?.selected && getRowDate(result.selected.row)?.slice(0, 7) === ym) {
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
    if (native) return this.reloadRegisterPreservingWindowNative(expected);
    const gen = ++this.registerGen;
    this.inflightPages.clear();

    const filterSnapshot = this.globalQueryFilter;
    const sortSnapshot = this.sortDirection;

    const fetchPage = (page: number) =>
      this.api.queryRegister({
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

  private async reloadRegisterPreservingWindowNative(expected?: number): Promise<boolean> {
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
    const result: RegisterWindowResponse = this.api.readRegisterWindow
      ? await this.api.readRegisterWindow({
          ...request,
          selectedId,
          includeAccountStats: !!filter.accountPrefix,
        })
      : { ...(await this.legacyRange(request, valid)), months: [] };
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
    if (!native && nextModal.kind === 'transaction') this.cancelExitingPrinterRetract();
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
    const version = native
      ? source?.sourceVersion
      : this.isBookshelfActive
        ? this.archiveMonthLoadedVersion
        : this.registerLoadedVersion;
    if (version === undefined || version !== this.summary?.snapshotVersion) return;
    await this.saveTransaction(
      { ...buildTransactionInput(row.transaction), status: 'cleared' },
      source,
    );
  }

  private openFromTransaction(
    tx: TransactionDto,
    build: (
      row: TransactionDto,
      seq: number,
      origin: { source?: TransactionSource },
    ) => ActiveModal,
    lockedMessage?: string,
  ) {
    if (native) return this.openNativeEditor(tx, build);
    this.openGuardedModal((seq) => build(tx, seq, {}), lockedMessage);
  }

  // A detached native transaction has no trustworthy version. Load the
  // entire row again before opening the editor, even from a shortcut.
  private async openNativeEditor(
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
    return this.openFromTransaction(
      tx,
      (initial, seq, origin) => ({ kind: 'transaction', seq, mode: 'edit', initial, ...origin }),
      t('Editing is locked while viewing LKG snapshot.'),
    );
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
      ...(native ? { sourceVersion: this.mutationVersion() } : {}),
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
    if (native) {
      return this.openNativeEditor(tx, (row, seq, { source }) => {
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
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        this.resolveLockToastMessage(t('Writes are locked while viewing LKG snapshot.')),
      );
      return;
    }
    try {
      const today = todayIso();
      const { draft, sourceTxUpdate, link } = buildRefundDraft(tx, businessPostingIndex, today);
      this.openGuardedModal((seq) => ({
        kind: 'transaction',
        seq,
        mode: 'refund',
        initial: draft,
        initialDate: today,
        sourceTxUpdate,
        refundLink: link,
      }));
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
    }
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
    this.focusBeforePalette = captureFocus();
    this.commandPaletteOpen = true;
  }

  closeCommandPalette(restoreFocus = true): void {
    this.commandPaletteOpen = false;
    if (restoreFocus) this.focusBeforePalette?.();
    this.focusBeforePalette = undefined;
  }

  openShortcutsHelp(): void {
    this.commandPaletteOpen = false;
    this.gitBackupModalOpen = false;
    this.focusBeforeShortcutsHelp = captureFocus();
    this.shortcutsHelpOpen = true;
  }

  closeShortcutsHelp(restoreFocus = true): void {
    this.shortcutsHelpOpen = false;
    if (restoreFocus) this.focusBeforeShortcutsHelp?.();
    this.focusBeforeShortcutsHelp = undefined;
  }

  openGitBackupModal(): void {
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.focusBeforeGitBackup = captureFocus();
    this.gitBackupError = null;
    this.gitBackupModalOpen = true;
    if (!this.gitBackupBusy && typeof this.api.getGitBackupStatus === 'function') {
      void this.refreshGitBackupStatus();
    }
  }

  closeGitBackupModal(restoreFocus = true): void {
    this.gitBackupModalOpen = false;
    this.gitBackupError = null;
    if (restoreFocus) this.focusBeforeGitBackup?.();
    this.focusBeforeGitBackup = undefined;
  }

  toggleShortcutsHelp(): void {
    if (this.shortcutsHelpOpen) {
      this.closeShortcutsHelp(true);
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
      if (!native) this.triggerExitingPrinterRetract();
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

  // Only the native bridge accepts a snapshot for assertions, projects and caps.
  private optionalVersion(version?: number) {
    return native ? this.checkedVersion(version) : undefined;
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
    if (!native || (!source && id === null)) return this.mutationVersion();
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
          this.optionalVersion(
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
      () => this.api.deleteBalanceAssertion(id, this.optionalVersion(version)),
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
      (native ? !this.loading : !!this.api.switchWorkspace) &&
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
    return (await this.api.switchWorkspace!()) ? 'switched' : 'same_root';
  }

  async switchWorkspace(): Promise<void> {
    if (!this.api.switchWorkspace || !this.canSwitchWorkspace) return;
    const current = this.captureSession();
    this.switchingWorkspace = true;
    try {
      if (!native) {
        if (await this.api.switchWorkspace()) {
          this.destroy();
          reloadWindow();
        }
        return;
      }
      const outcome = await this.pickWorkspace().catch((err) => {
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
      if (native || current()) this.switchingWorkspace = false;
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
    if ('mode' in this.api && this.api.mode === 'demo') this.demoHealthMode = 'healthy';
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
      const covered = Math.max(
        this.handledSnapshot,
        this.refreshTarget,
        this.maxInFlightRefreshVersion(),
      );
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

  switchDemoHealthMode(mode: DemoHealthMode): void {
    if (!('mode' in this.api) || this.api.mode !== 'demo') return;
    this.demoHealthMode = mode;
    this.healthGen++;
    setDemoHealthMode(mode);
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

  async applySettlement(input: ResolutionRequest, ...args: BudgetEdit) {
    const [source] = budgetEdit(args);
    if (
      this.busy ||
      this.budgetSnapshotStale ||
      this.isMutationsLocked ||
      this.budgetOverview?.snapshotVersion !== input.expectedVersion ||
      (source && (this.sourceChanged(source) || source.snapshot.asOfDate !== input.asOfDate))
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

  ensureBudgetOverview(): Promise<void> {
    const pending = this.budgetPending;
    if (native && pending?.date === this.budgetAsOfDate && pending.version === this.snapshotVersion)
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
    const cancelLoading = this.budgetsFrame.schedule(() => {
      if (gen === this.budgetGen) this.budgetLoading = true;
    });

    try {
      const res = await this.api.getBudgetOverview({ asOfDate: targetAsOf });
      if (gen !== this.budgetGen) return;
      batch(() => {
        this.budgetLoading = false;
        this.budgetError = null;
        const expectedVersion = this.budgetVersion;
        const minVersion = Math.max(
          this.budgetLoadedVersion,
          this.budgetOverview?.snapshotVersion ?? 0,
        );
        if (
          (native && res.asOfDate !== targetAsOf) ||
          (native && expectedVersion > 0 && res.snapshotVersion !== expectedVersion)
        )
          throw Error('STALE_SNAPSHOT Refresh budget');
        if (res.snapshotVersion < minVersion) {
          this.budgetStale = true;
          return;
        }
        this.budgetOverview = res;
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
      this.budgetOverview.snapshotVersion >= this.budgetVersion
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
    if (!native) {
      this.budgetProjectModalSignal++;
      return;
    }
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
    if (typeof this.api.getBudgetAllocations !== 'function') {
      return Promise.resolve([]);
    }
    return this.api.getBudgetAllocations(filter);
  }

  upsertProject(input: RawProjectDto, successMessage?: string): Promise<boolean> {
    const cleanInput = cleanProject(input);
    const existed = this.catalog.projects.some((p) => p.name === cleanInput.name);
    return this.runMutation(
      () => this.api.upsertProject(cleanInput, this.optionalVersion()),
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
      () => this.api.upsertProjectWithCaps(cleanInput, this.optionalVersion(sourceVersion)),
      'success',
      () =>
        successMessage ??
        (existed ? t('Updated project {0}', cleanName) : t('Created project {0}', cleanName)),
      t('Project was saved, but view refresh failed'),
    );
  }

  async previewCloseProject(input: PreviewCloseProjectInputDto, version: number) {
    const res = await this.api.readPreviewCloseProject?.(input);
    if (res) {
      if (res.snapshotVersion !== version)
        throw Error(t('Refresh the budget to see the latest projections.'));
      return res;
    }
    // Compatibility for injected clients without the atomic preview. Bracket
    // the read so a concurrent change cannot relabel the preview.
    const current = async () =>
      this.api.getWorkspaceSnapshotVersion?.() ??
      (await this.api.getWorkspaceSummary()).snapshotVersion;
    this.checkedVersion(version);
    if ((await current()) !== version)
      throw Error(t('Refresh the budget to see the latest projections.'));
    const data = await this.api.previewCloseProject(input);
    const snapshotVersion = await current();
    if (snapshotVersion !== version)
      throw Error(t('Refresh the budget to see the latest projections.'));
    return { data, snapshotVersion };
  }

  closeProject(input: CloseProjectInputDto, previewVersion?: number): Promise<boolean> {
    const cleanInput = {
      ...budget.closeProject(input),
      name: input.name.trim(),
      sweepRemainingBalances: Boolean(input.sweepRemainingBalances),
    };
    return this.runMutation(
      () =>
        this.api.closeProject(
          cleanInput,
          native
            ? this.checkedVersion(previewVersion)
            : this.mutationVersion(this.budgetOverview ?? this.summary),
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

  private budgetWrite(
    source: BudgetSource | undefined,
    kind: 'accounts' | 'startDate' | 'envelope',
    payload: BudgetImpact['payload'],
    save: (version: number) => Promise<MutationResultDto>,
  ) {
    return async () => {
      const version = this.checkedSourceVersion(source);
      if (this.summary?.hasBudgetResolutions) {
        await this.reviewBudgetChange(kind, payload, version);
        // A dialog may outlive its workspace. Never rebase an approved preview.
        if (native) this.checkedSourceVersion(source);
      }
      return save(version);
    };
  }

  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    ...args: BudgetEdit<[budgetStartDate?: IsoDate | null]>
  ): Promise<boolean> {
    const [source, budgetStartDate] = budgetEdit(args);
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

  setBudgetStartDate(startDate: IsoDate | null, ...args: BudgetEdit): Promise<boolean> {
    const [source] = budgetEdit(args);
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
    ...args: BudgetEdit<[successMessage?: string]>
  ): Promise<boolean> {
    const [source, successMessage] = budgetEdit(args);
    return this.saveEnvelope(input, source, successMessage);
  }

  private saveEnvelope(
    input: UpsertBudgetEnvelopeInput,
    source?: BudgetSource,
    successMessage?: string,
  ) {
    const isUpdate = Boolean(input.id && input.id > 0);
    const archived = Boolean(input.archived);
    const archivedAt = archived
      ? (input.archivedAt ?? source?.snapshot.asOfDate ?? this.budgetAsOfDate)
      : null;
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

  deleteBudgetEnvelope(id: EntityId, ...args: BudgetEdit<[name?: string]>): Promise<boolean> {
    const [source, name] = budgetEdit(args);
    return this.runMutation(
      () => this.api.deleteBudgetEnvelope(id, this.checkedSourceVersion(source)),
      'info',
      () => (name ? t('Deleted envelope {0}', name) : t('Deleted budget envelope')),
      t('Budget envelope deleted, but view refresh failed'),
    );
  }

  archiveBudgetEnvelope(
    env: Omit<UpsertBudgetEnvelopeInput, 'archived'> & { id: EntityId },
    ...args: BudgetEdit<[archived?: boolean]>
  ): Promise<boolean> {
    const [source, archived = true] = budgetEdit(args);
    const defaultArchiveDate =
      source?.snapshot.asOfDate ?? this.budgetOverview?.asOfDate ?? this.budgetAsOfDate;
    return this.saveEnvelope(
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
      () => this.api.upsertProjectBudgetCap(cleanInput, this.optionalVersion()),
      'success',
      () => t('Saved {0} cap for {1}', cleanInput.currency, cleanInput.project),
      t('Project budget cap saved, but view refresh failed'),
    );
  }

  deleteProjectBudgetCap(project: string, currency: string): Promise<boolean> {
    return this.runMutation(
      () => this.api.deleteProjectBudgetCap(project, currency, this.optionalVersion()),
      'info',
      () => t('Removed {0} cap for {1}', currency, project),
      t('Project budget cap removed, but view refresh failed'),
    );
  }

  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    ...args: BudgetEdit<[successMessage?: string]>
  ): Promise<boolean> {
    const [source, successMessage] = budgetEdit(args);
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

  deleteBudgetAllocation(id: EntityId, ...args: BudgetEdit): Promise<boolean> {
    const [source] = budgetEdit(args);
    return this.runMutation(
      () => this.api.deleteBudgetAllocation(id, this.checkedSourceVersion(source)),
      'info',
      () => t('Budget allocation deleted'),
      t('Budget allocation deleted, but view refresh failed'),
    );
  }

  createBudgetAllocationsBatch(
    allocations: UpsertBudgetAllocationInput[],
    ...args: BudgetEdit<[description?: string | null]>
  ): Promise<boolean> {
    const [source, description] = budgetEdit(args);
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
      } else if ((!native || monthChanged) && this.openArchiveMonth) {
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
    const res = await this.api.readDashboard?.({ asOfDate, includeAccountTree: true });
    if (!res) return this.api.getAccountTree({ asOfDate });
    if (res.snapshotVersion !== version || !res.accountTree)
      throw Error('STALE_SNAPSHOT Refresh accounts');
    return res.accountTree;
  }

  async readActiveDashboard() {
    const gen = ++this.overviewGen;
    const tree = native && this.activePage === 'accounts';
    const wantOverview = !native || this.ratesVisible || this.activePage === 'dashboard';
    if (!tree && !wantOverview) return;
    const version = this.snapshotVersion;
    const params = wantOverview ? this.overviewRequest() : this.reportScope();
    const response = await this.api.readDashboard?.({ ...params, includeAccountTree: tree });
    const overview =
      response?.overview ?? (wantOverview ? await this.api.getOverview(params) : null);
    const accounts = response
      ? response.accountTree
      : tree
        ? await this.api.getAccountTree(params)
        : null;
    if (gen !== this.overviewGen || version !== this.snapshotVersion) return;
    if (response && response.snapshotVersion !== version)
      throw Error('STALE_SNAPSHOT Refresh dashboard');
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
