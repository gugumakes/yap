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
import { currentMonthIso, todayIso } from '../lib/date';
import { buildRefundDraft } from '../features/entry-form/postingActions';
import { detectKnownOwners } from '../features/register/registerLayout';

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
export type AccountViewMode = 'statement' | 'cards';

export interface ToastNotice {
  id: number;
  tone: 'info' | 'success' | 'warning' | 'error';
  message: string;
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
  accountsOwnerTab = $state<string>('__all__');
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
  private options = $state.raw<RegisterFilterOptions | null>(null);
  private optionsGen = 0;
  readonly periodAccounts = $derived.by(() => {
    const effectiveCutoff =
      this.registerCutoff ??
      (this.filter.dateTo !== this.defaultDateTo ? this.filter.dateTo : null);
    if (!effectiveCutoff) return null;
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
    const effectiveCutoff =
      this.registerCutoff ??
      (this.filter.dateTo !== this.defaultDateTo ? this.filter.dateTo : null);
    const accounts = this.periodAccounts;
    const projects = new Set(options.projects);
    const tags = new Set(options.tags);
    const payees = new Set(options.payees);
    return {
      projects: effectiveCutoff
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

  private get registerQueryFilter(): RegisterFilter {
    return this.globalQueryFilter;
  }

  private async refreshFilterOptions(): Promise<void> {
    const gen = ++this.optionsGen;
    const effectiveCutoff =
      this.registerCutoff ??
      (this.filter.dateTo !== this.defaultDateTo ? this.filter.dateTo : null);
    if (!this.hasActiveFilter && !effectiveCutoff && this.filter.tagScope === 'effective') {
      this.options = null;
      return;
    }
    const result = await this.api.getRegisterFilterOptions({ ...this.filter }, effectiveCutoff);
    if (gen === this.optionsGen) this.options = result;
  }

  /** Monotonic counter incremented on filter resets so FilterBar cancels pending search debounce even when committed search was null */
  filterResetSeq = $state<number>(0);
  /** Monotonic counter incremented on double-ESC so AccountsPage clears its local account search */
  accountTreeFilterResetSeq = $state<number>(0);
  accountViewMode = $state<AccountViewMode>('statement');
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
    Boolean(
      this.filter.dateFrom ||
      this.filter.dateTo !== this.defaultDateTo ||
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

  async setAsOfDate(date: IsoDate): Promise<void> {
    const wasDefaultDateTo = this.filter.dateTo === this.defaultDateTo;
    this.asOfDate = date;
    this.overviewMonth = currentMonthIso(date);
    this.filter = this.boundedFilter(
      wasDefaultDateTo ? { ...this.filter, dateTo: this.defaultDateTo } : this.filter,
    );
    this.selectedRowIndex = 0;

    const errGen = ++this.refreshErrGen;
    const ovGen = ++this.overviewGen;
    const trGen = ++this.treeGen;
    const targetAsOf = this.effectiveAsOfDate;
    const targetMonth = currentMonthIso(targetAsOf);
    const globalFilter = this.globalQueryFilter;

    try {
      const [overview, tree] = await Promise.all([
        this.api.getOverview({ asOfDate: targetAsOf, month: targetMonth, filter: globalFilter }),
        this.api.getAccountTree({ asOfDate: targetAsOf, filter: globalFilter }),
        this.reloadRegisterFromStart(),
        this.refreshFilterOptions(),
      ]);
      if (ovGen === this.overviewGen) {
        this.overview = overview;
      }
      if (trGen === this.treeGen) {
        this.accountTree = tree;
      }
      if (ovGen === this.overviewGen && trGen === this.treeGen) {
        this.clearRefreshErrorGuarded(errGen);
      }
    } catch (err) {
      if (ovGen === this.overviewGen || trGen === this.treeGen) {
        this.setRefreshErrorGuarded(
          errGen,
          `Failed to load workspace as of ${targetAsOf}: ${this.errMsg(err)}`,
        );
      }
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
    this.filter = this.boundedFilter({ ...this.filter, ...patch });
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
        this.setRefreshErrorGuarded(errGen, `Failed to apply global filter: ${this.errMsg(err)}`);
      }
    }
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
    this.accountViewMode = 'statement';
    if (this.filter.accountPrefix !== accountName) {
      await this.setFilter({ accountPrefix: accountName });
    }
  }

  setAccountViewMode(mode: AccountViewMode): void {
    this.accountViewMode = mode;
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

    const filterSnapshot = this.registerQueryFilter;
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

    const filterSnapshot = this.registerQueryFilter;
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
    const filterSnapshot = this.registerQueryFilter;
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
    if (!row) return null;
    if (row.kind === 'transaction' && row.transaction) return row.transaction.date;
    if (row.kind === 'balance' && row.balanceAssertion) return row.balanceAssertion.date;
    return null;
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

  // ---- Modals & Command Palette (P1.1 keyed seq, P1.7 palette never unmounts forms) ----

  openNewTransaction(initialDate?: IsoDate | null, initialAccount?: string | null): void {
    if (this.isMutationsLocked) {
      this.pushToast(
        'warning',
        'Writes are locked while viewing LKG snapshot. Fix diagnostics first.',
      );
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'transaction',
      seq: this.nextModalSeq++,
      mode: 'create',
      initial: null,
      initialDate: initialDate ?? null,
      initialAccount: initialAccount ?? null,
    };
  }

  openEditTransaction(tx: TransactionDto): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Editing is locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'transaction',
      seq: this.nextModalSeq++,
      mode: 'edit',
      initial: tx,
    };
  }

  openDuplicateTransaction(tx: TransactionDto): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'transaction',
      seq: this.nextModalSeq++,
      mode: 'duplicate',
      initial: tx,
    };
  }

