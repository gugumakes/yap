import { batch } from 'nsh';
import { cell, readScroll, restoreScroll } from '../runtime';
import { t } from '../i18n';
import { EMPTY_REGISTER_FILTER, type IsoDate, type RegisterFilter } from '../api/types';
import { monthDateRange, todayIso } from '../lib/date';
import type { AppPage, StoreContext } from './state';

export class NavigationStore {
  constructor(private readonly host: StoreContext) {}

  private releaseCutoffForFutureDate(targetDate: IsoDate): void {
    if (this.host.register.registerCutoff && targetDate > this.host.register.registerCutoff) {
      this.host.asOfDate = todayIso();
    }
  }

  // Navigation shares immutable filter and register values, never rows or component instances.
  private previous: ReturnType<NavigationStore['navigationState']> | null = null;

  private readonly returning = cell<ReturnType<NavigationStore['navigationState']> | null>(null);

  get restoring() {
    return this.returning.get() !== null;
  }

  restoredScrollTop(key: string) {
    const target = this.returning.get();
    return target?.scroll.get(target.page + '/' + key)?.[1] ?? 0;
  }

  private navigationState() {
    return {
      page: this.host.activePage,
      filter: this.host.filter,
      asOfDate: this.host.asOfDate,
      version: this.host.summary?.snapshotVersion,
      tab: this.host.analyticsTab,
      activityYear: this.host.analyticsActivityYear,
      envelope: this.host.activePage === 'budgets' ? this.host.openBudgetEnvelope : null,
      scroll: readScroll(this.host.activePage),
      register: this.host.register.captureNavigation(),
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
      this.host.filter === target.filter &&
      this.host.asOfDate === target.asOfDate &&
      this.host.summary?.snapshotVersion === target.version;
    try {
      await batch(() => {
        this.returning.set(target);
        this.host.register.prepareRestore(target.register, sameQuery);
        this.host.filterResetSeq++;
        this.host.asOfDate = target.asOfDate;
        this.host.filter = target.filter;
        if (target.page === 'analytics') {
          this.host.analyticsTab = target.tab;
          this.host.analyticsActivityYear = target.activityYear;
        }
        if (target.page === 'budgets') this.host.openBudgetEnvelope = target.envelope;
        this.host.register.restoreNavigation(target.register);
        if (sameQuery) return this.showPage(target.page);
        this.host.activePage = target.page;
        return Promise.all([
          this.host.register.refreshFilteredViews(t('Failed to refresh view'), true),
          target.page === 'budgets' && this.host.budgets.ensureBudgetOverview(),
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
    if (this.host.activePage !== page) this.rememberView();
    await this.showPage(page);
  }

  showPage(page: AppPage): Promise<void> {
    return batch(() => {
      const changed = this.host.activePage !== page;
      if (changed && this.host.activePage === 'analytics') {
        this.host.analytics.cancelAnalytics();
      }
      this.host.activePage = page;
      if (page === 'analytics') return this.host.analytics.refreshActiveAnalytics();
      if (page === 'budgets') return this.host.budgets.ensureBudgetOverview();
      if (page === 'dashboard' && this.host.dashboard.overviewStale)
        return this.host.dashboard.refreshDashboardOverview();
      if (page === 'accounts' && this.host.dashboard.accountTreeStale)
        return Promise.all([
          this.host.dashboard.refreshDashboardOverview(),
          this.host.register.syncRegisterForActiveView(),
        ]).then(() => {});
      // Keep a mounted register's rows and open month on pure tab switches.
      // Query changes and snapshot refreshes still invalidate both representations.
      if (
        this.host.register.isRegisterActive &&
        (changed || (this.host.register.needsArchiveIndex && this.host.register.archiveIndexStale))
      )
        return this.host.register.syncRegisterForActiveView();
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
      this.host.filterResetSeq++;
    }
    this.host.activePage = 'transactions';
    await this.host.register.applyFilter(
      this.host.register.boundedFilter({ ...this.host.filter, ...patch }),
    );
  }

  async openAccountView(accountName: string): Promise<void> {
    const prevPage = this.host.activePage;
    if (prevPage === 'accounts' && this.host.filter.accountPrefix === accountName) return;
    this.rememberView();
    if (prevPage === 'analytics') {
      this.host.analytics.cancelAnalytics();
    }
    this.host.activePage = 'accounts';
    if (this.host.filter.accountPrefix !== accountName) {
      await this.host.register.applyFilter({ ...this.host.filter, accountPrefix: accountName });
    } else if (prevPage !== 'accounts') {
      await Promise.all([
        this.host.register.syncRegisterForActiveView(),
        this.host.dashboard.accountTreeStale
          ? this.host.dashboard.refreshDashboardOverview()
          : undefined,
      ]);
    }
  }

  async filterByLink(link: string | null): Promise<void> {
    const normalized = link ? link.trim().replace(/^\^+/, '') : null;
    const next = this.host.filter.link === normalized ? null : normalized;
    const patch: Partial<RegisterFilter> = { link: next };
    if (
      next !== null &&
      this.host.filter.dateTo === this.host.register.defaultDateTo &&
      !this.host.register.registerCutoff
    ) {
      patch.dateTo = null;
    } else if (
      next === null &&
      this.host.filter.dateTo === null &&
      !this.host.register.registerCutoff
    ) {
      patch.dateTo = this.host.register.defaultDateTo;
    }
    await this.host.register.setFilter(patch);
  }

  dispose() {
    this.previous = null;
    this.returning.set(null);
    this.host.accountTreeSearch = '';
  }
}
