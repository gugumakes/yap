import { createNativeLedgerClient } from './api/nativeClient';
import { type LedgerStoreApi } from './api/types';
import { LedgerState, type StoreContext } from './stores/state';
export type {
  ActiveModal,
  AppPage,
  AnalyticsTab,
  ToastNotice,
  DraftDatePreviewState,
  SlipFlightRect,
  PastedSlipFeedback,
  RegisterViewMode,
} from './stores/state';
export { REGISTER_VIEW_PAGE_SIZE, ARCHIVE_AUTO_FLATTEN_MAX_ROWS } from './stores/register';
import { NotificationsStore } from './stores/notifications';
import { NavigationStore } from './stores/navigation';
import { WorkspaceStore } from './stores/workspace';
import { RegisterStore } from './stores/register';
import { DashboardStore } from './stores/dashboard';
import { AnalyticsStore } from './stores/analytics';
import { BudgetsStore } from './stores/budgets';
import { EditorStore } from './stores/editor';

// Stable page API. The shared state installs one signal per field before any
// controller is constructed. No controller imports the singleton.
export class LedgerStore extends LedgerState implements StoreContext {
  private client?: LedgerStoreApi;
  get api(): LedgerStoreApi {
    return (this.client ??= createNativeLedgerClient());
  }

  constructor(apiOverride?: LedgerStoreApi) {
    super();
    this.client = apiOverride;
  }

  readonly notifications = new NotificationsStore(this);
  readonly navigation = new NavigationStore(this);
  readonly workspace = new WorkspaceStore(this);
  readonly register = new RegisterStore(this);
  readonly dashboard = new DashboardStore(this);
  readonly analytics = new AnalyticsStore(this);
  readonly budgets = new BudgetsStore(this);
  readonly editor = new EditorStore(this);

  // NotificationsStore
  readonly applyTheme = this.notifications.applyTheme.bind(this.notifications);
  readonly toggleTheme = this.notifications.toggleTheme.bind(this.notifications);
  readonly pushToast = this.notifications.pushToast.bind(this.notifications);
  readonly dismissToast = this.notifications.dismissToast.bind(this.notifications);
  readonly dismissRefreshError = this.notifications.dismissRefreshError.bind(this.notifications);

  // NavigationStore
  get restoring() {
    return this.navigation.restoring;
  }
  readonly restoredScrollTop = this.navigation.restoredScrollTop.bind(this.navigation);
  get canGoBack() {
    return this.navigation.canGoBack;
  }
  readonly goBack = this.navigation.goBack.bind(this.navigation);
  readonly drillToFutureMonth = this.navigation.drillToFutureMonth.bind(this.navigation);
  readonly drillToFutureDate = this.navigation.drillToFutureDate.bind(this.navigation);
  readonly drillToSingleDate = this.navigation.drillToSingleDate.bind(this.navigation);
  readonly navigate = this.navigation.navigate.bind(this.navigation);
  readonly drillToTransactions = this.navigation.drillToTransactions.bind(this.navigation);
  readonly openAccountView = this.navigation.openAccountView.bind(this.navigation);
  readonly filterByLink = this.navigation.filterByLink.bind(this.navigation);

  // WorkspaceStore
  get workspaceEpoch() {
    return this.workspace.workspaceEpoch;
  }
  get ownerMode() {
    return this.workspace.ownerMode;
  }
  get ownerEmojis() {
    return this.workspace.ownerEmojis;
  }
  get knownOwners() {
    return this.workspace.knownOwners;
  }
  get health() {
    return this.workspace.health;
  }
  get isMutationsLocked() {
    return this.workspace.isMutationsLocked;
  }
  readonly init = this.workspace.init.bind(this.workspace);
  readonly destroy = this.workspace.destroy.bind(this.workspace);
  readonly refreshAll = this.workspace.refreshAll.bind(this.workspace);
  readonly undo = this.workspace.undo.bind(this.workspace);
  readonly redo = this.workspace.redo.bind(this.workspace);
  get canSwitchWorkspace() {
    return this.workspace.canSwitchWorkspace;
  }
  readonly switchWorkspace = this.workspace.switchWorkspace.bind(this.workspace);
  readonly reload = this.workspace.reload.bind(this.workspace);
  readonly syncLatestFxRates = this.workspace.syncLatestFxRates.bind(this.workspace);
  readonly refreshGitBackupStatus = this.workspace.refreshGitBackupStatus.bind(this.workspace);
  readonly initGitBackup = this.workspace.initGitBackup.bind(this.workspace);
  readonly updateGitBackupSettings = this.workspace.updateGitBackupSettings.bind(this.workspace);
  readonly syncGitBackupNow = this.workspace.syncGitBackupNow.bind(this.workspace);
  readonly resolveGitConflict = this.workspace.resolveGitConflict.bind(this.workspace);
  readonly openWorkspaceInTerminal = this.workspace.openWorkspaceInTerminal.bind(this.workspace);
  readonly openWorkspaceInFolder = this.workspace.openWorkspaceInFolder.bind(this.workspace);

