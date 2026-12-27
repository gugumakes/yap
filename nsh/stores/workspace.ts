import { batch } from 'nsh';
import { cell, memo } from '../runtime';
import { clearAmountCache } from '../lib/ledger/currency';
import { t } from '../i18n';
import {
  type GitBackupSettingsDto,
  type GitBackupStatusDto,
  type GitResolutionAction,
  type SyncFxRatesResultDto,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
  type WorkspaceSwitchOutcome,
} from '../api/types';
import { detectKnownOwners } from '../lib/ledger/account';
import { LedgerState, type StoreContext } from './state';
const EMPTY_OWNER_EMOJIS: Readonly<Record<string, string>> = {};
const EMPTY_OWNERS: ReadonlySet<string> = new Set();

export class WorkspaceStore {
  constructor(private readonly host: StoreContext) {
    this.computeKnownOwners = memo(() => {
      return this.ownerMode
        ? detectKnownOwners(this.host.catalog.accounts, this.ownerEmojis)
        : EMPTY_OWNERS;
    });
  }

  private readonly workspaceGeneration = cell(0);

  get workspaceEpoch() {
    return this.workspaceGeneration.get();
  }

  get ownerMode() {
    return this.host.summary?.ownerMode ?? false;
  }

  get ownerEmojis() {
    return (this.ownerMode ? this.host.summary?.ownerEmojis : undefined) ?? EMPTY_OWNER_EMOJIS;
  }

  private readonly computeKnownOwners;

  get knownOwners() {
    return this.computeKnownOwners();
  }

  private unsubEvents: (() => void) | null = null;
  private gitBackupGen = 0;
  private appliedGitStatusVersion = 0;

  // These only suppress duplicate watcher and mutation notifications. View
  // caches always use their own response version, never this event cursor.
  private handledSnapshot = 0;
  private refreshTarget = 0;

  private suppressSnapshotEvents = false;
  private suppressedSnapshotVersion = 0;

  // Monotonic async request & validity generation counters (P1.5, P2)
  private summaryGen = 0;
  healthGen = 0;

  get health(): WorkspaceHealthDto | null {
    return this.host.summary?.health ?? this.host.pendingHealthEvent?.health ?? null;
  }

  get isMutationsLocked() {
    return Boolean(this.health?.mutationsLocked || this.host.gitBackup?.mutationsLocked);
  }

