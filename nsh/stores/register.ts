import { batch } from 'nsh';
import { LoadingFrame, memo, PageScope } from '../runtime';
import { writePreference, REGISTER_VIEW_STORAGE_KEY } from '../lib/preferences';
import { t } from '../i18n';
import {
  EMPTY_REGISTER_FILTER,
  type IsoDate,
  type RegisterArchiveIndexDto,
  type RegisterFilter,
  type RegisterMonthBucketDto,
  type RegisterPageRequest,
  type RegisterPageResponse,
  type RegisterRowDto,
  type RegisterWindowResponse,
  type TransactionDto,
} from '../api/types';
import { clampFilterToMonth } from '../features/register/registerLayout';
import { todayIso } from '../lib/date';
import { getRowDate } from '../lib/ledger/account';
import type { TransactionSource, RegisterViewMode, StoreContext } from './state';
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

export const REGISTER_VIEW_PAGE_SIZE = 1000;
export const ARCHIVE_AUTO_FLATTEN_MAX_ROWS = 30;

export class RegisterStore {
  constructor(private readonly host: StoreContext) {
    this.computeActiveArchiveYearMonths = memo(() => {
      if (!this.host.archiveIndex || this.host.activeArchiveYear === null) return [];
      return this.host.archiveIndex.months.filter((m) => m.year === this.host.activeArchiveYear);
    });
    this.computeArchiveYearsForPager = memo(() => {
      const base = this.host.archiveIndex?.years ?? [];
      if (
        this.isBookshelfActive &&
        this.host.activeDraftDate &&
        !this.hasSliceFilter &&
        !this.isDraftDateOutOfRegisterSpan(this.host.activeDraftDate)
      ) {
        const draftYear = Number(this.host.activeDraftDate.slice(0, 4));
        if (Number.isInteger(draftYear) && !base.includes(draftYear)) {
          const merged = [...base, draftYear];
          merged.sort((a, b) => (this.host.sortDirection === 'asc' ? a - b : b - a));
          return merged;
        }
      }
      return base;
    });
  }
  private readonly loadingFrame = new LoadingFrame();

  get registerCutoff() {
    return this.host.asOfDate === todayIso() ? null : this.host.asOfDate;
  }

  get defaultDateTo(): IsoDate {
    return this.registerCutoff ?? todayIso();
  }

  get effectiveAsOfDate(): IsoDate {
    return this.host.filter.dateTo ?? this.host.asOfDate;
  }

  get effectiveCutoff(): IsoDate | null {
    return (
      this.registerCutoff ??
      (this.host.filter.dateTo !== this.defaultDateTo ? this.host.filter.dateTo : null)
    );
  }

  get isRegisterActive() {
    return (
      this.host.activePage === 'transactions' ||
      (this.host.activePage === 'accounts' && this.host.filter.accountPrefix !== null)
    );
  }

  get globalQueryFilter(): RegisterFilter {
    return { ...this.host.filter, dateTo: this.host.filter.dateTo ?? this.registerCutoff };
  }

  get registerTotalPages() {
    return Math.max(1, Math.ceil(this.host.registerTotalCount / REGISTER_VIEW_PAGE_SIZE));
  }

  get registerPageStart() {
    return this.host.registerTotalCount === 0
      ? 0
      : Math.min(this.host.registerPage * REGISTER_VIEW_PAGE_SIZE, this.host.registerTotalCount);
  }

  get registerPageEnd() {
    return Math.min(this.host.registerTotalCount, this.registerPageStart + REGISTER_VIEW_PAGE_SIZE);
  }

  private dayNavInFlight = false;
  private inflightPages = new Map<string, Promise<RegisterPageResponse>>();
  private archiveMonthInflight = new Map<string, Promise<RegisterPageResponse>>();

  /** Last visible register row window reported by VirtualRegister / ensureRangeLoaded */
  private visibleRange: { start: number; end: number } | null = null;

  /** Last visible open-month row window reported by VirtualRegister / ensureArchiveMonthRangeLoaded */
  private archiveMonthVisibleRange: { start: number; end: number } | null = null;

  /** Durable scroll-to-row-0 request set by filter/sort resets so background refreshes never swallow it */
  private pendingScrollReset = false;

  /** Tracks whether inactive register representations need fetching when the user transitions into them */
  private flatRegisterStale = true;
  archiveIndexStale = true;
  private registerGen = 0;
  private archiveIndexGen = 0;
  private archiveMonthGen = 0;

  get hasSliceFilter() {
    return Boolean(
      this.host.filter.accountPrefix ||
      this.host.filter.project ||
      this.host.filter.tag ||
      this.host.filter.payee ||
      this.host.filter.link ||
      this.host.filter.status ||
      this.host.filter.kind ||
      (this.host.filter.txIds !== undefined && this.host.filter.txIds !== null) ||
      (this.host.filter.search && this.host.filter.search.trim()),
    );
  }

  get hasFilterBarFilter() {
    return (
      Boolean(this.host.filter.dateFrom || this.host.filter.dateTo !== this.defaultDateTo) ||
      this.hasSliceFilter
    );
  }

  get hasActiveFilter() {
    return this.hasFilterBarFilter;
  }

  get isArchiveAutoFlattened() {
    if (this.host.registerViewPref !== 'books' || this.host.manualBooksOverride) return false;
    if (!this.hasActiveFilter) return false;
    const idx = this.host.archiveIndex;
    if (!idx || idx.totalCount === 0) return false;
    return idx.totalCount <= ARCHIVE_AUTO_FLATTEN_MAX_ROWS || idx.months.length <= 1;
  }