  // RegisterStore
  get registerCutoff() {
    return this.register.registerCutoff;
  }
  get defaultDateTo() {
    return this.register.defaultDateTo;
  }
  get effectiveAsOfDate() {
    return this.register.effectiveAsOfDate;
  }
  get isRegisterActive() {
    return this.register.isRegisterActive;
  }
  get registerTotalPages() {
    return this.register.registerTotalPages;
  }
  get registerPageStart() {
    return this.register.registerPageStart;
  }
  get registerPageEnd() {
    return this.register.registerPageEnd;
  }
  get hasSliceFilter() {
    return this.register.hasSliceFilter;
  }
  get hasFilterBarFilter() {
    return this.register.hasFilterBarFilter;
  }
  get hasActiveFilter() {
    return this.register.hasActiveFilter;
  }
  get isArchiveAutoFlattened() {
    return this.register.isArchiveAutoFlattened;
  }
  get effectiveRegisterViewMode() {
    return this.register.effectiveRegisterViewMode;
  }
  get isBookshelfActive() {
    return this.register.isBookshelfActive;
  }
  get needsArchiveIndex() {
    return this.register.needsArchiveIndex;
  }
  get needsOpenArchiveMonth() {
    return this.register.needsOpenArchiveMonth;
  }
  get needsFlatRegister() {
    return this.register.needsFlatRegister;
  }
  get activeArchiveYearMonths() {
    return this.register.activeArchiveYearMonths;
  }
  get archiveYearsForPager() {
    return this.register.archiveYearsForPager;
  }
  get hasUnloadedOlderRowsInOpenMonth() {
    return this.register.hasUnloadedOlderRowsInOpenMonth;
  }
  get hasUnloadedNewerRowsInOpenMonth() {
    return this.register.hasUnloadedNewerRowsInOpenMonth;
  }
  get isCurrentPageFullyLoaded() {
    return this.register.isCurrentPageFullyLoaded;
  }
  get hasUnloadedOlderRowsOnPage() {
    return this.register.hasUnloadedOlderRowsOnPage;
  }
  get hasUnloadedNewerRowsOnPage() {
    return this.register.hasUnloadedNewerRowsOnPage;
  }
  readonly isDraftDateOutOfRegisterSpan = this.register.isDraftDateOutOfRegisterSpan.bind(
    this.register,
  );
  readonly transactionSource = this.register.transactionSource.bind(this.register);
  readonly syncRegisterForActiveView = this.register.syncRegisterForActiveView.bind(this.register);
  readonly setAsOfDate = this.register.setAsOfDate.bind(this.register);
  readonly setFilter = this.register.setFilter.bind(this.register);
  readonly resetFilter = this.register.resetFilter.bind(this.register);
  readonly resetFilterBar = this.register.resetFilterBar.bind(this.register);
  readonly resetAccountTreeFilter = this.register.resetAccountTreeFilter.bind(this.register);
  readonly toggleSortDirection = this.register.toggleSortDirection.bind(this.register);
  readonly setRegisterViewPref = this.register.setRegisterViewPref.bind(this.register);
  readonly overrideAutoFlattenToBooks = this.register.overrideAutoFlattenToBooks.bind(
    this.register,
  );
  readonly setArchiveYear = this.register.setArchiveYear.bind(this.register);
  readonly closeArchiveMonth = this.register.closeArchiveMonth.bind(this.register);
  readonly openArchiveMonthBook = this.register.openArchiveMonthBook.bind(this.register);
  readonly toggleArchiveMonth = this.register.toggleArchiveMonth.bind(this.register);
  readonly refreshArchiveState = this.register.refreshArchiveState.bind(this.register);
  readonly refreshArchiveIndex = this.register.refreshArchiveIndex.bind(this.register);
  readonly reloadOpenArchiveMonth = this.register.reloadOpenArchiveMonth.bind(this.register);
  readonly ensureArchiveMonthRangeLoaded = this.register.ensureArchiveMonthRangeLoaded.bind(
    this.register,
  );
  readonly setRegisterPage = this.register.setRegisterPage.bind(this.register);
  readonly reloadRegisterFromStart = this.register.reloadRegisterFromStart.bind(this.register);
  readonly reloadRegisterPreservingWindow = this.register.reloadRegisterPreservingWindow.bind(
    this.register,
  );
  readonly ensureRangeLoaded = this.register.ensureRangeLoaded.bind(this.register);
  readonly getRowAt = this.register.getRowAt.bind(this.register);
  readonly getSelectedRow = this.register.getSelectedRow.bind(this.register);
  readonly getSelectedRowDate = this.register.getSelectedRowDate.bind(this.register);
  readonly moveSelection = this.register.moveSelection.bind(this.register);