  get snapshotVersion() {
    return this.host.summary?.snapshotVersion ?? 0;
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
    this.host.loading = true;
    const epoch = this.workspaceEpoch;
    this.appliedGitStatusVersion = 0;
    this.host.gitBackup = null;
    const errGen = ++this.host.notifications.refreshErrGen;
    try {
      const unsubscribe = await this.host.api.subscribeEvents({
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
      const msg = this.host.notifications.errMsg(err);
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Failed to load workspace: {0}', msg),
      );
      this.host.notifications.pushToast('error', t('Failed to load workspace: {0}', msg));
    } finally {
      if (life === this.lifecycle) this.host.loading = false;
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
    this.host.notifications.dispose();
    this.host.navigation.dispose();
    this.host.register.dispose();
    this.host.dashboard.dispose();
    this.host.analytics.dispose();
    this.host.budgets.dispose();
    this.host.editor.dispose();
  }

  applyMutationSummary(nextSummary: WorkspaceSummaryDto, startedHealthGen: number): void {
    const latestKnownVersion = Math.max(
      this.host.summary?.snapshotVersion ?? 0,
      this.host.registerLoadedVersion,
    );
    if (nextSummary.snapshotVersion < latestKnownVersion) {
      return; // Never let a delayed mutation reply revert a newer snapshot summary or write lock
    }
    this.publishSummary(nextSummary, startedHealthGen);
  }

  private publishHealth(health: WorkspaceHealthDto) {
    batch(() => {
      this.host.pendingHealthEvent = { gen: ++this.healthGen, health };
      if (this.host.summary) this.host.summary = { ...this.host.summary, health };
    });
  }

  private publishSummary(summary: WorkspaceSummaryDto, startedHealthGen: number): void {
    // Health events can advance independently while this summary is in flight.
    const health =
      this.host.pendingHealthEvent && this.host.pendingHealthEvent.gen > startedHealthGen
        ? this.host.pendingHealthEvent.health
        : startedHealthGen !== this.healthGen && this.host.summary
          ? this.host.summary.health
          : summary.health;
    batch(() => {
      if (summary.snapshotVersion !== this.host.summary?.snapshotVersion) clearAmountCache();
      this.host.summary = health === summary.health ? summary : { ...summary, health };
      // Off-register receipts don't observe registerRows. Invalidate both
      // completed and debounced reads as soon as their snapshot is superseded.
      const preview = this.host.draftDatePreview;
      if (preview && preview.snapshotVersion !== this.snapshotVersion)
        this.host.editor.syncDraftPreviewForCurrentState(preview.date);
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
    const errGen = ++this.host.notifications.refreshErrGen;
    try {
      await this.refreshAll(errGen, targetVersion);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        `${prefix}: ${this.host.notifications.errMsg(err)}`,
      );
    }
  }

  async refreshAll(passedErrGen?: number, targetVersion?: number): Promise<void> {
    const epoch = this.workspaceEpoch;
    const errGen = passedErrGen ?? ++this.host.notifications.refreshErrGen;
    const sumGen = ++this.summaryGen;
    const hGen = this.healthGen;
    this.refreshTarget = targetVersion ?? 0;
    try {
      const summary = await this.host.api.getWorkspaceSummary().catch(async (error) => {
        if (
          this.host.api.getWorkspaceHealth &&
          epoch === this.workspaceEpoch &&
          sumGen === this.summaryGen
        ) {
          const health = await this.host.api.getWorkspaceHealth().catch(() => null);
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
      this.host.analytics.markAllAnalyticsStale();
      this.host.budgets.markBudgetStale();
      this.host.dashboard.invalidate(true);
      const reads = await Promise.allSettled([
        this.host.dashboard.refreshCatalog(true),
        this.host.dashboard.readActiveDashboard(),
        this.host.register.refreshRegisterViews(true),
        this.host.activePage === 'analytics'
          ? this.host.analytics.refreshActiveAnalytics()
          : undefined,
        this.host.activePage === 'budgets' ? this.host.budgets.refreshBudgetOverview() : undefined,
      ]);
      if (epoch !== this.workspaceEpoch || sumGen !== this.summaryGen) return;
      for (const result of reads) if (result.status === 'rejected') throw result.reason;
      this.handledSnapshot = summary.snapshotVersion;
      this.host.notifications.clearRefreshErrorGuarded(errGen);
    } finally {
      if (sumGen === this.summaryGen) this.refreshTarget = 0;
    }
  }

  private async runHistoryAction(direction: 'undo' | 'redo'): Promise<void> {
    const label = direction === 'undo' ? t('Undo') : t('Redo');
    if (this.isMutationsLocked) {
      this.host.notifications.pushToast(
        'warning',
        this.host.notifications.resolveLockToastMessage(
          t('{0} is locked while workspace is invalid.', label),
        ),
      );
      return;
    }
    this.host.busy = true;
    const hGen = this.healthGen;
    try {
      const res =
        direction === 'undo'
          ? await this.host.api.undoLastAction()
          : await this.host.api.redoLastAction();
      this.applyMutationSummary(res.summary, hGen);
      this.host.busy = false;
      if (res.conflictReason) {
        this.host.notifications.pushToast(
          'warning',
          t('{0} refused: {1}', label, res.conflictReason),
        );
      } else if (res.applied) {
        this.host.notifications.pushToast(
          'info',
          direction === 'undo' ? t('Undid last change') : t('Redid change'),
        );
        this.requestRefreshForVersion(
          res.summary.snapshotVersion,
          t('{0} succeeded, but view refresh failed', label),
        );
      }
    } catch (err) {
      this.host.notifications.pushToast('error', this.host.notifications.errMsg(err));
      this.host.busy = false;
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
      !this.host.loading &&
      !this.host.switchingWorkspace &&
      !this.host.busy &&
      !this.host.fxSyncing &&
      !this.host.gitBackupBusy &&
      !this.host.budgets.budgetModalOpen &&
      this.host.activeModal.kind === 'none'
    );
  }

  private async pickWorkspace(): Promise<WorkspaceSwitchOutcome> {
    if (this.host.api.switchWorkspaceOutcome) return this.host.api.switchWorkspaceOutcome();
    // Legacy false conflates same-root rollback with picker cancellation.
    // Re-read in place so a muted update cannot be lost in either case.
    return (await this.host.api.switchWorkspace()) ? 'switched' : 'same_root';
  }

  async switchWorkspace(): Promise<void> {
    if (!this.canSwitchWorkspace) return;
    const current = this.captureSession();
    this.host.switchingWorkspace = true;
    try {
      const outcome = await this.pickWorkspace().catch((err) => {
        if (current())
          this.host.notifications.pushToast(
            'error',
            t('Could not switch workspace: {0}', this.host.notifications.errMsg(err)),
          );
        return null;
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
    } finally {
      this.host.switchingWorkspace = false;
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
    fresh.theme = this.host.theme;
    fresh.registerViewPref = this.host.registerViewPref;
    fresh.switchingWorkspace = true;
    Object.assign(this.host, fresh);
    this.workspaceGeneration.set(this.workspaceEpoch + 1);
  }

  async reload(): Promise<void> {
    this.host.busy = true;
    const errGen = ++this.host.notifications.refreshErrGen;
    this.suppressSnapshotEvents = true;
    this.suppressedSnapshotVersion = 0;
    try {
      const startedHealthGen = this.healthGen;
      const summary = await this.host.api.reloadWorkspace();
      let effectiveHealthGen = startedHealthGen;
      if (this.healthGen === startedHealthGen) {
        effectiveHealthGen = ++this.healthGen;
        this.host.pendingHealthEvent = null;
      }
      this.applyMutationSummary(summary, effectiveHealthGen);
      await this.refreshAll(errGen, summary.snapshotVersion);
      void this.refreshGitBackupStatus();
      this.host.notifications.pushToast('info', t('Workspace reloaded'));
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        errGen,
        t('Reload failed: {0}', this.host.notifications.errMsg(err)),
      );
      this.host.notifications.pushToast('error', this.host.notifications.errMsg(err));
    } finally {
      const pendingVersion = this.suppressedSnapshotVersion;
      this.suppressSnapshotEvents = false;
      this.suppressedSnapshotVersion = 0;
      this.host.busy = false;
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
      this.host.notifications.pushToast(
        'warning',
        this.host.notifications.resolveLockToastMessage(
          t('Writes are locked while viewing LKG snapshot. Fix diagnostics first.'),
        ),
      );
      return null;
    }
    if (this.host.fxSyncing) return null;
    this.host.fxSyncing = true;
    const life = this.lifecycle;
    const hGen = this.healthGen;
    try {
      const before = this.snapshotVersion;
      const res = await this.host.api.syncLatestFxRates();
      if (life !== this.lifecycle) return null;
      this.host.lastFxSync = res;
      this.applyMutationSummary(res.summary, hGen);
      this.host.fxSyncing = false;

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
        this.host.notifications.pushToast(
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
        this.host.notifications.pushToast(
          'warning',
          t('No matching FX rates found for {0} (left blank)', res.missingCurrencies.join(', ')),
        );
      } else {
        this.host.notifications.pushToast(
          'info',
          t('No foreign currencies to sync (base {0})', res.displayCurrency),
        );
      }
      return res;
    } catch (err) {
      if (life !== this.lifecycle) return null;
      this.host.notifications.pushToast(
        'error',
        t('FX sync failed: {0}', this.host.notifications.errMsg(err)),
      );
      this.host.fxSyncing = false;
      return null;
    }
  }

  private applyGitBackupStatus(next: GitBackupStatusDto, announceLockTransition = true): boolean {
    const minAcceptedVersion = Math.max(
      this.appliedGitStatusVersion,
      this.host.gitBackup?.statusVersion ?? 0,
    );
    if (next.statusVersion < minAcceptedVersion) {
      return false;
    }
    this.appliedGitStatusVersion = next.statusVersion;

    const prevPhase = this.host.gitBackup?.phase ?? null;
    this.host.gitBackup = next;
    if (announceLockTransition && next.mutationsLocked && next.phase !== prevPhase) {
      if (next.phase === 'diverged-mergeable') {
        this.host.notifications.pushToast(
          'warning',
          t(
            'Git history diverged from remote (clean merge available). Editing is locked until resolved.',
          ),
        );
      } else if (next.phase === 'diverged-conflict') {
        this.host.notifications.pushToast(
          'error',
          t('Git sync conflict detected. Editing is locked until resolved.'),
        );
      }
    }
    return true;
  }

  private async loadInitialGitBackupStatus(): Promise<void> {
    const gen = ++this.gitBackupGen;
    try {
      const status = await this.host.api.getGitBackupStatus();
      if (gen === this.gitBackupGen) {
        this.applyGitBackupStatus(status, true);
      }
    } catch (err) {
      if (gen === this.gitBackupGen) {
        this.host.gitBackupError = this.host.notifications.errMsg(err);
      }
    }
  }

  async refreshGitBackupStatus(): Promise<GitBackupStatusDto | null> {
    const gen = ++this.gitBackupGen;
    try {
      const status = await this.host.api.getGitBackupStatus();
      if (gen === this.gitBackupGen && this.applyGitBackupStatus(status, true)) {
        this.host.gitBackupError = null;
      }
      return this.host.gitBackup;
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      if (gen === this.gitBackupGen) {
        this.host.gitBackupError = msg;
      }
      return null;
    }
  }

  async initGitBackup(allowNested = false): Promise<GitBackupStatusDto | null> {
    if (this.host.gitBackupBusy) return null;
    this.host.gitBackupBusy = true;
    this.host.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.host.api.initGitBackup(allowNested);
      this.gitBackupGen++;
      this.applyGitBackupStatus(status, true);
      this.host.notifications.pushToast('success', t('Git backup initialized for workspace'));
      return status;
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
      return null;
    } finally {
      this.host.gitBackupBusy = false;
    }
  }

  async updateGitBackupSettings(
    settings: GitBackupSettingsDto,
  ): Promise<GitBackupStatusDto | null> {
    if (this.host.gitBackupBusy) return null;
    this.host.gitBackupBusy = true;
    this.host.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.host.api.updateGitBackupSettings(settings);
      this.gitBackupGen++;
      this.applyGitBackupStatus(status, true);
      this.host.notifications.pushToast('success', t('Git backup settings saved'));
      return status;
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
      return null;
    } finally {
      this.host.gitBackupBusy = false;
    }
  }

  async syncGitBackupNow(): Promise<GitBackupStatusDto | null> {
    if (this.host.gitBackupBusy) return null;
    this.host.gitBackupBusy = true;
    this.host.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.host.api.syncGitBackupNow();
      this.gitBackupGen++;
      const applied = this.applyGitBackupStatus(status, true);
      if (applied && !status.mutationsLocked) {
        if (status.phase === 'local-only') {
          this.host.notifications.pushToast('success', t('Committed workspace changes locally'));
        } else if (status.phase === 'idle') {
          this.host.notifications.pushToast('success', t('Git backup synced'));
        } else if (status.lastError) {
          this.host.notifications.pushToast('warning', status.lastError);
        }
      }
      return applied ? status : this.host.gitBackup;
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
      return null;
    } finally {
      this.host.gitBackupBusy = false;
    }
  }

  async resolveGitConflict(action: GitResolutionAction): Promise<GitBackupStatusDto | null> {
    if (this.host.gitBackupBusy) return null;
    this.host.gitBackupBusy = true;
    this.host.gitBackupError = null;
    this.gitBackupGen++;
    try {
      const status = await this.host.api.resolveGitConflict(action);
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
          this.host.notifications.pushToast('success', label);
        } else if (status.phase === 'auth-required' || status.phase === 'sync-error') {
          const detail = status.lastError ? ` (${status.lastError})` : '';
          const warningMsg =
            action === 'use-remote'
              ? t(
                  'Switched to remote branch locally, but workspace check reported an error{0}',
                  detail,
                )
              : t('Resolved Git conflict locally, but pushing to remote failed{0}', detail);
          this.host.notifications.pushToast('warning', warningMsg);
        } else if (status.phase === 'local-only' || status.phase === 'needs-upstream') {
          this.host.notifications.pushToast(
            'info',
            t('Resolved Git conflict locally (remote upstream is not configured)'),
          );
        }
      }
      void this.refreshAllSafe(t('Git resolution succeeded, but view refresh failed'));
      return applied ? status : this.host.gitBackup;
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
      return null;
    } finally {
      this.host.gitBackupBusy = false;
    }
  }

  async openWorkspaceInTerminal(): Promise<void> {
    try {
      await this.host.api.openWorkspaceInTerminal();
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
    }
  }

  async openWorkspaceInFolder(): Promise<void> {
    try {
      await this.host.api.openWorkspaceInFolder();
    } catch (err) {
      const msg = this.host.notifications.errMsg(err);
      this.host.gitBackupError = msg;
      this.host.notifications.pushToast('error', msg);
    }
  }
}
