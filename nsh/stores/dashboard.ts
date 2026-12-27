import { batch } from 'nsh';
import { memo } from '../runtime';
import { t } from '../i18n';
import type { IsoDate } from '../api/types';
import { currentMonthIso } from '../lib/date';
import type { StoreContext } from './state';

export class DashboardStore {
  constructor(private readonly host: StoreContext) {
    this.computePeriodAccounts = memo(() => {
      if (!this.host.register.effectiveCutoff) return null;
      const names = new Set<string>();
      for (const account of this.host.options?.accounts ?? []) {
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
    this.computeFilterCatalog = memo(() => {
      const options = this.host.options;
      if (!options) return this.host.catalog;
      const accounts = this.periodAccounts;
      const projects = new Set(options.projects);
      const tags = new Set(options.tags);
      const payees = new Set(options.payees);
      return {
        projects: this.host.register.effectiveCutoff
          ? this.host.catalog.projects.filter((p) => projects.has(p.name))
          : this.host.catalog.projects,
        accounts: accounts
          ? this.host.catalog.accounts.filter((a) => accounts.has(a.name))
          : this.host.catalog.accounts,
        tags: this.host.catalog.tags.filter((t) => tags.has(t.name)),
        payees: this.host.catalog.payees.filter((p) => payees.has(p.name)),
      };
    });
  }

  private catalogStale = true;

  private readonly computePeriodAccounts;

  get periodAccounts() {
    return this.computePeriodAccounts();
  }

  private readonly computeFilterCatalog;

  get filterCatalog() {
    return this.computeFilterCatalog();
  }

  async refreshCatalog(full: boolean) {
    const gen = ++this.catalogGen;
    const version = this.host.workspace.snapshotVersion;
    const filter = { ...this.host.filter };
    const asOfDate = this.host.register.effectiveCutoff;
    const options = !!(
      this.host.register.hasActiveFilter ||
      asOfDate ||
      filter.tagScope !== 'effective'
    );
    const autocomplete = full || this.catalogStale;
    if (!options && !autocomplete) {
      this.host.options = null;
      return;
    }
    const res = await this.host.api.readCatalog?.({
      filter,
      asOfDate,
      includeFilterOptions: options,
      includeAutocompleteCatalog: autocomplete,
    });
    const catalog = res
      ? res.autocompleteCatalog
      : autocomplete
        ? await this.host.api.getAutocompleteCatalog()
        : undefined;
    const choices = res
      ? res.filterOptions
      : options
        ? await this.host.api.getRegisterFilterOptions(filter, asOfDate)
        : undefined;
    if (gen !== this.catalogGen || version !== this.host.workspace.snapshotVersion) return;
    if (res && res.snapshotVersion !== version) throw Error('STALE_SNAPSHOT Refresh catalog');
    if ((autocomplete && !catalog) || (options && !choices))
      throw Error('Incomplete catalog response');
    batch(() => {
      if (catalog) {
        this.host.catalog = catalog;
        this.catalogStale = false;
      }
      this.host.options = choices ?? null;
    });
  }

  private overviewGen = 0;
  overviewStale = false;
  accountTreeStale = true;
  private catalogGen = 0;
  invalidate(full: boolean) {
    if (full) this.catalogStale = true;
    this.accountTreeStale = this.overviewStale = true;
  }

  async setDashboardRangeMonths(months: 6 | 12 | 60): Promise<void> {
    if (this.host.dashboardRangeMonths === months) return;
    this.host.dashboardRangeMonths = months;
    await this.refreshDashboardOverview();
  }

  private ratesVisible = false;

  setRatesVisible(visible: boolean) {
    this.ratesVisible = visible;
    if (visible && this.overviewStale) void this.refreshDashboardOverview();
  }

  async readAccountTree(asOfDate: IsoDate, version: number) {
    const res = await this.host.api.readDashboard?.({ asOfDate, includeAccountTree: true });
    if (!res) return this.host.api.getAccountTree({ asOfDate });
    if (res.snapshotVersion !== version || !res.accountTree)
      throw Error('STALE_SNAPSHOT Refresh accounts');
    return res.accountTree;
  }

  async readActiveDashboard() {
    const gen = ++this.overviewGen;
    const tree = this.host.activePage === 'accounts';
    const wantOverview = this.ratesVisible || this.host.activePage === 'dashboard';
    if (!tree && !wantOverview) return;
    const asOfDate = this.host.register.effectiveAsOfDate;
    const version = this.host.workspace.snapshotVersion;
    const params = {
      asOfDate,
      filter: this.host.register.globalQueryFilter,
      ...(!wantOverview
        ? {}
        : { month: currentMonthIso(asOfDate), rangeMonths: this.host.dashboardRangeMonths }),
    };
    const response = await this.host.api.readDashboard?.({ ...params, includeAccountTree: tree });
    const overview =
      response?.overview ?? (wantOverview ? await this.host.api.getOverview(params) : null);
    const accounts = response
      ? response.accountTree
      : tree
        ? await this.host.api.getAccountTree(params)
        : null;
    if (gen !== this.overviewGen || version !== this.host.workspace.snapshotVersion) return;
    if (response && response.snapshotVersion !== version)
      throw Error('STALE_SNAPSHOT Refresh dashboard');
    if (tree && !accounts) throw Error('Missing account tree');
    batch(() => {
      if (tree && accounts) {
        this.host.accountTree = accounts;
        this.accountTreeStale = false;
      }
      if (wantOverview && overview) {
        this.host.overview = overview;
        this.overviewStale = false;
      }
    });
  }

  async refreshDashboardOverview(): Promise<void> {
    const errGen = ++this.host.notifications.refreshErrGen;
    try {
      await this.readActiveDashboard();
      this.host.notifications.clearRefreshErrorGuarded(errGen);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Failed to load overview window: {0}', this.host.notifications.errMsg(err)),
      );
    }
  }

  dispose() {
    this.overviewGen++;
    this.catalogGen++;
    this.catalogStale = true;
    this.accountTreeStale = true;
    this.overviewStale = true;
    this.ratesVisible = false;
  }
}