  readonly moveSelectionByDay = this.register.moveSelectionByDay.bind(this.register);

  // DashboardStore
  get periodAccounts() {
    return this.dashboard.periodAccounts;
  }
  get filterCatalog() {
    return this.dashboard.filterCatalog;
  }
  readonly setDashboardRangeMonths = this.dashboard.setDashboardRangeMonths.bind(this.dashboard);
  readonly setRatesVisible = this.dashboard.setRatesVisible.bind(this.dashboard);
  readonly readAccountTree = this.dashboard.readAccountTree.bind(this.dashboard);

  // AnalyticsStore
  readonly refreshActiveAnalytics = this.analytics.refreshActiveAnalytics.bind(this.analytics);
  readonly setAnalyticsTab = this.analytics.setAnalyticsTab.bind(this.analytics);
  readonly openAnalytics = this.analytics.openAnalytics.bind(this.analytics);
  readonly setAnalyticsCashflowMonths = this.analytics.setAnalyticsCashflowMonths.bind(
    this.analytics,
  );
  readonly setAnalyticsSankeyDepth = this.analytics.setAnalyticsSankeyDepth.bind(this.analytics);
  readonly setAnalyticsBreakdownRoot = this.analytics.setAnalyticsBreakdownRoot.bind(
    this.analytics,
  );
  readonly setAnalyticsNetWorthMonths = this.analytics.setAnalyticsNetWorthMonths.bind(
    this.analytics,
  );
  readonly setAnalyticsNetWorthGroupBy = this.analytics.setAnalyticsNetWorthGroupBy.bind(
    this.analytics,
  );
  readonly setAnalyticsActivityYear = this.analytics.setAnalyticsActivityYear.bind(this.analytics);
  readonly setAnalyticsActivityDimension = this.analytics.setAnalyticsActivityDimension.bind(
    this.analytics,
  );
  readonly setAnalyticsSelectedProject = this.analytics.setAnalyticsSelectedProject.bind(
    this.analytics,
  );
  readonly setAnalyticsUpcomingMonths = this.analytics.setAnalyticsUpcomingMonths.bind(
    this.analytics,
  );