  get effectiveRegisterViewMode(): RegisterViewMode {
    return this.host.registerViewPref === 'days' || this.isArchiveAutoFlattened ? 'days' : 'books';
  }

  get isBookshelfActive() {
    // A retained shelf must not rebuild as a flat statement when another
    // tab becomes active. Commands outside a page use the active register.
    return (
      (PageScope() ?? this.host.activePage) === 'transactions' &&
      this.effectiveRegisterViewMode === 'books'
    );
  }

  get needsArchiveIndex() {
    return this.host.activePage === 'transactions' && this.host.registerViewPref === 'books';
  }

  get needsOpenArchiveMonth() {
    return (
      this.host.activePage === 'transactions' &&
      this.isBookshelfActive &&
      this.host.openArchiveMonth !== null
    );
  }

  get needsFlatRegister() {
    return (
      (this.host.activePage === 'transactions' && this.effectiveRegisterViewMode === 'days') ||
      (this.host.activePage === 'accounts' && this.host.filter.accountPrefix !== null)
    );
  }

  private readonly computeActiveArchiveYearMonths;

  get activeArchiveYearMonths(): RegisterMonthBucketDto[] {
    return this.computeActiveArchiveYearMonths();
  }

  private readonly computeArchiveYearsForPager;

  get archiveYearsForPager(): number[] {
    return this.computeArchiveYearsForPager();
  }

  get hasUnloadedOlderRowsInOpenMonth() {
    if (!this.host.openArchiveMonth || this.host.archiveMonthTotalCount <= 0) return false;
    const edge = this.host.sortDirection === 'desc' ? this.host.archiveMonthTotalCount - 1 : 0;
    return !this.host.archiveMonthRows.has(edge);
  }

  get hasUnloadedNewerRowsInOpenMonth() {
    if (!this.host.openArchiveMonth || this.host.archiveMonthTotalCount <= 0) return false;
    const edge = this.host.sortDirection === 'desc' ? 0 : this.host.archiveMonthTotalCount - 1;
    return !this.host.archiveMonthRows.has(edge);
  }

  get isCurrentPageFullyLoaded() {
    if (this.registerPageEnd <= this.registerPageStart) return true;
    const firstChunk = Math.floor(this.registerPageStart / PAGE_SIZE);
    const lastChunk = Math.floor((this.registerPageEnd - 1) / PAGE_SIZE);
    for (let p = firstChunk; p <= lastChunk; p++) {
      const probe = Math.max(this.registerPageStart, p * PAGE_SIZE);
      if (!chunkLoaded(this.host.registerRows, probe, this.host.registerTotalCount)) return false;
    }
    return true;
  }

  get hasUnloadedOlderRowsOnPage() {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const oldestEdgeIdx =
      this.host.sortDirection === 'desc' ? this.registerPageEnd - 1 : this.registerPageStart;
    return !this.host.registerRows.has(oldestEdgeIdx);
  }

  get hasUnloadedNewerRowsOnPage() {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const newestEdgeIdx =
      this.host.sortDirection === 'desc' ? this.registerPageStart : this.registerPageEnd - 1;
    return !this.host.registerRows.has(newestEdgeIdx);
  }

  get currentDraftChunkScopeKey(): string {
    return `${this.registerGen}:${this.host.registerPage}`;
  }

