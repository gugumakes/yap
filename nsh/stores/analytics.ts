import { batch } from 'nsh';
import { LoadingFrame, memo } from '../runtime';
import type { ActivityDimension, NetWorthGroupBy } from '../api/types';
import type { AnalyticsTab, StoreContext } from './state';

export class AnalyticsStore {
  constructor(private readonly host: StoreContext) {
    this.analyticsQuery = memo(() => {
      const asOfDate = this.host.register.effectiveAsOfDate;
      const filter = this.host.register.globalQueryFilter;
      const tab = this.host.analyticsTab;
      switch (tab) {
        case 'cashflow':
          return {
            tab,
            params: {
              asOfDate,
              filter,
              rangeMonths: this.host.analyticsCashflowMonths,
              sankeyDepth: this.host.analyticsSankeyDepth,
            },
          } as const;
        case 'breakdown':
          return {
            tab,
            params: { asOfDate, filter, rootType: this.host.analyticsBreakdownRoot },
          } as const;
        case 'networth':
          return {
            tab,
            params: {
              asOfDate,
              filter,
              rangeMonths: this.host.analyticsNetWorthMonths,
              groupBy:
                !this.host.workspace.ownerMode && this.host.analyticsNetWorthGroupBy === 'owner'
                  ? 'category'
                  : this.host.analyticsNetWorthGroupBy,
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
                this.host.analyticsActivityYear ??
                (Number.isInteger(defaultYear) ? defaultYear : null),
              dimension: this.host.analyticsActivityDimension,
              selectedProject: this.host.analyticsSelectedProject,
              upcomingMonths: this.host.analyticsUpcomingMonths,
            },
          } as const;
        }
      }
    });
    this.analyticsKey = memo(() =>
      JSON.stringify([
        this.host.workspace.workspaceEpoch,
        this.host.workspace.snapshotVersion,
        this.analyticsQuery(),
      ]),
    );
  }
  private readonly loadingFrame = new LoadingFrame();
  private analyticsGen = 0;

  private readonly analyticsLoadedKey = new Map<AnalyticsTab, string>();

  private analyticsPendingKey: string | null = null;

  clampAnalyticsActivityYear(): void {
    const maxYear = Number(this.host.register.effectiveAsOfDate.slice(0, 4));
    if (
      this.host.analyticsActivityYear !== null &&
      Number.isInteger(maxYear) &&
      this.host.analyticsActivityYear > maxYear
    ) {
      this.host.analyticsActivityYear = maxYear;
    }
  }

  cancelAnalytics(): void {
    this.analyticsGen++;
    this.host.analyticsLoading = false;
    this.analyticsPendingKey = null;
  }

  markAllAnalyticsStale(): void {
    this.cancelAnalytics();
    this.analyticsLoadedKey.clear();
  }

  // Use exactly the parameters sent to the bridge. Each tab keeps one result.
  private readonly analyticsQuery;

  private readonly analyticsKey;

  async refreshActiveAnalytics(): Promise<void> {
    if (this.host.activePage !== 'analytics') return;
    if (this.host.analyticsTab === 'activity') this.clampAnalyticsActivityYear();
    const query = this.analyticsQuery();
    const { tab } = query;
    const key = this.analyticsKey();
    if (this.analyticsPendingKey === key) return;
    const gen = ++this.analyticsGen;
    const cached = this.analyticsLoadedKey.get(tab) === key;
    this.analyticsPendingKey = cached ? null : key;
    batch(() => {
      this.host.analyticsLoading = false;
      this.host.analyticsError = null;
    });
    if (cached) return;
    // The native bridge resolves synchronous reads in a microtask. Only show
    // a loading state if the response actually spans a frame.
    const cancelLoading = this.loadingFrame.schedule(() => {
      if (gen === this.analyticsGen) this.host.analyticsLoading = true;
    });
    try {
      let publish: () => void;
      let version: number | undefined;
      switch (query.tab) {
        case 'cashflow': {
          const result = await this.host.api.readCashflowAnalyticsVersioned?.(query.params);
          version = result?.snapshotVersion;
          const data = result
            ? result.data
            : await this.host.api.getCashflowAnalytics(query.params);
          publish = () => {
            this.host.cashflowAnalytics = data;
          };
          break;
        }
        case 'breakdown': {
          const result = await this.host.api.readHierarchyBreakdownVersioned?.(query.params);
          version = result?.snapshotVersion;
          const data = result
            ? result.data
            : await this.host.api.getHierarchyBreakdown(query.params);
          publish = () => {
            this.host.hierarchyBreakdown = data;
          };
          break;
        }
        case 'networth': {
          const result = await this.host.api.readNetWorthAnalyticsVersioned?.(query.params);
          version = result?.snapshotVersion;
          const data = result
            ? result.data
            : await this.host.api.getNetWorthAnalytics(query.params);
          publish = () => {
            this.host.netWorthAnalytics = data;
          };
          break;
        }
        case 'activity': {
          const result = await this.host.api.readActivityAnalyticsVersioned?.(query.params);
          version = result?.snapshotVersion;
          const data = result
            ? result.data
            : await this.host.api.getActivityAnalytics(query.params);
          publish = () => {
            this.host.activityAnalytics = data;
          };
          break;
        }
      }
      if (gen !== this.analyticsGen) return;
      if (key !== this.analyticsKey() || this.host.activePage !== 'analytics') {
        this.cancelAnalytics();
        return;
      }
      if (version !== undefined && version !== this.host.workspace.snapshotVersion)
        throw Error('STALE_SNAPSHOT Refresh analytics');
      batch(() => {
        if (version !== undefined) this.analyticsLoadedKey.set(tab, key);
        this.analyticsPendingKey = null;
        publish();
        this.host.analyticsLoading = false;
      });
    } catch (err) {
      if (gen === this.analyticsGen)
        batch(() => {
          this.analyticsPendingKey = null;
          this.host.analyticsError = this.host.notifications.errMsg(err);
          this.host.analyticsLoading = false;
        });
    } finally {
      cancelLoading();
    }
  }

  async setAnalyticsTab(tab: AnalyticsTab): Promise<void> {
    if (this.host.activePage === 'analytics' && tab !== this.host.analyticsTab)
      this.host.navigation.rememberView();
    await batch(() => {
      this.host.analyticsTab = tab;
      return this.refreshActiveAnalytics();
    });
  }

  async openAnalytics(tab?: AnalyticsTab): Promise<void> {
    if (this.host.activePage !== 'analytics' || (tab && tab !== this.host.analyticsTab))
      this.host.navigation.rememberView();
    if (tab) this.host.analyticsTab = tab;
    await this.host.navigation.showPage('analytics');
  }

  async setAnalyticsCashflowMonths(months: 6 | 12 | 36 | 60): Promise<void> {
    if (this.host.analyticsCashflowMonths === months) return;
    this.host.analyticsCashflowMonths = months;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'cashflow') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsSankeyDepth(depth: 1 | 2 | 3): Promise<void> {
    if (this.host.analyticsSankeyDepth === depth) return;
    this.host.analyticsSankeyDepth = depth;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'cashflow') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsBreakdownRoot(
    root: 'expenses' | 'assets' | 'liabilities' | 'income',
  ): Promise<void> {
    if (this.host.analyticsBreakdownRoot === root) return;
    this.host.analyticsBreakdownRoot = root;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'breakdown') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsNetWorthMonths(months: 6 | 12 | 36 | 60): Promise<void> {
    if (this.host.analyticsNetWorthMonths === months) return;
    this.host.analyticsNetWorthMonths = months;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'networth') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsNetWorthGroupBy(groupBy: NetWorthGroupBy): Promise<void> {
    if (this.host.analyticsNetWorthGroupBy === groupBy) return;
    this.host.analyticsNetWorthGroupBy = groupBy;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'networth') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsActivityYear(year: number): Promise<void> {
    if (this.host.analyticsActivityYear === year) return;
    this.host.analyticsActivityYear = year;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsActivityDimension(dim: ActivityDimension): Promise<void> {
    if (this.host.analyticsActivityDimension === dim) return;
    this.host.analyticsActivityDimension = dim;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsSelectedProject(project: string | null): Promise<void> {
    if (this.host.analyticsSelectedProject === project) return;
    this.host.analyticsSelectedProject = project;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }

  async setAnalyticsUpcomingMonths(months: 6 | 12): Promise<void> {
    if (this.host.analyticsUpcomingMonths === months) return;
    this.host.analyticsUpcomingMonths = months;
    if (this.host.activePage === 'analytics' && this.host.analyticsTab === 'activity') {
      await this.refreshActiveAnalytics();
    }
  }
  dispose() {
    this.loadingFrame.cancel();
    this.markAllAnalyticsStale();
  }
}
