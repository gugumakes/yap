import { getLedgerClient, setDemoHealthMode } from '../api/client';
import type { DemoHealthMode } from '../api/mockBackend';
import {
  EMPTY_REGISTER_FILTER,
  type AccountTreeNodeDto,
  type AutocompleteCatalogDto,
  type CreateBalanceAssertionInput,
  type CreateTransactionsBatchInput,
  type CurrencyAmount,
  type EntityId,
  type IsoDate,
  type LedgerApi,
  type OverviewDto,
  type RegisterFilter,
  type RegisterFilterOptions,
  type RegisterPageResponse,
  type RegisterRowDto,
  type SyncFxRatesResultDto,
  type TransactionDto,
  type UpsertTransactionInput,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from '../api/types';
import { currentMonthIso, isValidIsoDate, todayIso } from '../lib/date';
import { detectKnownOwners, getRowDate, OWNER_TAB_ALL } from '../lib/ledger/account';
import { buildRefundDraft } from '../lib/ledger/links';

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
      refundLink?: string | null;
    }
  | { kind: 'balance'; seq: number; defaultAccount: string | null }
  | { kind: 'posting-actions'; seq: number; transaction: TransactionDto }
  | { kind: 'installment'; seq: number; transaction: TransactionDto; postingIndex: number }
  | { kind: 'repeat'; seq: number; transaction: TransactionDto; postingIndex: number };

export type AppPage = 'dashboard' | 'transactions' | 'accounts';

export interface ToastNotice {
  id: number;
  tone: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface DraftDatePreviewState {
  date: IsoDate;
  totalCount: number;
  rows: RegisterRowDto[];
  loading: boolean;
  error: string | null;
}

export interface PastedSlipFeedback {
  id: EntityId | null;
  date: IsoDate;
  memo: string;
  seq: number;
}

const PAGE_SIZE = 200;
const EMPTY_OWNER_EMOJIS: Readonly<Record<string, string>> = {};
const EMPTY_OWNERS: ReadonlySet<string> = new Set();
export const REGISTER_VIEW_PAGE_SIZE = 1000;

export class LedgerStore {
  readonly api: LedgerApi;

  summary = $state.raw<WorkspaceSummaryDto | null>(null);
  overview = $state.raw<OverviewDto | null>(null);
  accountTree = $state.raw<AccountTreeNodeDto[]>([]);
  catalog = $state.raw<AutocompleteCatalogDto>({
    accounts: [],
    payees: [],
    tags: [],
    projects: [],
    currencies: ['CNY', 'USD'],
  });

  activePage = $state<AppPage>('dashboard');
  accountsOwnerTab = $state<string>(OWNER_TAB_ALL);
  readonly ownerMode = $derived(this.summary?.ownerMode ?? false);
  readonly ownerEmojis = $derived(
    (this.ownerMode ? this.summary?.ownerEmojis : undefined) ?? EMPTY_OWNER_EMOJIS,
  );
  readonly knownOwners = $derived(
    this.ownerMode ? detectKnownOwners(this.catalog.accounts, this.ownerEmojis) : EMPTY_OWNERS,
  );

  asOfDate = $state<IsoDate>(todayIso());
  overviewMonth = $state<string>(currentMonthIso());