  canDateExistInUnloadedCurrentPage(date: IsoDate): boolean {
    if (this.registerPageEnd <= this.registerPageStart || this.isCurrentPageFullyLoaded) {
      return false;
    }
    if (this.host.failedDraftChunkPageKey === this.currentDraftChunkScopeKey) {
      return false;
    }
    const minFilter = this.host.filter.dateFrom;
    const maxFilter = this.host.filter.dateTo ?? this.registerCutoff;
    if (minFilter && date < minFilter) return false;
    if (maxFilter && date > maxFilter) return false;

    let i = this.registerPageStart;
    while (i < this.registerPageEnd) {
      if (this.host.registerRows.has(i)) {
        i++;
        continue;
      }
      const uStart = i;
      while (i < this.registerPageEnd && !this.host.registerRows.has(i)) {
        i++;
      }
      const uEnd = i - 1;
      const prevRow =
        uStart > this.registerPageStart ? this.host.registerRows.get(uStart - 1) : null;
      const nextRow = uEnd + 1 < this.registerPageEnd ? this.host.registerRows.get(uEnd + 1) : null;
      const prevDate = prevRow ? getRowDate(prevRow) : null;
      const nextDate = nextRow ? getRowDate(nextRow) : null;

      if (this.host.sortDirection === 'desc') {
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
      const minFilter = this.host.filter.dateFrom;
      const maxFilter = this.host.filter.dateTo ?? this.registerCutoff;
      if (minFilter && date < minFilter) return true;
      if (maxFilter && date > maxFilter) return true;
      if (this.hasSliceFilter) {
        const draftYm = date.slice(0, 7);
        const monthInIndex =
          this.host.archiveIndex?.months.some((m) => m.yearMonth === draftYm) ?? false;
        if (!monthInIndex) return true;
        if (this.host.openArchiveMonth === draftYm) {
          for (const r of this.host.archiveMonthRows.values()) {
            if (getRowDate(r) === date) return false;
          }
          if (this.host.archiveMonthRows.size < this.host.archiveMonthTotalCount) {
            return false;
          }
          return true;
        }
        return false;
      }
      return false;
    }

    for (let i = this.registerPageStart; i < this.registerPageEnd; i++) {
      const r = this.host.registerRows.get(i);
      if (r && getRowDate(r) === date) {
        return false; // State A: already present in loaded page rows
      }
    }
    const minFilter = this.host.filter.dateFrom;
    const maxFilter = this.host.filter.dateTo ?? this.registerCutoff;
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
      this.host.failedDraftChunkPageKey === this.currentDraftChunkScopeKey
    ) {
      return true;
    }

    if (this.hasSliceFilter) {
      return true;
    }

    if (this.registerTotalPages > 1 && this.registerPageEnd > this.registerPageStart) {
      const newestEdgeIdx =
        this.host.sortDirection === 'desc' ? this.registerPageStart : this.registerPageEnd - 1;
      const oldestEdgeIdx =
        this.host.sortDirection === 'desc' ? this.registerPageEnd - 1 : this.registerPageStart;
      const newestRow = this.host.registerRows.get(newestEdgeIdx);
      const oldestRow = this.host.registerRows.get(oldestEdgeIdx);

      const atNewestEdge =
        (this.host.sortDirection === 'desc' && this.host.registerPage === 0) ||
        (this.host.sortDirection === 'asc' &&
          this.host.registerPage === this.registerTotalPages - 1);
      const atOldestEdge =
        (this.host.sortDirection === 'asc' && this.host.registerPage === 0) ||
        (this.host.sortDirection === 'desc' &&
          this.host.registerPage === this.registerTotalPages - 1);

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
    const epoch = this.host.workspace.workspaceEpoch;
    const key = this.host.filter;
    const filter = this.globalQueryFilter;
    const sortDirection = this.host.sortDirection;
    return {
      filter,
      sortDirection,
      current: () =>
        epoch === this.host.workspace.workspaceEpoch &&
        key === this.host.filter &&
        sortDirection === this.host.sortDirection &&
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
    const epoch = this.host.workspace.workspaceEpoch;
    const page = await this.host.api.queryRegister(request);
    this.rememberRows(page.rows, page.snapshotVersion, epoch);
    return page;
  }

  // Compatibility for an injected client without readWindow. Never combine versions.
  private async legacyRange(request: RegisterPageRequest, current: () => boolean) {
    const page = await this.host.api.queryRegister(request);
    if (!current() || !page.totalCount || request.offset < page.totalCount) return page;
    const offset = Math.floor((page.totalCount - 1) / request.limit) * request.limit;
    return this.host.api.queryRegister({ ...request, offset });
  }

  private windowRows(page: RegisterPageResponse, selected?: RegisterWindowResponse['selected']) {
    const rows = new Map<number, RegisterRowDto>();
    page.rows.forEach((row, i) => rows.set(page.offset + i, row));
    if (selected && !rows.has(selected.index)) rows.set(selected.index, selected.row);
    this.rememberRows(rows.values(), page.snapshotVersion, this.host.workspace.workspaceEpoch);
    return rows;
  }

  async loadPageChunksQuietly(startIndex: number, endIndex: number): Promise<boolean> {
    if (this.host.registerTotalCount === 0 || endIndex < startIndex) return true;
    const gen = this.registerGen;
    const scopeKey = this.currentDraftChunkScopeKey;
    const { filter: filterSnapshot, sortDirection: sortSnapshot, current } = this.registerQuery();
    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.host.registerTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (chunkLoaded(this.host.registerRows, offset, this.host.registerTotalCount)) continue;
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
        if (gen !== this.registerGen || !current()) return false;
        if (res.snapshotVersion === this.host.registerLoadedVersion) {
          const next = new Map(this.host.registerRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.host.registerRows = next;
          this.host.registerTotalCount = res.totalCount;
        }
      } catch {
        if (gen === this.registerGen) {
          this.host.failedDraftChunkPageKey = scopeKey;
        }
        return false;
      }
    }
    return true;
  }

  async refreshRegisterViews(preserve: boolean) {
    const { current } = this.registerQuery();
    const version = this.host.summary?.snapshotVersion;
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
    this.host.registerAccountStats = undefined;
    this.registerGen++;
    this.inflightPages.clear();
    this.visibleRange = null;
    if (this.host.registerRows.size > 0) {
      this.host.registerRows = new Map();
    }
  }

  async refreshFilteredViews(errorPrefix: string, preserveWindow = false): Promise<void> {
    if (!preserveWindow) {
      this.host.selectedRowIndex = 0;
      this.host.archiveMonthSelectedIndex = 0;
      this.host.manualBooksOverride = false;
    }
    const errGen = ++this.host.notifications.refreshErrGen;
    this.host.dashboard.invalidate(false);
    this.host.analytics.cancelAnalytics();
    try {
      await Promise.all([
        this.host.dashboard.refreshCatalog(false),
        this.host.dashboard.readActiveDashboard(),
        this.refreshRegisterViews(preserveWindow),
        this.host.analytics.refreshActiveAnalytics(),
      ]);
      this.host.notifications.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        `${errorPrefix}: ${this.host.notifications.errMsg(err)}`,
      );
    }
  }