  // BudgetsStore
  readonly budgetDialog = this.budgets.budgetDialog;
  get budgetModalOpen() {
    return this.budgets.budgetModalOpen;
  }
  get budgetSnapshotStale() {
    return this.budgets.budgetSnapshotStale;
  }
  readonly budgetPayments = this.budgets.budgetPayments.bind(this.budgets);
  readonly previewSettlement = this.budgets.previewSettlement.bind(this.budgets);
  readonly cancelSettlement = this.budgets.cancelSettlement.bind(this.budgets);
  readonly applySettlement = this.budgets.applySettlement.bind(this.budgets);
  readonly openBudgetTransaction = this.budgets.openBudgetTransaction.bind(this.budgets);
  readonly refreshBudgetOverview = this.budgets.refreshBudgetOverview.bind(this.budgets);
  readonly setBudgetAsOfDate = this.budgets.setBudgetAsOfDate.bind(this.budgets);
  readonly openNewProjectInBudgets = this.budgets.openNewProjectInBudgets.bind(this.budgets);
  readonly reviewBudgetEnvelope = this.budgets.reviewBudgetEnvelope.bind(this.budgets);
  readonly getBudgetAllocations = this.budgets.getBudgetAllocations.bind(this.budgets);
  readonly upsertProject = this.budgets.upsertProject.bind(this.budgets);
  readonly upsertProjectWithCaps = this.budgets.upsertProjectWithCaps.bind(this.budgets);
  readonly previewCloseProject = this.budgets.previewCloseProject.bind(this.budgets);
  readonly closeProject = this.budgets.closeProject.bind(this.budgets);
  readonly reopenProject = this.budgets.reopenProject.bind(this.budgets);
  readonly setAccountsOnBudget = this.budgets.setAccountsOnBudget.bind(this.budgets);
  readonly setBudgetStartDate = this.budgets.setBudgetStartDate.bind(this.budgets);
  readonly upsertBudgetEnvelope = this.budgets.upsertBudgetEnvelope.bind(this.budgets);
  readonly deleteBudgetEnvelope = this.budgets.deleteBudgetEnvelope.bind(this.budgets);
  readonly archiveBudgetEnvelope = this.budgets.archiveBudgetEnvelope.bind(this.budgets);
  readonly upsertProjectBudgetCap = this.budgets.upsertProjectBudgetCap.bind(this.budgets);
  readonly deleteProjectBudgetCap = this.budgets.deleteProjectBudgetCap.bind(this.budgets);
  readonly upsertBudgetAllocation = this.budgets.upsertBudgetAllocation.bind(this.budgets);
  readonly deleteBudgetAllocation = this.budgets.deleteBudgetAllocation.bind(this.budgets);
  readonly createBudgetAllocationsBatch = this.budgets.createBudgetAllocationsBatch.bind(
    this.budgets,
  );
  readonly drillBudgetEnvelopeToTransactions = this.budgets.drillBudgetEnvelopeToTransactions.bind(
    this.budgets,
  );
  readonly drillUnbudgetedToTransactions = this.budgets.drillUnbudgetedToTransactions.bind(
    this.budgets,
  );

  // EditorStore
  readonly setDraftSync = this.editor.setDraftSync.bind(this.editor);
  readonly setDraftDirty = this.editor.setDraftDirty.bind(this.editor);
  readonly confirmDiscardDraft = this.editor.confirmDiscardDraft.bind(this.editor);
  readonly cancelDiscardDraft = this.editor.cancelDiscardDraft.bind(this.editor);
  readonly clearDraftSync = this.editor.clearDraftSync.bind(this.editor);
  readonly markJustPasted = this.editor.markJustPasted.bind(this.editor);
  readonly openNewTransaction = this.editor.openNewTransaction.bind(this.editor);
  readonly clearSelectedTransaction = this.editor.clearSelectedTransaction.bind(this.editor);
  readonly openEditTransaction = this.editor.openEditTransaction.bind(this.editor);
  readonly openDuplicateTransaction = this.editor.openDuplicateTransaction.bind(this.editor);
  readonly openNewBalanceAssertion = this.editor.openNewBalanceAssertion.bind(this.editor);
  readonly openPostingActions = this.editor.openPostingActions.bind(this.editor);
  readonly openRefundTransaction = this.editor.openRefundTransaction.bind(this.editor);
  readonly openInstallmentPlan = this.editor.openInstallmentPlan.bind(this.editor);
  readonly openRepeatTransaction = this.editor.openRepeatTransaction.bind(this.editor);
  readonly openCommandPalette = this.editor.openCommandPalette.bind(this.editor);
  readonly closeCommandPalette = this.editor.closeCommandPalette.bind(this.editor);
  readonly openShortcutsHelp = this.editor.openShortcutsHelp.bind(this.editor);
  readonly closeShortcutsHelp = this.editor.closeShortcutsHelp.bind(this.editor);
  readonly openGitBackupModal = this.editor.openGitBackupModal.bind(this.editor);
  readonly closeGitBackupModal = this.editor.closeGitBackupModal.bind(this.editor);
  readonly toggleShortcutsHelp = this.editor.toggleShortcutsHelp.bind(this.editor);
  readonly requestCloseModal = this.editor.requestCloseModal.bind(this.editor);
  readonly closeModal = this.editor.closeModal.bind(this.editor);
  readonly finishBudgetImpact = this.editor.finishBudgetImpact.bind(this.editor);
  readonly saveTransaction = this.editor.saveTransaction.bind(this.editor);
  readonly saveTransactionsBatch = this.editor.saveTransactionsBatch.bind(this.editor);
  readonly removeTransaction = this.editor.removeTransaction.bind(this.editor);
  readonly saveBalanceAssertion = this.editor.saveBalanceAssertion.bind(this.editor);
  readonly removeBalanceAssertion = this.editor.removeBalanceAssertion.bind(this.editor);
}
export const ledger = new LedgerStore();