  openNewBalanceAssertion(defaultAccount?: string | null): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'balance',
      seq: this.nextModalSeq++,
      defaultAccount: defaultAccount ?? this.filter.accountPrefix ?? null,
    };
  }

  openPostingActions(tx: TransactionDto): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'posting-actions',
      seq: this.nextModalSeq++,
      transaction: tx,
    };
  }

  openRefundTransaction(tx: TransactionDto, businessPostingIndex: number): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    try {
      const { draft, sourceTxUpdate, link } = buildRefundDraft(
        tx,
        businessPostingIndex,
        todayIso(),
      );
      this.commandPaletteOpen = false;
      this.shortcutsHelpOpen = false;
      this.activeModal = {
        kind: 'transaction',
        seq: this.nextModalSeq++,
        mode: 'refund',
        initial: draft,
        initialDate: todayIso(),
        sourceTxUpdate,
        refundLink: link,
      };
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
    }
  }

  openInstallmentPlan(tx: TransactionDto, businessPostingIndex: number): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'installment',
      seq: this.nextModalSeq++,
      transaction: tx,
      postingIndex: businessPostingIndex,
    };
  }

  openRepeatTransaction(tx: TransactionDto, businessPostingIndex: number): void {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Writes are locked while viewing LKG snapshot.');
      return;
    }
    this.commandPaletteOpen = false;
    this.shortcutsHelpOpen = false;
    this.activeModal = {
      kind: 'repeat',
      seq: this.nextModalSeq++,
      transaction: tx,
      postingIndex: businessPostingIndex,
    };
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
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      this.focusBeforePalette = document.activeElement;
    }
    this.commandPaletteOpen = true;
  }

  closeCommandPalette(restoreFocus = true): void {
    this.commandPaletteOpen = false;
    if (restoreFocus && this.focusBeforePalette && this.focusBeforePalette.isConnected) {
      const target = this.focusBeforePalette;
      this.focusBeforePalette = null;
      queueMicrotask(() => {
        if (target.isConnected) target.focus();
      });
    } else {
      this.focusBeforePalette = null;
    }
  }

  openShortcutsHelp(): void {
    this.commandPaletteOpen = false;
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      this.focusBeforeShortcutsHelp = document.activeElement;
    }
    this.shortcutsHelpOpen = true;
  }

  closeShortcutsHelp(restoreFocus = true): void {
    this.shortcutsHelpOpen = false;
    if (
      restoreFocus &&
      this.focusBeforeShortcutsHelp &&
      this.focusBeforeShortcutsHelp.isConnected
    ) {
      const target = this.focusBeforeShortcutsHelp;
      this.focusBeforeShortcutsHelp = null;
      queueMicrotask(() => {
        if (target.isConnected) target.focus();
      });
    } else {
      this.focusBeforeShortcutsHelp = null;
    }
  }

  toggleShortcutsHelp(): void {
    if (this.shortcutsHelpOpen) {
      this.closeShortcutsHelp(true);
    } else {
      this.openShortcutsHelp();
    }
  }

  closeModal(expectedSeq?: number): void {
    if (expectedSeq !== undefined) {
      if (this.activeModal.kind === 'none' || this.activeModal.seq !== expectedSeq) {
        return; // Never close an unrelated newly opened modal (P1.2)
      }
    }
    this.activeModal = { kind: 'none' };
  }

  // ---- Mutations (P1.2: Commit returns immediately; read refresh runs asynchronously) ----

  async saveTransaction(input: UpsertTransactionInput): Promise<boolean> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.upsertTransaction(input);
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast('success', input.id !== null ? 'Transaction updated' : 'Transaction saved');
      this.busy = false;

      // Refresh views asynchronously without blocking form close or risking duplicate saves (P1.2)
      this.requestRefreshForVersion(
        res.snapshotVersion,
        'Transaction was saved, but view refresh failed',
      );
      return true;
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
      return false;
    }
  }

  async saveTransactionsBatch(
    input: CreateTransactionsBatchInput,
    successMessage?: string,
  ): Promise<boolean> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.createTransactionsBatch(input);
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast(
        'success',
        successMessage ??
          (res.entityIds.length === 1
            ? 'Transaction saved'
            : `${res.entityIds.length} transactions saved`),
      );
      this.busy = false;

      this.requestRefreshForVersion(
        res.snapshotVersion,
        'Transactions were saved, but view refresh failed',
      );
      return true;
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
      return false;
    }
  }

  async removeTransaction(id: EntityId): Promise<void> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.deleteTransaction(id);
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast('info', 'Transaction deleted');
      this.busy = false;
      this.requestRefreshForVersion(
        res.snapshotVersion,
        'Transaction deleted, but view refresh failed',
      );
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
    }
  }

  async saveBalanceAssertion(input: CreateBalanceAssertionInput): Promise<boolean> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.createBalanceAssertion(input);
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast('success', `Balance assertion recorded for ${input.account} (${input.date})`);
      this.busy = false;

      this.requestRefreshForVersion(
        res.snapshotVersion,
        'Balance assertion was saved, but view refresh failed',
      );
      return true;
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
      return false;
    }
  }

  async removeBalanceAssertion(id: EntityId): Promise<void> {
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.deleteBalanceAssertion(id);
      this.applyMutationSummary(res.summary, hGen);
      this.pushToast('info', 'Balance assertion deleted');
      this.busy = false;
      this.requestRefreshForVersion(
        res.snapshotVersion,
        'Balance assertion deleted, but view refresh failed',
      );
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
    }
  }

  async undo(): Promise<void> {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Undo is locked while workspace is invalid.');
      return;
    }
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.undoLastAction();
      this.applyMutationSummary(res.summary, hGen);
      this.busy = false;
      if (res.conflictReason) {
        this.pushToast('warning', `Undo refused: ${res.conflictReason}`);
      } else if (res.applied) {
        this.pushToast('info', 'Undid last change');
        this.requestRefreshForVersion(
          res.summary.snapshotVersion,
          'Undo succeeded, but view refresh failed',
        );
      }
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
    }
  }

  async redo(): Promise<void> {
    if (this.isMutationsLocked) {
      this.pushToast('warning', 'Redo is locked while workspace is invalid.');
      return;
    }
    this.busy = true;
    const hGen = this.healthGen;
    try {
      const res = await this.api.redoLastAction();
      this.applyMutationSummary(res.summary, hGen);
      this.busy = false;
      if (res.conflictReason) {
        this.pushToast('warning', `Redo refused: ${res.conflictReason}`);
      } else if (res.applied) {
        this.pushToast('info', 'Redid change');
        this.requestRefreshForVersion(
          res.summary.snapshotVersion,
          'Redo succeeded, but view refresh failed',
        );
      }
    } catch (err) {
      this.pushToast('error', this.errMsg(err));
      this.busy = false;
    }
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