  async syncRegisterForActiveView(): Promise<void> {
    const errGen = ++this.host.notifications.refreshErrGen;
    try {
      if (this.needsArchiveIndex && (this.archiveIndexStale || !this.host.archiveIndex)) {
        await this.refreshArchiveState(true);
      }
      if (this.needsFlatRegister) {
        if (
          this.flatRegisterStale ||
          (this.host.registerTotalCount > 0 && this.host.registerRows.size === 0)
        ) {
          if (this.host.navigation.restoring) await this.reloadRegisterPreservingWindow();
          else await this.reloadRegisterFromStart(false);
        }
      } else {
        this.markFlatRegisterStaleAndRelease();
      }
      if (!this.isBookshelfActive && this.host.openArchiveMonth !== null) {
        this.closeArchiveMonth();
      }
      this.host.notifications.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Failed to load register view: {0}', this.host.notifications.errMsg(err)),
      );
    }
  }

  async setAsOfDate(date: IsoDate): Promise<void> {
    if (date !== this.host.asOfDate) this.host.navigation.rememberView();
    const wasDefaultDateTo = this.host.filter.dateTo === this.defaultDateTo;
    this.host.asOfDate = date;
    this.host.filter = this.boundedFilter(
      wasDefaultDateTo ? { ...this.host.filter, dateTo: this.defaultDateTo } : this.host.filter,
    );
    this.host.analytics.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(
      t('Failed to load workspace as of {0}', this.effectiveAsOfDate),
    );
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
    const next = this.boundedFilter({ ...this.host.filter, ...patch });
    if (
      (Object.keys(patch) as (keyof RegisterFilter)[]).some(
        (key) => next[key] !== this.host.filter[key],
      )
    ) {
      this.host.navigation.rememberView();
    }
    await this.applyFilter(next);
  }

  async applyFilter(next: RegisterFilter): Promise<void> {
    this.host.filter = next;
    this.host.analytics.clampAnalyticsActivityYear();
    await this.refreshFilteredViews(t('Failed to apply global filter'));
  }

  async resetFilter(): Promise<void> {
    this.host.filterResetSeq++;
    await this.setFilter({ ...EMPTY_REGISTER_FILTER, dateTo: this.defaultDateTo });
  }

  async resetFilterBar(): Promise<void> {
    this.host.filterResetSeq++;
    if (!this.hasFilterBarFilter && this.host.filter.tagScope === 'effective') return;
    await this.setFilter({
      ...EMPTY_REGISTER_FILTER,
      dateTo: this.defaultDateTo,
    });
  }

  async resetAccountTreeFilter(): Promise<void> {
    this.host.accountTreeSearch = '';
    if (!this.host.filter.accountPrefix) {
      return;
    }
    await this.setFilter({ accountPrefix: null });
  }

  async toggleSortDirection(): Promise<void> {
    this.host.sortDirection = this.host.sortDirection === 'desc' ? 'asc' : 'desc';
    this.host.selectedRowIndex = 0;
    this.host.archiveMonthSelectedIndex = 0;
    this.archiveMonthVisibleRange = null;
    this.pendingScrollReset = true;
    const errGen = ++this.host.notifications.refreshErrGen;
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
      if (applied) this.host.notifications.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Failed to sort register: {0}', this.host.notifications.errMsg(err)),
      );
    }
  }

  setRegisterViewPref(mode: RegisterViewMode): Promise<void> {
    const wasAutoFlattened = this.isArchiveAutoFlattened;
    this.host.registerViewPref = mode;
    this.host.manualBooksOverride = mode === 'books' && wasAutoFlattened;
    writePreference(REGISTER_VIEW_STORAGE_KEY, mode);
    if (mode === 'days') {
      this.closeArchiveMonth();
    }
    return this.syncRegisterForActiveView();
  }

  overrideAutoFlattenToBooks(): Promise<void> {
    this.host.registerViewPref = 'books';
    this.host.manualBooksOverride = true;
    writePreference(REGISTER_VIEW_STORAGE_KEY, 'books');
    return this.syncRegisterForActiveView();
  }

  setArchiveYear(year: number): void {
    if (this.host.activeArchiveYear === year) return;
    this.host.activeArchiveYear = year;
    this.closeArchiveMonth();
  }

  closeArchiveMonth(): void {
    this.archiveMonthGen++;
    this.archiveMonthInflight.clear();
    this.archiveMonthVisibleRange = null;
    this.host.openArchiveMonth = null;
    this.host.archiveMonthRows = new Map();
    this.host.archiveMonthTotalCount = 0;
    this.host.archiveMonthLoadedVersion = 0;
    this.host.archiveMonthLoading = false;
    this.host.archiveMonthError = null;
    this.host.archiveMonthSelectedIndex = 0;
  }

  openArchiveMonthBook(yearMonth: string): Promise<void> {
    return this.loadArchiveMonth(yearMonth, true);
  }

  async toggleArchiveMonth(yearMonth: string): Promise<void> {
    if (this.host.openArchiveMonth === yearMonth) {
      this.closeArchiveMonth();
      return;
    }
    await this.openArchiveMonthBook(yearMonth);
  }

  private willIndexAutoFlatten(idx: RegisterArchiveIndexDto): boolean {
    if (this.host.registerViewPref !== 'books' || this.host.manualBooksOverride) return false;
    if (!this.hasActiveFilter) return false;
    if (idx.totalCount === 0) return false;
    return idx.totalCount <= ARCHIVE_AUTO_FLATTEN_MAX_ROWS || idx.months.length <= 1;
  }

  async refreshArchiveState(preserveWindow = true, expected?: number): Promise<boolean> {
    const idxGen = ++this.archiveIndexGen;
    const monthGen = ++this.archiveMonthGen;
    this.archiveMonthInflight.clear();
    const { filter, sortDirection, current } = this.registerQuery();
    const ym = this.host.activePage === 'transactions' ? this.host.openArchiveMonth : null;
    const cursor = preserveWindow ? this.host.archiveMonthSelectedIndex : 0;
    const selectedId =
      ym && preserveWindow ? registerId(this.host.archiveMonthRows.get(cursor)) : undefined;
    const range = registerWindow(preserveWindow ? this.archiveMonthVisibleRange : null, cursor);
    const valid = () =>
      current() && idxGen === this.archiveIndexGen && monthGen === this.archiveMonthGen;
    let index: RegisterArchiveIndexDto | undefined;
    let page: RegisterPageResponse | undefined;
    let selected: RegisterWindowResponse['selected'];
    if (this.host.api.readRegisterWindow) {
      const result = await this.host.api.readRegisterWindow({
        filter,
        sortDirection,
        limit: 0,
        selectedId,
        includeArchiveIndex: true,
        expandedMonths: ym ? [{ yearMonth: ym, ...range }] : [],
      });
      if (!valid()) return false;
      index = result.archiveIndex;
      if (!index || index.snapshotVersion !== result.snapshotVersion)
        throw Error(t('Archive snapshot kept changing during refresh; please retry'));
      page = result.months.find((month) => month.yearMonth === ym)?.page;
      // The selected position is global. Month buckets follow display order.
      if (result.selected && getRowDate(result.selected.row)?.slice(0, 7) === ym) {
        let local = result.selected.index;
        for (const bucket of index.months) {
          if (bucket.yearMonth === ym) break;
          local -= bucket.txCount + bucket.balanceCount;
        }
        selected = { index: local, row: result.selected.row };
      }
    } else {
      index = await this.host.api.getRegisterArchiveIndex({ filter, sortDirection });
      if (!valid()) return false;
      if (ym && !this.willIndexAutoFlatten(index) && index.months.some((m) => m.yearMonth === ym)) {
        page = await this.legacyRange(
          {
            filter: clampFilterToMonth(filter, ym),
            sortDirection,
            ...range,
          },
          valid,
        );
        if (!valid()) return false;
      }
    }
    if (expected !== undefined && index.snapshotVersion !== expected)
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));
    const keep =
      ym && !this.willIndexAutoFlatten(index) && index.months.some((m) => m.yearMonth === ym);
    if (keep && (!page || page.snapshotVersion !== index.snapshotVersion))
      throw Error(t('Archive snapshot kept changing during refresh; please retry'));
    batch(() => {
      this.host.archiveIndex = index;
      this.host.archiveIndexLoadedVersion = index.snapshotVersion;
      this.archiveIndexStale = false;
      this.syncArchiveYearSelection(index);
      if (!keep || !page) {
        if (this.host.openArchiveMonth !== null) this.closeArchiveMonth();
        return;
      }
      // A draft can close before the index contains the newly created year.
      // Publish the year with its committed book and rows.
      this.host.activeArchiveYear = Number(ym.slice(0, 4));
      this.host.archiveMonthRows = this.windowRows(page, selected);
      this.host.archiveMonthTotalCount = page.totalCount;
      this.host.archiveMonthLoadedVersion = page.snapshotVersion;
      this.host.archiveMonthLoading = false;
      this.host.archiveMonthError = null;
      const next =
        this.host.archiveMonthSelectedIndex === cursor
          ? (selected?.index ?? cursor)
          : this.host.archiveMonthSelectedIndex;
      this.host.archiveMonthSelectedIndex = Math.max(0, Math.min(next, page.totalCount - 1));
      this.archiveMonthVisibleRange = clampRange(this.archiveMonthVisibleRange, page.totalCount);
    });
    return true;
  }

  private syncArchiveYearSelection(res: RegisterArchiveIndexDto): void {
    if (res.years.length === 0) {
      if (
        !this.host.activeDraftDate ||
        this.hasSliceFilter ||
        this.isDraftDateOutOfRegisterSpan(this.host.activeDraftDate)
      ) {
        this.host.activeArchiveYear = null;
      }
      return;
    }
    const keepTemporaryDraftYear =
      this.host.activeDraftDate !== null &&
      !this.hasSliceFilter &&
      !this.isDraftDateOutOfRegisterSpan(this.host.activeDraftDate) &&
      this.host.activeArchiveYear === Number(this.host.activeDraftDate.slice(0, 4));
    if (
      !keepTemporaryDraftYear &&
      (this.host.activeArchiveYear === null || !res.years.includes(this.host.activeArchiveYear))
    ) {
      this.host.activeArchiveYear = res.years[0] ?? null;
    }
  }

  async refreshArchiveIndex(): Promise<void> {
    await this.refreshArchiveState(true);
  }

  async reloadOpenArchiveMonth(): Promise<void> {
    const ym = this.host.openArchiveMonth;
    if (!ym) {
      this.host.archiveMonthRows = new Map();
      this.host.archiveMonthTotalCount = 0;
      this.host.archiveMonthLoading = false;
      this.host.archiveMonthError = null;
      return;
    }
    await this.loadArchiveMonth(ym, false);
  }

  private async loadArchiveMonth(ym: string, opening: boolean): Promise<void> {
    const { filter, sortDirection: sortSnapshot, current } = this.registerQuery();
    const gen = ++this.archiveMonthGen;
    let errorGeneration = gen;
    const errGen = this.host.notifications.refreshErrGen;
    this.archiveMonthInflight.clear();
    // Publish the month and rows together on fast reads. Slow reads can show
    // the empty book next frame, never the previous month's transactions.
    const showMonth = () => {
      if (!opening) return;
      opening = false;
      const year = Number(ym.slice(0, 4));
      if (Number.isInteger(year)) this.host.activeArchiveYear = year;
      this.archiveMonthVisibleRange = null;
      this.host.openArchiveMonth = ym;
      this.host.archiveMonthRows = new Map();
      this.host.archiveMonthTotalCount = 0;
      this.host.archiveMonthLoadedVersion = 0;
      this.host.archiveMonthSelectedIndex = 0;
      this.host.archiveMonthOpenSeq++;
    };
    const loading = () =>
      batch(() => {
        if (gen !== this.archiveMonthGen || !current()) return;
        showMonth();
        this.host.archiveMonthLoading = true;
        this.host.archiveMonthError = null;
      });
    // A committed cross-month receipt can race the summary-triggered refresh.
    // Publish its target before either request chooses the expanded month.
    if (opening && this.host.workspace.snapshotVersion > this.host.archiveIndexLoadedVersion)
      loading();
    const cancelLoading = this.loadingFrame.schedule(loading);
    const monthFilter = clampFilterToMonth(filter, ym);

    try {
      const res = await this.readRegisterPage({
        filter: monthFilter,
        offset: 0,
        limit: PAGE_SIZE,
        sortDirection: sortSnapshot,
      });
      if (gen !== this.archiveMonthGen || !current()) return;
      if (
        this.host.archiveIndexLoadedVersion > 0 &&
        res.snapshotVersion !== this.host.archiveIndexLoadedVersion
      ) {
        // Snapshot moved since archive index loaded; converge index + month atomically.
        loading();
        const refresh = this.refreshArchiveState(false);
        errorGeneration = this.archiveMonthGen;
        await refresh;
        return;
      }
      const next = new Map<number, RegisterRowDto>();
      res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
      batch(() => {
        showMonth();
        this.host.archiveMonthLoading = false;
        this.host.archiveMonthRows = next;
        this.host.archiveMonthTotalCount = res.totalCount;
        this.host.archiveMonthLoadedVersion = res.snapshotVersion;
        this.host.archiveMonthError = null;
        if (res.totalCount === 0) {
          this.host.archiveMonthSelectedIndex = 0;
        } else if (this.host.archiveMonthSelectedIndex >= res.totalCount) {
          this.host.archiveMonthSelectedIndex = Math.max(0, res.totalCount - 1);
        }
      });
    } catch (err) {
      if (errorGeneration === this.archiveMonthGen && current())
        batch(() => {
          showMonth();
          this.host.archiveMonthLoading = false;
          const msg = this.host.notifications.errMsg(err);
          this.host.archiveMonthError = msg;
          this.host.notifications.setRefreshErrorGuarded(
            errGen,
            t('Failed to load {0} ledger: {1}', ym, msg),
          );
        });
    } finally {
      cancelLoading();
    }
  }

  private async loadArchiveMonthChunksQuietly(
    startIndex: number,
    endIndex: number,
  ): Promise<boolean> {
    const ym = this.host.openArchiveMonth;
    if (!ym || this.host.archiveMonthTotalCount === 0 || endIndex < startIndex) return true;
    const gen = this.archiveMonthGen;
    const { filter, sortDirection: sortSnapshot, current } = this.registerQuery();
    const monthFilter = clampFilterToMonth(filter, ym);

    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      Math.floor(Math.max(0, this.host.archiveMonthTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (chunkLoaded(this.host.archiveMonthRows, offset, this.host.archiveMonthTotalCount))
        continue;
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
        if (gen !== this.archiveMonthGen || this.host.openArchiveMonth !== ym || !current())
          return false;
        if (res.snapshotVersion === this.host.archiveMonthLoadedVersion) {
          const next = new Map(this.host.archiveMonthRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.host.archiveMonthRows = next;
          this.host.archiveMonthTotalCount = res.totalCount;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  async ensureArchiveMonthRangeLoaded(startIndex: number, endIndex: number): Promise<void> {
    if (!this.needsOpenArchiveMonth || this.host.navigation.restoring) return;
    const ym = this.host.openArchiveMonth;
    if (!ym || this.host.archiveMonthTotalCount === 0) return;
    const safeStart = Math.max(0, startIndex);
    const safeEnd = Math.max(safeStart, endIndex);
    this.archiveMonthVisibleRange = { start: safeStart, end: safeEnd };
    const gen = this.archiveMonthGen;
    const errGen = this.host.notifications.refreshErrGen;
    let errorGeneration = gen;
    const { filter, sortDirection: sortSnapshot, current } = this.registerQuery();
    const monthFilter = clampFilterToMonth(filter, ym);

    const startPage = Math.max(0, Math.floor(safeStart / PAGE_SIZE));
    const endPage = Math.min(
      startPage + WINDOW_PAGES - 1,
      Math.floor(Math.max(0, this.host.archiveMonthTotalCount - 1) / PAGE_SIZE),
      Math.floor(safeEnd / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (chunkLoaded(this.host.archiveMonthRows, offset, this.host.archiveMonthTotalCount))
        continue;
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
        if (gen !== this.archiveMonthGen || this.host.openArchiveMonth !== ym || !current()) return;
        if (res.snapshotVersion !== this.host.archiveMonthLoadedVersion) {
          const refresh = this.refreshArchiveState();
          errorGeneration = this.archiveMonthGen;
          await refresh;
          return;
        }
        batch(() => {
          const next = new Map(this.host.archiveMonthRows);
          res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
          this.host.archiveMonthRows = next;
          this.host.archiveMonthTotalCount = res.totalCount;
        });
      } catch (err) {
        if (current() && errorGeneration === this.archiveMonthGen) {
          this.host.notifications.setRefreshErrorGuarded(
            errGen,
            t('Failed to load month page: {0}', this.host.notifications.errMsg(err)),
          );
        }
      }
    }
  }

  async setRegisterPage(page: number): Promise<void> {
    const maxPage = Math.max(0, this.registerTotalPages - 1);
    const targetPage = Math.max(0, Math.min(Math.floor(page), maxPage));
    const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
    if (
      targetPage === this.host.registerPage &&
      chunkLoaded(this.host.registerRows, pageStart, this.host.registerTotalCount)
    ) {
      return;
    }
    this.host.registerPage = targetPage;
    this.host.selectedRowIndex = pageStart;
    this.pendingScrollReset = true;
    const errGen = ++this.host.notifications.refreshErrGen;
    try {
      const applied = await this.reloadRegisterFromStart(false);
      if (applied) this.host.notifications.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Failed to load register page: {0}', this.host.notifications.errMsg(err)),
      );
    }
  }

  async reloadRegisterFromStart(resetPage = true, expected?: number): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();
    this.visibleRange = null;
    this.pendingScrollReset = true;
    if (resetPage) {
      this.host.registerPage = 0;
    }

    const { filter: filterSnapshot, sortDirection: sortSnapshot, current } = this.registerQuery();
    let targetPage = Math.max(0, this.host.registerPage);
    let offset = targetPage * REGISTER_VIEW_PAGE_SIZE;

    let res = await this.readRegisterPage({
      filter: filterSnapshot,
      offset,
      limit: PAGE_SIZE,
      sortDirection: sortSnapshot,
    });

    if (gen !== this.registerGen || !current()) {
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
      if (gen !== this.registerGen || !current()) {
        return false;
      }
    }

    if (expected !== undefined && res.snapshotVersion !== expected)
      throw Error(t('Register snapshot kept changing during refresh; please retry'));
    const next = new Map<number, RegisterRowDto>();
    res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
    batch(() => {
      this.host.registerRows = next;
      this.host.registerTotalCount = res.totalCount;
      this.host.registerPage = targetPage;
      this.host.registerFinalBalance = res.finalBalance;
      this.host.registerAccountStats = res.accountStats;
      this.host.registerLoadedVersion = res.snapshotVersion;
      this.flatRegisterStale = false;
      const pageStart = targetPage * REGISTER_VIEW_PAGE_SIZE;
      const pageEnd = Math.min(res.totalCount, pageStart + REGISTER_VIEW_PAGE_SIZE);
      if (res.totalCount === 0) {
        this.host.selectedRowIndex = 0;
      } else if (this.host.selectedRowIndex < pageStart || this.host.selectedRowIndex >= pageEnd) {
        this.host.selectedRowIndex = pageStart;
      }
      this.pendingScrollReset = false;
      this.host.selectionNavSeq++;
    });
    return true;
  }

  async reloadRegisterPreservingWindow(expected?: number): Promise<boolean> {
    const gen = ++this.registerGen;
    this.inflightPages.clear();
    const { filter, sortDirection, current } = this.registerQuery();
    const cursor = this.pendingScrollReset ? 0 : this.host.selectedRowIndex;
    const selectedId = this.pendingScrollReset
      ? undefined
      : registerId(this.host.registerRows.get(cursor));
    const range = registerWindow(this.pendingScrollReset ? null : this.visibleRange, cursor);
    const request = { filter, sortDirection, ...range };
    const valid = () => gen === this.registerGen && current();
    const result: RegisterWindowResponse = this.host.api.readRegisterWindow
      ? await this.host.api.readRegisterWindow({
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
      this.host.selectedRowIndex === cursor
        ? (selected?.index ?? cursor)
        : this.host.selectedRowIndex;
    batch(() => {
      this.host.registerRows = this.windowRows(result, selected);
      this.host.registerTotalCount = totalCount;
      this.host.selectedRowIndex = Math.max(0, Math.min(next, totalCount - 1));
      this.host.registerPage = Math.floor(this.host.selectedRowIndex / REGISTER_VIEW_PAGE_SIZE);
      this.host.registerFinalBalance = result.finalBalance;
      this.host.registerAccountStats = result.accountStats;
      this.host.registerLoadedVersion = result.snapshotVersion;
      this.flatRegisterStale = false;
      this.visibleRange = clampRange(this.visibleRange, totalCount);
      if (this.pendingScrollReset) {
        this.pendingScrollReset = false;
        this.visibleRange = null;
        this.host.selectionNavSeq++;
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
      if (
        this.host.navigation.restoring ||
        !this.needsFlatRegister ||
        (page && page !== this.host.activePage)
      )
        return;
    }
    const safeStart = Math.max(0, startIndex);
    const safeEnd = Math.max(safeStart, endIndex);
    this.visibleRange = { start: safeStart, end: safeEnd };
    if (this.host.registerTotalCount === 0) return;
    const gen = this.registerGen;
    const errGen = this.host.notifications.refreshErrGen;
    let errorGeneration = gen;
    const { filter: filterSnapshot, sortDirection: sortSnapshot, current } = this.registerQuery();

    const startPage = Math.max(0, Math.floor(startIndex / PAGE_SIZE));
    const endPage = Math.min(
      // Virtualizer callbacks are bounded. Explicit range reads can span multiple windows.
      throwOnError ? Infinity : startPage + WINDOW_PAGES - 1,
      Math.floor(Math.max(0, this.host.registerTotalCount - 1) / PAGE_SIZE),
      Math.floor(endIndex / PAGE_SIZE),
    );

    for (let page = startPage; page <= endPage; page++) {
      const offset = page * PAGE_SIZE;
      if (chunkLoaded(this.host.registerRows, offset, this.host.registerTotalCount)) continue;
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
        if (gen !== this.registerGen || !current()) return;
        if (res.snapshotVersion !== this.host.registerLoadedVersion) {
          const refresh = this.reloadRegisterPreservingWindow();
          errorGeneration = this.registerGen;
          await refresh;
          return;
        }
        const next = new Map(this.host.registerRows);
        res.rows.forEach((row, idx) => next.set(res.offset + idx, row));
        batch(() => {
          this.host.registerRows = next;
          this.host.registerTotalCount = res.totalCount;
        });
      } catch (err) {
        if (current() && errorGeneration === this.registerGen) {
          if (throwOnError) {
            throw err;
          }
          this.host.notifications.setRefreshErrorGuarded(
            errGen,
            t('Failed to load register page: {0}', this.host.notifications.errMsg(err)),
          );
        }
      }
    }
  }

  getRowAt(index: number): RegisterRowDto | null {
    return this.host.registerRows.get(index) ?? null;
  }

  getSelectedRow(): RegisterRowDto | null {
    if (this.isBookshelfActive) {
      if (!this.host.openArchiveMonth) return null;
      return this.host.archiveMonthRows.get(this.host.archiveMonthSelectedIndex) ?? null;
    }
    return this.getRowAt(this.host.selectedRowIndex);
  }

  getSelectedRowDate(): IsoDate | null {
    const row = this.getSelectedRow();
    return row ? getRowDate(row) : null;
  }

  moveSelection(delta: number): void {
    if (this.isBookshelfActive) {
      if (!this.host.openArchiveMonth || this.host.archiveMonthTotalCount === 0) return;
      const next = Math.max(
        0,
        Math.min(this.host.archiveMonthTotalCount - 1, this.host.archiveMonthSelectedIndex + delta),
      );
      this.host.archiveMonthSelectedIndex = next;
      this.host.selectionNavSeq++;
      return;
    }
    if (this.host.registerTotalCount === 0) return;
    const minIdx = this.registerPageStart;
    const maxIdx = Math.max(minIdx, this.registerPageEnd - 1);
    const next = Math.max(minIdx, Math.min(maxIdx, this.host.selectedRowIndex + delta));
    this.host.selectedRowIndex = next;
    this.pendingScrollReset = false;
    this.host.selectionNavSeq++;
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
      if (!this.host.openArchiveMonth || this.host.archiveMonthTotalCount === 0) return null;
      return {
        rows: this.host.archiveMonthRows,
        minIdx: 0,
        maxIdx: this.host.archiveMonthTotalCount,
        selectedIdx: this.host.archiveMonthSelectedIndex,
        setSelectedIdx: (next) => {
          this.host.archiveMonthSelectedIndex = next;
          this.host.selectionNavSeq++;
        },
        loadChunk: (s, e) => this.loadArchiveMonthChunksQuietly(s, e),
      };
    }
    if (this.host.registerTotalCount === 0) return null;
    return {
      rows: this.host.registerRows,
      minIdx: this.registerPageStart,
      maxIdx: Math.max(this.registerPageStart, this.registerPageEnd),
      selectedIdx: this.host.selectedRowIndex,
      setSelectedIdx: (next) => {
        this.host.selectedRowIndex = next;
        this.pendingScrollReset = false;
        this.host.selectionNavSeq++;
      },
      loadChunk: (s, e) => this.loadPageChunksQuietly(s, e),
    };
  }

  moveSelectionByDay(dayDelta: -1 | 1): void {
    const res = this.tryStepByDay(dayDelta);
    if (res.kind === 'needs-load') {
      void this.loadAndMoveSelectionByDay(dayDelta);
    }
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

  captureNavigation() {
    return this.isRegisterActive
      ? {
          sortDirection: this.host.sortDirection,
          registerPage: this.host.registerPage,
          selectedRowIndex: this.host.selectedRowIndex,
          visibleRange: this.visibleRange,
          dayRowLimits: this.host.dayRowLimits,
          manualBooksOverride: this.host.manualBooksOverride,
          activeArchiveYear: this.host.activeArchiveYear,
          openArchiveMonth: this.host.openArchiveMonth,
          archiveMonthSelectedIndex: this.host.archiveMonthSelectedIndex,
          archiveMonthVisibleRange: this.archiveMonthVisibleRange,
        }
      : null;
  }
  prepareRestore(target: ReturnType<RegisterStore['captureNavigation']>, sameQuery: boolean) {
    const registerChanged =
      target &&
      (target.sortDirection !== this.host.sortDirection ||
        target.registerPage !== this.host.registerPage);
    if (!sameQuery || registerChanged) {
      // Cancel outstanding reads before exposing a different filter, sort or page.
      this.markFlatRegisterStaleAndRelease();
      this.archiveIndexGen++;
      this.archiveIndexStale = true;
      this.closeArchiveMonth();
    }
    this.pendingScrollReset = false;
  }
  restoreNavigation(target: ReturnType<RegisterStore['captureNavigation']>) {
    if (target) {
      const monthChanged = this.host.openArchiveMonth !== target.openArchiveMonth;
      const { visibleRange, archiveMonthVisibleRange, ...fields } = target;
      Object.assign(this.host, fields);
      this.visibleRange = visibleRange;
      this.archiveMonthVisibleRange = archiveMonthVisibleRange;
      if (this.host.registerViewPref === 'days') {
        this.host.manualBooksOverride = false;
        if (this.host.openArchiveMonth) this.closeArchiveMonth();
      } else if (monthChanged && this.host.openArchiveMonth) {
        this.archiveIndexStale = true;
      }
    }
  }
  dispose() {
    this.loadingFrame.cancel();
    this.archiveIndexGen++;
    this.archiveMonthGen++;
    this.markFlatRegisterStaleAndRelease();
    this.archiveMonthInflight.clear();
    this.archiveIndexStale = true;
    this.archiveMonthVisibleRange = null;
    this.pendingScrollReset = false;
    this.dayNavInFlight = false;
  }
}