  filter = $state<RegisterFilter>({ ...EMPTY_REGISTER_FILTER, dateTo: todayIso() });
  readonly registerCutoff = $derived(this.asOfDate === todayIso() ? null : this.asOfDate);
  readonly defaultDateTo = $derived<IsoDate>(this.registerCutoff ?? todayIso());
  readonly effectiveAsOfDate = $derived<IsoDate>(this.filter.dateTo ?? this.asOfDate);
  private readonly effectiveCutoff = $derived<IsoDate | null>(
    this.registerCutoff ?? (this.filter.dateTo !== this.defaultDateTo ? this.filter.dateTo : null),
  );
  readonly isRegisterActive = $derived(
    this.activePage === 'transactions' ||
      (this.activePage === 'accounts' && this.filter.accountPrefix !== null),
  );
  private options = $state.raw<RegisterFilterOptions | null>(null);
  private optionsGen = 0;
  readonly periodAccounts = $derived.by(() => {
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
  readonly filterCatalog = $derived.by(() => {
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

  /** Monotonic counter incremented on filter resets so FilterBar cancels pending search debounce even when committed search was null */
  filterResetSeq = $state<number>(0);
  /** Monotonic counter incremented on double-ESC so AccountsPage clears its local account search */
  accountTreeFilterResetSeq = $state<number>(0);
  sortDirection = $state<'desc' | 'asc'>('desc');

  registerFinalBalance = $state.raw<CurrencyAmount[] | undefined>();
  registerTotalCount = $state<number>(0);
  registerPage = $state<number>(0);
  readonly registerTotalPages = $derived(
    Math.max(1, Math.ceil(this.registerTotalCount / REGISTER_VIEW_PAGE_SIZE)),
  );
  readonly registerPageStart = $derived(
    this.registerTotalCount === 0
      ? 0
      : Math.min(this.registerPage * REGISTER_VIEW_PAGE_SIZE, this.registerTotalCount),
  );
  readonly registerPageEnd = $derived(
    Math.min(this.registerTotalCount, this.registerPageStart + REGISTER_VIEW_PAGE_SIZE),
  );
  registerRows = $state.raw<Map<number, RegisterRowDto>>(new Map());
  registerLoadedVersion = $state<number>(0);
  selectedRowIndex = $state<number>(0);
  /** Incremented on explicit keyboard navigation and filter/sort resets so VirtualRegister never yanks scroll on count changes */
  selectionNavSeq = $state<number>(0);

  /** Form modals stay mounted even while Command Palette or Shortcuts Help is toggled on top (P1.7) */
  activeModal = $state<ActiveModal>({ kind: 'none' });
  commandPaletteOpen = $state<boolean>(false);
  shortcutsHelpOpen = $state<boolean>(false);

  /** Live POS printer -> horizontal day-column ledger synchronization state (one-way, zero filter mutation) */
  activeDraftDate = $state<IsoDate | null>(null);
  editingTxId = $state<EntityId | null>(null);
  draftSyncSeq = $state<number | null>(null);
  draftPreviewEnabled = $state<boolean>(false);
  isDraftDirty = $state<boolean>(false);
  discardConfirmOpen = $state<boolean>(false);
  lastPastedTx = $state.raw<PastedSlipFeedback | null>(null);
  tornSlipGhost = $state.raw<PastedSlipFeedback | null>(null);
  draftDatePreview = $state.raw<DraftDatePreviewState | null>(null);
  lastSavedEntityId = $state<EntityId | null>(null);

  loading = $state<boolean>(true);
  busy = $state<boolean>(false);
  fxSyncing = $state<boolean>(false);
  switchingWorkspace = $state(false);
  lastFxSync = $state.raw<SyncFxRatesResultDto | null>(null);
  /** Non-blocking read-refresh error (does not mask an already-persisted mutation, P1.4) */
  refreshError = $state<string | null>(null);
  toasts = $state<ToastNotice[]>([]);
  theme = $state<'light' | 'dark'>('light');
  demoHealthMode = $state<DemoHealthMode>('healthy');

  private nextToastId = 1;
  private nextModalSeq = 1;
  private nextPasteSeq = 1;
  private previewGen = 0;
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingGuardedAction: (() => void) | null = null;
  private dayNavInFlight = false;
  private draftPageResolvingKey: string | null = null;
  private failedDraftChunkPageKey = $state<string | null>(null);
  private tornGhostTimer: ReturnType<typeof setTimeout> | null = null;
  private pastedHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightPages = new Map<string, Promise<RegisterPageResponse>>();
  private unsubEvents: (() => void) | null = null;
  private focusBeforePalette: HTMLElement | null = null;
  private focusBeforeShortcutsHelp: HTMLElement | null = null;
  /** Highest snapshotVersion completely and consistently applied across all views */
  private appliedRefreshVersion = 0;
  /** Active in-flight refresh targets keyed by summaryGen so failures roll back cleanly */
  private inFlightRefreshTargets = new Map<number, number>();
  private suppressSnapshotEvents = false;
  private suppressedSnapshotVersion = 0;
  /** Last visible register row window reported by VirtualRegister / ensureRangeLoaded */
  private visibleRange: { start: number; end: number } | null = null;
  /** Durable scroll-to-row-0 request set by filter/sort resets so background refreshes never swallow it */
  private pendingScrollReset = false;

  // Monotonic async request & validity generation counters (P1.5, P2)
  private summaryGen = 0;
  private healthGen = 0;
  private pendingHealthEvent = $state<{ gen: number; health: WorkspaceHealthDto } | null>(null);
  private overviewGen = 0;
  private treeGen = 0;
  private catalogGen = 0;
  private registerGen = 0;
  private refreshErrGen = 0;

  readonly health = $derived<WorkspaceHealthDto | null>(
    this.summary?.health ?? this.pendingHealthEvent?.health ?? null,
  );
  readonly isMutationsLocked = $derived(this.health?.mutationsLocked ?? false);
  readonly hasSliceFilter = $derived(
    Boolean(
      this.filter.accountPrefix ||
      this.filter.project ||
      this.filter.tag ||
      this.filter.payee ||
      this.filter.link ||
      this.filter.status ||
      this.filter.kind ||
      (this.filter.search && this.filter.search.trim()),
    ),
  );
  readonly hasFilterBarFilter = $derived(
    Boolean(this.filter.dateFrom || this.filter.dateTo !== this.defaultDateTo) ||
      this.hasSliceFilter,
  );
  readonly hasActiveFilter = $derived(this.hasFilterBarFilter);

  constructor(apiOverride?: LedgerApi) {
    this.api = apiOverride ?? getLedgerClient();

    if (typeof window !== 'undefined') {
      const saved = window.localStorage?.getItem('ledger-theme');
      if (saved === 'dark' || saved === 'light') {
        this.theme = saved;
      } else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
        this.theme = 'dark';
      }
      this.applyTheme();
    }
  }

  private applyTheme(): void {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = this.theme;
    }
  }

  toggleTheme(): void {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem('ledger-theme', this.theme);
    }
    this.applyTheme();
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
    const errGen = ++this.refreshErrGen;
    try {
      this.unsubEvents = await this.api.subscribeEvents({
        onSnapshotPublished: (evt) => {
          if (this.suppressSnapshotEvents) {
            this.suppressedSnapshotVersion = Math.max(
              this.suppressedSnapshotVersion,
              evt.snapshotVersion,
            );
            return;
          }
          this.requestRefreshForVersion(
            evt.snapshotVersion,
            'Snapshot updated, but view refresh failed',
          );
        },
        onValidityChanged: (health) => {
          const gen = ++this.healthGen;
          this.pendingHealthEvent = { gen, health };
          if (this.summary) {
            this.summary = { ...this.summary, health };
          }
        },
      });
      // Pass errGen so initial read failures are NOT discarded by double-incrementing refreshErrGen (P2)
      await this.refreshAll(errGen);
    } catch (err) {
      const msg = this.errMsg(err);
      this.setRefreshErrorGuarded(errGen, `Failed to load workspace: ${msg}`);
      this.pushToast('error', `Failed to load workspace: ${msg}`);
    } finally {
      this.loading = false;
    }
  }

  destroy(): void {
    this.unsubEvents?.();
    this.unsubEvents = null;
    this.cancelDraftPreviewTimer();
    if (this.tornGhostTimer !== null) {
      clearTimeout(this.tornGhostTimer);
      this.tornGhostTimer = null;
    }
    if (this.pastedHighlightTimer !== null) {
      clearTimeout(this.pastedHighlightTimer);
      this.pastedHighlightTimer = null;
    }
  }

  private cancelDraftPreviewTimer(): void {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
  }

  readonly isCurrentPageFullyLoaded = $derived.by(() => {
    if (this.registerPageEnd <= this.registerPageStart) return true;
    const firstChunk = Math.floor(this.registerPageStart / PAGE_SIZE);
    const lastChunk = Math.floor((this.registerPageEnd - 1) / PAGE_SIZE);
    for (let p = firstChunk; p <= lastChunk; p++) {
      const probe = Math.max(this.registerPageStart, p * PAGE_SIZE);
      if (!this.registerRows.has(probe)) return false;
    }
    return true;
  });

  readonly hasUnloadedOlderRowsOnPage = $derived.by(() => {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const oldestEdgeIdx =
      this.sortDirection === 'desc' ? this.registerPageEnd - 1 : this.registerPageStart;
    return !this.registerRows.has(oldestEdgeIdx);
  });

  readonly hasUnloadedNewerRowsOnPage = $derived.by(() => {
    if (this.registerPageEnd <= this.registerPageStart) return false;
    if (this.isCurrentPageFullyLoaded) return false;
    const newestEdgeIdx =
      this.sortDirection === 'desc' ? this.registerPageStart : this.registerPageEnd - 1;
    return !this.registerRows.has(newestEdgeIdx);
  });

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
        reqPromise = this.api.queryRegister({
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
    const canLiveInUnloadedGap = onTransactions && this.canDateExistInUnloadedCurrentPage(date);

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

    const outOfSpan = this.isDraftDateOutOfRegisterSpan(date);
    const shouldFetchPreview = this.draftPreviewEnabled && (!onTransactions || outOfSpan);

    if (!shouldFetchPreview) {
      this.cancelDraftPreviewTimer();
      this.previewGen++;
      this.draftDatePreview = null;
      return;
    }

    if (
      this.draftDatePreview?.date === date &&
      !this.draftDatePreview.loading &&
      this.draftDatePreview.error === null
    ) {
      return;
    }

    if (this.draftDatePreview?.date === date && this.draftDatePreview.loading) {
      return;
    }

    this.cancelDraftPreviewTimer();
    const gen = ++this.previewGen;
    this.draftDatePreview = {
      date,
      totalCount: this.draftDatePreview?.date === date ? this.draftDatePreview.totalCount : 0,
      rows: this.draftDatePreview?.date === date ? this.draftDatePreview.rows : [],
      loading: true,
      error: null,
    };

    this.previewDebounceTimer = setTimeout(() => {
      this.previewDebounceTimer = null;
      void this.fetchDraftDatePreview(date, gen);
    }, 120);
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

  private async fetchDraftDatePreview(date: IsoDate, gen: number): Promise<void> {
    try {
      const res = await this.api.queryRegister({
        filter: {
          ...EMPTY_REGISTER_FILTER,
          dateFrom: date,
          dateTo: date,
        },
        offset: 0,
        limit: 50,
        sortDirection: 'desc',
      });
      if (gen !== this.previewGen || this.activeDraftDate !== date) return;
      this.draftDatePreview = {
        date,
        totalCount: res.totalCount,
        rows: res.rows,
        loading: false,
        error: null,
      };
    } catch (err) {
      if (gen !== this.previewGen || this.activeDraftDate !== date) return;
      this.draftDatePreview = {
        date,
        totalCount: 0,
        rows: [],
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
  }

  markJustPasted(date: IsoDate, memo: string, id: EntityId | null = null): void {
    const feedback: PastedSlipFeedback = {
      id,
      date,
      memo,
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
    }, 250);

    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = setTimeout(() => {
      this.pastedHighlightTimer = null;
      if (this.lastPastedTx?.seq === feedback.seq) {
        this.lastPastedTx = null;
      }
    }, 600);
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
    if (this.pendingHealthEvent && this.pendingHealthEvent.gen > startedHealthGen) {
      this.summary = { ...nextSummary, health: this.pendingHealthEvent.health };
    } else if (startedHealthGen !== this.healthGen && this.summary) {
      this.summary = { ...nextSummary, health: this.summary.health };
    } else {
      this.summary = nextSummary;
    }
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
    prefix = 'Failed to refresh view',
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
    );

    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;

    try {
      const [summaryRes, overviewRes, treeRes, catalogRes, optionsRes] = await Promise.allSettled([
        this.api.getWorkspaceSummary(),
        this.api.getOverview({ asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }),
        this.api.getAccountTree({ asOfDate: targetAsOf, filter: globalFilter }),
        this.api.getAutocompleteCatalog(),
        this.refreshFilterOptions(),
      ]);

      const errors: unknown[] = [];

      if (optionsRes.status === 'rejected') errors.push(optionsRes.reason);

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

      let registerApplied = false;
      if (sumGen === this.summaryGen) {
        try {
          registerApplied = await this.reloadRegisterPreservingWindow();
        } catch (err) {
          errors.push(err);
        }
      }

      if (errors.length > 0) {
        throw errors[0];
      }

      if (
        ovGen === this.overviewGen &&
        trGen === this.treeGen &&
        catGen === this.catalogGen &&
        sumGen === this.summaryGen
      ) {
        if (registerApplied && fetchedSummaryVersion !== null) {
          // Never advance appliedRefreshVersion past what ALL reads are guaranteed to reflect:
          // targeted refreshes prove unversioned reads saw >= targetVersion; untargeted refreshes
          // (e.g. Retry) only prove they saw >= preRefreshVersion.
          const upperBound =
            typeof targetVersion === 'number' && targetVersion > 0
              ? targetVersion
              : preRefreshVersion;
          const consistentVersion = Math.min(
            upperBound,
            fetchedSummaryVersion,
            this.registerLoadedVersion,
          );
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

  private async refreshFilteredViews(errorPrefix: string): Promise<void> {
    this.selectedRowIndex = 0;
    const errGen = ++this.refreshErrGen;
    const ovGen = ++this.overviewGen;
    const trGen = ++this.treeGen;
    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;

    try {
      const [applied, overview, tree] = await Promise.all([
        this.reloadRegisterFromStart(),
        this.api.getOverview({ asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }),
        this.api.getAccountTree({ asOfDate: targetAsOf, filter: globalFilter }),
        this.refreshFilterOptions(),
      ]);
      if (ovGen === this.overviewGen) {
        this.overview = overview;
      }
      if (trGen === this.treeGen) {
        this.accountTree = tree;
      }
      if (applied && ovGen === this.overviewGen && trGen === this.treeGen) {
        this.clearRefreshErrorGuarded(errGen);
      }
    } catch (err) {
      if (ovGen === this.overviewGen || trGen === this.treeGen) {
        this.setRefreshErrorGuarded(errGen, `${errorPrefix}: ${this.errMsg(err)}`);
      }
    }
  }

  async setAsOfDate(date: IsoDate): Promise<void> {
    const wasDefaultDateTo = this.filter.dateTo === this.defaultDateTo;
    this.asOfDate = date;
    this.overviewMonth = currentMonthIso(date);
    this.filter = this.boundedFilter(
      wasDefaultDateTo ? { ...this.filter, dateTo: this.defaultDateTo } : this.filter,
    );
    await this.refreshFilteredViews(`Failed to load workspace as of ${this.effectiveAsOfDate}`);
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
    this.filter = this.boundedFilter({ ...this.filter, ...patch });
    await this.refreshFilteredViews('Failed to apply global filter');
  }

  navigate(page: AppPage): void {
    this.activePage = page;
  }

  async drillToTransactions(patch: Partial<RegisterFilter>): Promise<void> {
    this.activePage = 'transactions';
    await this.setFilter(patch);
  }

  async openAccountView(accountName: string): Promise<void> {
    this.activePage = 'accounts';
    if (this.filter.accountPrefix !== accountName) {
      await this.setFilter({ accountPrefix: accountName });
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
    this.accountTreeFilterResetSeq++;
    if (!this.filter.accountPrefix) {
      return;
    }
    await this.setFilter({ accountPrefix: null });
  }

  async toggleSortDirection(): Promise<void> {
    this.sortDirection = this.sortDirection === 'desc' ? 'asc' : 'desc';
    this.selectedRowIndex = 0;
    this.pendingScrollReset = true;
    const errGen = ++this.refreshErrGen;
    try {
      const applied = await this.reloadRegisterFromStart();
      if (applied) this.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, `Failed to sort register: ${this.errMsg(err)}`);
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
      this.setRefreshErrorGuarded(errGen, `Failed to load register page: ${this.errMsg(err)}`);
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

    let res = await this.api.queryRegister({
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
      res = await this.api.queryRegister({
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
    this.registerLoadedVersion = res.snapshotVersion;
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
      throw new Error('Register snapshot kept changing during refresh; please retry');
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
          throw new Error('Register viewport kept moving during refresh; please retry');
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
    if (this.pendingScrollReset) return;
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
        reqPromise = this.api.queryRegister({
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
            throw new Error('Register snapshot changed during fallback page load; please retry');
          }
        }
      } catch (err) {
        if (gen === this.registerGen) {
          if (throwOnError) {
            throw err;
          }
          this.setRefreshErrorGuarded(errGen, `Failed to load register page: ${this.errMsg(err)}`);
        }
      }
    }
  }

  getRowAt(index: number): RegisterRowDto | null {
    return this.registerRows.get(index) ?? null;
  }

  getSelectedRow(): RegisterRowDto | null {
    return this.getRowAt(this.selectedRowIndex);
  }

  getSelectedRowDate(): IsoDate | null {
    const row = this.getSelectedRow();
    return row ? getRowDate(row) : null;
  }

  moveSelection(delta: number): void {
    if (this.registerTotalCount === 0) return;
    const minIdx = this.registerPageStart;
    const maxIdx = Math.max(minIdx, this.registerPageEnd - 1);
    const next = Math.max(minIdx, Math.min(maxIdx, this.selectedRowIndex + delta));
    this.selectedRowIndex = next;
    this.pendingScrollReset = false;
    this.selectionNavSeq++;
  }

  private tryStepByDay(
    dayDelta: -1 | 1,
  ): { kind: 'moved' | 'at-edge' } | { kind: 'needs-load'; missingIdx: number } {
    const minIdx = this.registerPageStart;
    const maxIdx = Math.max(minIdx, this.registerPageEnd);
    if (maxIdx <= minIdx) return { kind: 'at-edge' };
    const clampedCur = Math.max(minIdx, Math.min(maxIdx - 1, this.selectedRowIndex));
    const curRow = this.registerRows.get(clampedCur);
    if (!curRow) return { kind: 'needs-load', missingIdx: clampedCur };
    const curDate = getRowDate(curRow) ?? 'unknown';

    // Always locate curStart (left boundary of current day) to preserve within-day ordinal
    let curStart = clampedCur;
    while (curStart > minIdx) {
      const prev = this.registerRows.get(curStart - 1);
      if (!prev) return { kind: 'needs-load', missingIdx: curStart - 1 };
      if ((getRowDate(prev) ?? 'unknown') !== curDate) break;
      curStart--;
    }
    const ordinal = Math.max(0, clampedCur - curStart);

    if (dayDelta < 0) {
      // Stepping left does NOT require curEnd (right boundary of current day), avoiding wasted rightward chunk loads
      const targetEnd = curStart - 1;
      if (targetEnd < minIdx) return { kind: 'at-edge' };
      const targetEndRow = this.registerRows.get(targetEnd);
      if (!targetEndRow) return { kind: 'needs-load', missingIdx: targetEnd };
      const targetDate = getRowDate(targetEndRow) ?? 'unknown';

      let targetStart = targetEnd;
      while (targetStart > minIdx) {
        const prev = this.registerRows.get(targetStart - 1);
        if (!prev) return { kind: 'needs-load', missingIdx: targetStart - 1 };
        if ((getRowDate(prev) ?? 'unknown') !== targetDate) break;
        targetStart--;
      }
      this.selectedRowIndex = Math.min(targetEnd, targetStart + ordinal);
      this.pendingScrollReset = false;
      this.selectionNavSeq++;
      return { kind: 'moved' };
    }

    // Stepping right: scan right to curEnd, then into the next day up to `ordinal`
    let curEnd = clampedCur;
    while (curEnd + 1 < maxIdx) {
      const next = this.registerRows.get(curEnd + 1);
      if (!next) return { kind: 'needs-load', missingIdx: curEnd + 1 };
      if ((getRowDate(next) ?? 'unknown') !== curDate) break;
      curEnd++;
    }

    const targetStart = curEnd + 1;
    if (targetStart >= maxIdx) return { kind: 'at-edge' };
    const targetStartRow = this.registerRows.get(targetStart);
    if (!targetStartRow) return { kind: 'needs-load', missingIdx: targetStart };
    const targetDate = getRowDate(targetStartRow) ?? 'unknown';

    let targetEnd = targetStart;
    while (targetEnd < targetStart + ordinal && targetEnd + 1 < maxIdx) {
      const next = this.registerRows.get(targetEnd + 1);
      if (!next) return { kind: 'needs-load', missingIdx: targetEnd + 1 };
      if ((getRowDate(next) ?? 'unknown') !== targetDate) break;
      targetEnd++;
    }
    this.selectedRowIndex = targetEnd;
    this.pendingScrollReset = false;
    this.selectionNavSeq++;
    return { kind: 'moved' };
  }

  private async loadAndMoveSelectionByDay(dayDelta: -1 | 1): Promise<void> {
    if (this.dayNavInFlight) return;
    this.dayNavInFlight = true;
    try {
      const maxAttempts = Math.ceil(REGISTER_VIEW_PAGE_SIZE / PAGE_SIZE) + 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = this.tryStepByDay(dayDelta);
        if (res.kind !== 'needs-load') return;

        const ok = await this.loadPageChunksQuietly(res.missingIdx, res.missingIdx);
        if (!ok) return;
      }
    } finally {
      this.dayNavInFlight = false;
    }
  }

  moveSelectionByDay(dayDelta: -1 | 1): void {
    if (this.registerTotalCount === 0) return;
    const res = this.tryStepByDay(dayDelta);
    if (res.kind === 'needs-load') {
      void this.loadAndMoveSelectionByDay(dayDelta);
    }
  }

  // ---- Modals & Command Palette (P1.1 keyed seq, P1.7 palette never unmounts forms) ----

  private openGuardedModal(
    buildModal: (seq: number) => ActiveModal,
    lockedMessage = 'Writes are locked while viewing LKG snapshot.',
    force = false,
  ): boolean {
    if (this.isMutationsLocked) {
      this.pushToast('warning', lockedMessage);
      return false;
    }
    if (!force && this.activeModal.kind === 'transaction' && this.isDraftDirty) {
      this.commandPaletteOpen = false;
      this.shortcutsHelpOpen = false;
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
    this.activeModal = buildModal(this.nextModalSeq++);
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
      'Writes are locked while viewing LKG snapshot. Fix diagnostics first.',
    );
  }

  openEditTransaction(tx: TransactionDto): void {
    this.openGuardedModal(
      (seq) => ({
        kind: 'transaction',
        seq,
        mode: 'edit',
        initial: tx,
      }),
      'Editing is locked while viewing LKG snapshot.',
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
      defaultAccount: defaultAccount ?? this.filter.accountPrefix ?? null,
    }));
  }

  openPostingActions(tx: TransactionDto): void {
    this.openGuardedModal((seq) => ({
      kind: 'posting-actions',
      seq,
      transaction: tx,
    }));
  }

  openRefundTransaction(tx: TransactionDto, businessPostingIndex: number): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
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

  openInstallmentPlan(tx: TransactionDto, businessPostingIndex: number): void {
    this.openGuardedModal((seq) => ({
      kind: 'installment',
      seq,
      transaction: tx,
      postingIndex: businessPostingIndex,
    }));
  }

  openRepeatTransaction(tx: TransactionDto, businessPostingIndex: number): void {
    this.openGuardedModal((seq) => ({
      kind: 'repeat',
      seq,
      transaction: tx,
      postingIndex: businessPostingIndex,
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

  private captureActiveElement(): HTMLElement | null {
    return typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  }

  private restoreFocusTo(target: HTMLElement | null, restoreFocus: boolean): void {
    if (restoreFocus && target && target.isConnected) {
      queueMicrotask(() => {
        if (target.isConnected) target.focus();
      });
    }
  }

  openCommandPalette(): void {
    this.shortcutsHelpOpen = false;
    this.focusBeforePalette = this.captureActiveElement();
    this.commandPaletteOpen = true;
  }

  closeCommandPalette(restoreFocus = true): void {
    this.commandPaletteOpen = false;
    const target = this.focusBeforePalette;
    this.focusBeforePalette = null;
    this.restoreFocusTo(target, restoreFocus);
  }

  openShortcutsHelp(): void {
    this.commandPaletteOpen = false;
    this.focusBeforeShortcutsHelp = this.captureActiveElement();
    this.shortcutsHelpOpen = true;
  }

  closeShortcutsHelp(restoreFocus = true): void {
    this.shortcutsHelpOpen = false;
    const target = this.focusBeforeShortcutsHelp;
    this.focusBeforeShortcutsHelp = null;
    this.restoreFocusTo(target, restoreFocus);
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
  ): Promise<boolean> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await execute();
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast(toastTone, getToastMessage(res));
      this.busy = false;
      this.requestRefreshForVersion(res.snapshotVersion, refreshFailurePrefix);
      return true;
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
      return false;
    }
  }

  saveTransaction(input: UpsertTransactionInput): Promise<boolean> {
    return this.runMutation(
      async () => {
        const res = await this.api.upsertTransaction(input);
        this.lastSavedEntityId = res.entityId ?? input.id;
        return res;
      },
      'success',
      () => (input.id !== null ? 'Transaction updated' : 'Transaction saved'),
      'Transaction was saved, but view refresh failed',
    );
  }

  saveTransactionsBatch(
    input: CreateTransactionsBatchInput,
    successMessage?: string,
  ): Promise<boolean> {
    return this.runMutation(
      async () => {
        const res = await this.api.createTransactionsBatch(input);
        this.lastSavedEntityId = res.entityIds[0] ?? null;
        return res;
      },
      'success',
      (res) =>
        successMessage ??
        (res.entityIds.length === 1
          ? 'Transaction saved'
          : `${res.entityIds.length} transactions saved`),
      'Transactions were saved, but view refresh failed',
    );
  }

  async removeTransaction(id: EntityId): Promise<void> {
    await this.runMutation(
      () => this.api.deleteTransaction(id),
      'info',
      () => 'Transaction deleted',
      'Transaction deleted, but view refresh failed',
    );
  }

  saveBalanceAssertion(input: CreateBalanceAssertionInput): Promise<boolean> {
    return this.runMutation(
      () => this.api.createBalanceAssertion(input),
      'success',
      () => `Balance assertion recorded for ${input.account} (${input.date})`,
      'Balance assertion was saved, but view refresh failed',
    );
  }

  async removeBalanceAssertion(id: EntityId): Promise<void> {
    await this.runMutation(
      () => this.api.deleteBalanceAssertion(id),
      'info',
      () => 'Balance assertion deleted',
      'Balance assertion deleted, but view refresh failed',
    );
  }

  private async runHistoryAction(direction: 'undo' | 'redo'): Promise<void> {
    const label = direction === 'undo' ? 'Undo' : 'Redo';
    if (this.isMutationsLocked) {
      this.pushToast('warning', `${label} is locked while workspace is invalid.`);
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
        this.pushToast('warning', `${label} refused: ${res.conflictReason}`);
      } else if (res.applied) {
        this.pushToast('info', direction === 'undo' ? 'Undid last change' : 'Redid change');
        this.requestRefreshForVersion(
          res.summary.snapshotVersion,
          `${label} succeeded, but view refresh failed`,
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
      !!this.api.switchWorkspace &&
      !this.switchingWorkspace &&
      !this.busy &&
      !this.fxSyncing &&
      this.activeModal.kind === 'none'
    );
  }

  async switchWorkspace(): Promise<void> {
    if (!this.canSwitchWorkspace || !this.api.switchWorkspace) return;
    this.switchingWorkspace = true;
    try {
      if (await this.api.switchWorkspace()) {
        // The new ledger has its own snapshot versions, filters, selections and event subscriptions.
        this.destroy();
        window.location.reload();
        return;
      }
    } catch (err) {
      this.pushToast('error', `Could not switch workspace: ${this.errMsg(err)}`);
    }
    this.switchingWorkspace = false;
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
      if (this.api.mode === 'demo') {
        this.demoHealthMode = 'healthy';
      }
      await this.refreshAll(errGen, summary.snapshotVersion);
      this.pushToast('info', 'Workspace reloaded');
    } catch (err) {
      this.setRefreshErrorGuarded(errGen, `Reload failed: ${this.errMsg(err)}`);
      this.pushToast('error', this.errMsg(err));
    } finally {
      const pendingVersion = this.suppressedSnapshotVersion;
      this.suppressSnapshotEvents = false;
      this.suppressedSnapshotVersion = 0;
      this.busy = false;
      const covered = Math.max(this.appliedRefreshVersion, this.maxInFlightRefreshVersion());
      if (pendingVersion > covered) {
        this.requestRefreshForVersion(pendingVersion, 'Snapshot updated, but view refresh failed');
      }
    }
  }

  async syncLatestFxRates(): Promise<SyncFxRatesResultDto | null> {
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        'Writes are locked while viewing LKG snapshot. Fix diagnostics first.',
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
            ? ` (${res.missingCurrencies.join(', ')} left blank)`
            : '';
        this.pushToast(
          'success',
          `Synced ${res.syncedCount} FX ${res.syncedCount === 1 ? 'rate' : 'rates'} to ${res.priceFile}${missingNote}`,
        );
        this.requestRefreshForVersion(
          res.snapshotVersion,
          'FX rates were saved, but view refresh failed',
        );
      } else if (res.missingCurrencies.length > 0) {
        this.pushToast(
          'warning',
          `No matching FX rates found for ${res.missingCurrencies.join(', ')} (left blank)`,
        );
      } else {
        this.pushToast('info', `No foreign currencies to sync (base ${res.displayCurrency})`);
      }
      return res;
    } catch (err) {
      this.pushToast('error', `FX sync failed: ${this.errMsg(err)}`);
      this.fxSyncing = false;
      return null;
    }
  }

  switchDemoHealthMode(mode: DemoHealthMode): void {
    if (this.api.mode !== 'demo') return;
    this.demoHealthMode = mode;
    this.healthGen++;
    setDemoHealthMode(mode);
  }

  private errMsg(err: unknown): string {
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

export const ledger = new LedgerStore();
