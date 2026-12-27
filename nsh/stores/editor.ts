import { t } from '../i18n';
import type { BudgetImpact } from '../api/types';
import {
  EMPTY_REGISTER_FILTER,
  type CreateBalanceAssertionInput,
  type CreateTransactionsBatchInput,
  type EntityId,
  type IsoDate,
  type TransactionDto,
  type UpsertTransactionInput,
  type WorkspaceSummaryDto,
} from '../api/types';
import { isValidIsoDate, todayIso } from '../lib/date';
import { getRowDate } from '../lib/ledger/account';
import { buildRefundDraft, buildTransactionInput } from '../lib/ledger/links';
import {
  type TransactionSource,
  type ActiveModal,
  type ToastNotice,
  type DraftDatePreviewState,
  type SlipFlightRect,
  type PastedSlipFeedback,
  type StoreContext,
} from './state';

export class EditorStore {
  constructor(private readonly host: StoreContext) {}

  private nextModalSeq = 1;
  private nextPasteSeq = 1;
  private previewGen = 0;

  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private pendingGuardedAction: (() => void) | null = null;

  private draftPageResolvingKey: string | null = null;

  private pastedHighlightTimer: ReturnType<typeof setTimeout> | null = null;

  private cancelDraftPreviewTimer(): void {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
  }

  private async resolveCurrentPageForDraft(date: IsoDate): Promise<void> {
    if (
      this.host.register.registerPageEnd <= this.host.register.registerPageStart ||
      this.host.register.isCurrentPageFullyLoaded
    )
      return;
    const scopeKey = this.host.register.currentDraftChunkScopeKey;
    if (this.host.failedDraftChunkPageKey === scopeKey || this.draftPageResolvingKey === scopeKey) {
      return;
    }
    this.draftPageResolvingKey = scopeKey;
    try {
      await this.host.register.loadPageChunksQuietly(
        this.host.register.registerPageStart,
        this.host.register.registerPageEnd - 1,
      );
    } finally {
      if (this.draftPageResolvingKey === scopeKey) {
        this.draftPageResolvingKey = null;
      }
    }
    if (this.host.activeDraftDate === date && this.host.draftPreviewEnabled) {
      this.syncDraftPreviewForCurrentState(date);
    }
  }

  syncDraftPreviewForCurrentState(date: IsoDate): void {
    const onTransactions = this.host.activePage === 'transactions';
    const onFlatTransactions = onTransactions && !this.host.register.isBookshelfActive;
    const canLiveInUnloadedGap =
      onFlatTransactions && this.host.register.canDateExistInUnloadedCurrentPage(date);

    if (canLiveInUnloadedGap) {
      let exactLoaded = false;
      for (
        let i = this.host.register.registerPageStart;
        i < this.host.register.registerPageEnd;
        i++
      ) {
        const r = this.host.registerRows.get(i);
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
      this.host.draftDatePreview = null;
      return;
    }

    const cached = this.host.draftDatePreview;
    if (cached && this.matchesDraftPreview(cached) && cached.error === null) return;

    this.cancelDraftPreviewTimer();
    const gen = ++this.previewGen;
    const pending: DraftDatePreviewState = {
      date,
      workspaceEpoch: this.host.workspace.workspaceEpoch,
      draftSeq: this.host.draftSyncSeq,
      snapshotVersion: this.host.workspace.snapshotVersion,
      totalCount: 0,
      rows: [],
      loading: true,
      error: null,
    };
    this.host.draftDatePreview = pending;
    this.previewDebounceTimer = setTimeout(() => {
      this.previewDebounceTimer = null;
      void this.fetchDraftDatePreview(pending, gen);
    }, 120);
  }

  private needsDraftPreview(date: IsoDate): boolean {
    return (
      this.host.draftPreviewEnabled &&
      this.host.activeDraftDate === date &&
      (this.host.draftSyncSeq === null ||
        (this.host.activeModal.kind === 'transaction' &&
          this.host.activeModal.seq === this.host.draftSyncSeq)) &&
      (this.host.activePage !== 'transactions' ||
        this.host.register.isDraftDateOutOfRegisterSpan(date))
    );
  }

  private matchesDraftPreview(preview: DraftDatePreviewState): boolean {
    return (
      preview.workspaceEpoch === this.host.workspace.workspaceEpoch &&
      preview.draftSeq === this.host.draftSyncSeq &&
      preview.date === this.host.activeDraftDate &&
      preview.snapshotVersion === this.host.workspace.snapshotVersion
    );
  }

  setDraftSync(
    date: IsoDate | null,
    editingId: EntityId | null,
    ownerSeq?: number,
    enablePreviewQuery = true,
  ): void {
    this.host.draftSyncSeq = ownerSeq ?? null;
    this.host.editingTxId = editingId;
    this.host.draftPreviewEnabled = enablePreviewQuery;
    if (!date || !isValidIsoDate(date)) {
      this.host.activeDraftDate = null;
      this.cancelDraftPreviewTimer();
      this.previewGen++;
      this.host.draftDatePreview = null;
      return;
    }
    this.host.activeDraftDate = date;
    if (this.host.register.isBookshelfActive && this.host.archiveIndex) {
      const draftYear = Number(date.slice(0, 4));
      const draftYm = date.slice(0, 7);
      const outOfSpan = this.host.register.isDraftDateOutOfRegisterSpan(date);
      if (!outOfSpan && Number.isInteger(draftYear) && this.host.activeArchiveYear !== draftYear) {
        if (
          this.host.archiveIndex.years.includes(draftYear) ||
          !this.host.register.hasSliceFilter
        ) {
          this.host.activeArchiveYear = draftYear;
        }
      }
      if (this.host.openArchiveMonth !== null && this.host.openArchiveMonth !== draftYm) {
        if (this.host.archiveIndex.months.some((m) => m.yearMonth === draftYm)) {
          void this.host.register.openArchiveMonthBook(draftYm);
        } else {
          this.host.register.closeArchiveMonth();
        }
      }
    }
    this.syncDraftPreviewForCurrentState(date);
  }

  setDraftDirty(dirty: boolean, ownerSeq?: number): void {
    if (
      ownerSeq !== undefined &&
      this.host.activeModal.kind === 'transaction' &&
      this.host.activeModal.seq !== ownerSeq
    ) {
      return;
    }
    this.host.isDraftDirty = dirty;
    if (!dirty) {
      this.host.discardConfirmOpen = false;
      this.pendingGuardedAction = null;
    }
  }

  confirmDiscardDraft(): void {
    const action = this.pendingGuardedAction;
    this.pendingGuardedAction = null;
    this.host.discardConfirmOpen = false;
    this.host.isDraftDirty = false;
    action?.();
  }

  cancelDiscardDraft(): void {
    this.pendingGuardedAction = null;
    this.host.discardConfirmOpen = false;
  }

  private async fetchDraftDatePreview(pending: DraftDatePreviewState, gen: number): Promise<void> {
    const { date, snapshotVersion } = pending;
    const current = () =>
      gen === this.previewGen && this.matchesDraftPreview(pending) && this.needsDraftPreview(date);
    if (!current()) return;
    try {
      const res = await this.host.register.readRegisterPage({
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
          this.host.workspace.requestRefreshForVersion(
            res.snapshotVersion,
            t('Snapshot updated, but view refresh failed'),
          );
        throw Error(t('Register snapshot kept changing during refresh; please retry'));
      }
      this.host.draftDatePreview = {
        ...pending,
        totalCount: res.totalCount,
        rows: res.rows,
        loading: false,
      };
    } catch (err) {
      if (!current()) return;
      this.host.draftDatePreview = {
        ...pending,
        loading: false,
        error: this.host.notifications.errMsg(err),
      };
    }
  }

  clearDraftSync(expectedSeq?: number): void {
    if (
      expectedSeq !== undefined &&
      this.host.draftSyncSeq !== null &&
      this.host.draftSyncSeq !== expectedSeq
    ) {
      return;
    }
    this.host.draftSyncSeq = null;
    this.host.draftPreviewEnabled = false;
    this.host.activeDraftDate = null;
    this.host.editingTxId = null;
    this.host.isDraftDirty = false;
    this.host.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.cancelDraftPreviewTimer();
    this.previewGen++;
    this.host.draftDatePreview = null;
    if (
      this.host.archiveIndex &&
      !this.host.openArchiveMonth &&
      this.host.activeArchiveYear !== null &&
      !this.host.archiveIndex.years.includes(this.host.activeArchiveYear)
    ) {
      this.host.activeArchiveYear = this.host.archiveIndex.years[0] ?? null;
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
    this.host.lastPastedTx = feedback;
    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = setTimeout(() => {
      this.pastedHighlightTimer = null;
      if (this.host.lastPastedTx?.seq === feedback.seq) {
        this.host.lastPastedTx = null;
      }
    }, 760);
  }

  private openGuardedModal(
    buildModal: (seq: number) => ActiveModal,
    lockedMessage = t('Writes are locked while viewing LKG snapshot.'),
    force = false,
  ): boolean {
    if (this.host.workspace.isMutationsLocked) {
      this.host.notifications.pushToast(
        'warning',
        this.host.notifications.resolveLockToastMessage(lockedMessage),
      );
      return false;
    }
    if (!force && this.host.activeModal.kind === 'transaction' && this.host.isDraftDirty) {
      this.host.commandPaletteOpen = false;
      this.host.shortcutsHelpOpen = false;
      this.host.gitBackupModalOpen = false;
      this.pendingGuardedAction = () => {
        this.openGuardedModal(buildModal, lockedMessage, true);
      };
      this.host.discardConfirmOpen = true;
      return false;
    }
    this.host.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.host.isDraftDirty = false;
    this.host.commandPaletteOpen = false;
    this.host.shortcutsHelpOpen = false;
    this.host.gitBackupModalOpen = false;
    const nextModal = buildModal(this.nextModalSeq++);
    this.host.activeModal = nextModal;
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
    if (!this.host.register.isRegisterActive || this.host.busy) return;
    const row = this.host.register.getSelectedRow();
    if (row?.kind !== 'transaction' || row.transaction?.status !== 'pending') return;
    if (this.host.workspace.isMutationsLocked) {
      this.host.notifications.pushToast(
        'warning',
        this.host.notifications.resolveLockToastMessage(
          t('Editing is locked while viewing LKG snapshot.'),
        ),
      );
      return;
    }
    const source = this.host.register.transactionSource(row.transaction);
    if (!source || source.sourceVersion !== this.host.summary?.snapshotVersion) return;
    await this.saveTransaction(
      { ...buildTransactionInput(row.transaction), status: 'cleared' },
      source,
    );
  }

  // All edit entry points (including shortcuts and posting actions) meet here.
  // A detached transaction has no trustworthy version. Use the entire fresh
  // object, not just the version accompanying the re-read.
  private async openFromTransaction(
    tx: TransactionDto,
    build: (row: TransactionDto, source: TransactionSource, seq: number) => ActiveModal,
  ) {
    if (this.host.busy || this.host.switchingWorkspace) return;
    const epoch = this.host.workspace.workspaceEpoch;
    const modal = this.host.activeModal;
    const nextSeq = this.nextModalSeq;
    try {
      let source = this.host.register.transactionSource(tx);
      if (!source) {
        const page = await this.host.register.readRegisterPage({
          filter: { ...EMPTY_REGISTER_FILTER, txIds: [tx.id] },
          offset: 0,
          limit: 1,
          sortDirection: 'asc',
        });
        if (
          epoch !== this.host.workspace.workspaceEpoch ||
          modal !== this.host.activeModal ||
          nextSeq !== this.nextModalSeq ||
          this.host.switchingWorkspace ||
          this.host.busy
        )
          return;
        const fresh = page.rows[0]?.transaction;
        if (!fresh || fresh.id !== tx.id) throw Error(t('SOURCE_CHANGED Transaction changed'));
        tx = fresh;
        source = this.host.register.transactionSource(tx);
      }
      if (
        !source ||
        source.workspaceEpoch !== epoch ||
        source.entityId !== tx.id ||
        source.sourceVersion !== this.host.summary?.snapshotVersion
      ) {
        throw Error(t('SOURCE_CHANGED Transaction changed'));
      }
      const origin = source;
      this.openGuardedModal((seq) => build(tx, origin, seq));
    } catch (err) {
      if (epoch === this.host.workspace.workspaceEpoch)
        this.host.notifications.pushToast('error', this.transactionError(err));
    }
  }

  openEditTransaction(tx: TransactionDto) {
    return this.openFromTransaction(tx, (initial, source, seq) => ({
      kind: 'transaction',
      seq,
      mode: 'edit',
      initial,
      source,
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
      defaultAccount: defaultAccount ?? this.host.filter.accountPrefix ?? null,
    }));
  }

  openPostingActions(tx: TransactionDto) {
    return this.openFromTransaction(tx, (transaction, _source, seq) => ({
      kind: 'posting-actions',
      seq,
      transaction,
    }));
  }

  openRefundTransaction(tx: TransactionDto, businessPostingIndex: number) {
    return this.openFromTransaction(tx, (row, source, seq) => {
      const today = todayIso();
      const { draft, refund, link } = buildRefundDraft(row, businessPostingIndex, today);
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

  openInstallmentPlan(tx: TransactionDto, postingIndex: number) {
    return this.openFromTransaction(tx, (transaction, source, seq) => ({
      kind: 'installment',
      seq,
      transaction,
      source,
      postingIndex,
    }));
  }

  openRepeatTransaction(tx: TransactionDto, postingIndex: number) {
    return this.openFromTransaction(tx, (transaction, source, seq) => ({
      kind: 'repeat',
      seq,
      transaction,
      source,
      postingIndex,
    }));
  }

  openCommandPalette(): void {
    this.host.shortcutsHelpOpen = false;
    this.host.gitBackupModalOpen = false;
    this.host.commandPaletteOpen = true;
  }

  closeCommandPalette(): void {
    this.host.commandPaletteOpen = false;
  }

  openShortcutsHelp(): void {
    this.host.commandPaletteOpen = false;
    this.host.gitBackupModalOpen = false;
    this.host.shortcutsHelpOpen = true;
  }

  closeShortcutsHelp(): void {
    this.host.shortcutsHelpOpen = false;
  }

  openGitBackupModal(): void {
    this.host.commandPaletteOpen = false;
    this.host.shortcutsHelpOpen = false;
    this.host.gitBackupError = null;
    this.host.gitBackupModalOpen = true;
    if (!this.host.gitBackupBusy) {
      void this.host.workspace.refreshGitBackupStatus();
    }
  }

  closeGitBackupModal(): void {
    this.host.gitBackupModalOpen = false;
    this.host.gitBackupError = null;
  }

  toggleShortcutsHelp(): void {
    if (this.host.shortcutsHelpOpen) {
      this.closeShortcutsHelp();
    } else {
      this.openShortcutsHelp();
    }
  }

  requestCloseModal(expectedSeq?: number): void {
    if (expectedSeq !== undefined) {
      if (this.host.activeModal.kind === 'none' || this.host.activeModal.seq !== expectedSeq) {
        return;
      }
    }
    if (this.host.activeModal.kind === 'transaction' && this.host.isDraftDirty) {
      const seq = this.host.activeModal.seq;
      this.pendingGuardedAction = () => {
        this.closeModal(seq);
      };
      this.host.discardConfirmOpen = true;
      return;
    }
    this.closeModal(expectedSeq);
  }

  closeModal(expectedSeq?: number): void {
    if (expectedSeq !== undefined) {
      if (this.host.activeModal.kind === 'none' || this.host.activeModal.seq !== expectedSeq) {
        return; // Never close an unrelated newly opened modal (P1.2)
      }
    }
    if (this.host.activeModal.kind === 'transaction') {
      this.clearDraftSync(this.host.activeModal.seq);
    }
    this.host.isDraftDirty = false;
    this.host.discardConfirmOpen = false;
    this.pendingGuardedAction = null;
    this.host.activeModal = { kind: 'none' };
  }

  // ---- Mutations (P1.2: Commit returns immediately; read refresh runs asynchronously) ----

  async runMutation<T extends { summary: WorkspaceSummaryDto; snapshotVersion: number }>(
    execute: () => Promise<T>,
    toastTone: ToastNotice['tone'],
    getToastMessage: (res: T) => string,
    refreshFailurePrefix: string,
    describeError: (error: unknown) => string = (error) => this.host.notifications.errMsg(error),
  ): Promise<boolean> {
    if (this.host.busy) return false;
    const current = this.host.workspace.captureSession();
    this.host.busy = true;
    const hGen = this.host.workspace.healthGen;
    let res: T;
    try {
      res = await execute();
      if (!current()) return true;
    } catch (err) {
      if (!current()) return false;
      const message = describeError(err);
      if (message !== 'Change cancelled') this.host.notifications.pushToast('error', message);
      if (/STALE_SNAPSHOT|SOURCE_CHANGED/.test(message) && this.host.activePage === 'budgets')
        void this.host.workspace.refreshAllSafe();
      this.host.busy = false;
      return false;
    }

    // Acknowledged writes must leave the submit path even if updating the
    // view fails. Async reads report their errors through refreshAllSafe.
    try {
      this.host.workspace.applyMutationSummary(res.summary, hGen);
      this.host.notifications.pushToast(toastTone, getToastMessage(res));
      this.host.workspace.requestRefreshForVersion(res.snapshotVersion, refreshFailurePrefix);
    } catch (err) {
      this.host.notifications.setRefreshErrorGuarded(
        ++this.host.notifications.refreshErrGen,
        `${refreshFailurePrefix}: ${this.host.notifications.errMsg(err)}`,
      );
    } finally {
      this.host.busy = false;
    }
    return true;
  }

  private acceptImpact: ((answer: boolean) => void) | null = null;

  finishBudgetImpact(answer: boolean) {
    const accept = this.acceptImpact;
    this.acceptImpact = null;
    this.host.budgetImpact = null;
    accept?.(answer);
  }

  mutationVersion(snapshot: { snapshotVersion: number } | null = this.host.summary) {
    if (!snapshot) throw Error(t('STALE_SNAPSHOT Load the workspace before saving'));
    return snapshot.snapshotVersion;
  }

  checkedVersion(version = this.mutationVersion(this.host.budgetOverview ?? this.host.summary)) {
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
      const page = await this.host.api.getBudgetResolutionItems({
        asOfDate: todayIso(),
        transactionId: id,
        limit: 1,
      });
      if (page.snapshotVersion !== expectedVersion)
        throw Error(t('SOURCE_CHANGED Transaction changed'));
      if (!page.items[0]?.history.length) return;
    }
    const result = await this.host.api.previewBudgetImpact({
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
    if (this.host.budgetImpact) throw Error(t('Another change is being reviewed'));
    this.host.budgetImpact = result;
    const accepted = await new Promise<boolean>((resolve) => (this.acceptImpact = resolve));
    if (!accepted) throw Error('Change cancelled');
  }

  private transactionError(error: unknown) {
    const message = this.host.notifications.errMsg(error);
    return /STALE_SNAPSHOT|SOURCE_CHANGED/.test(message)
      ? `${message} · ${t('Reload workspace')} → ${t('Reopen')} → ${t('Review')}`
      : message;
  }

  private transactionVersion(id: EntityId | null, source?: TransactionSource) {
    if (this.host.switchingWorkspace) throw Error(t('SOURCE_CHANGED Transaction changed'));
    if (!source && id === null) return this.mutationVersion();
    if (
      !source ||
      source.workspaceEpoch !== this.host.workspace.workspaceEpoch ||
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
        if (this.host.summary?.hasBudgetResolutions && input.id)
          await this.reviewBudgetChange('transaction', { transaction: input }, version);
        const res = await this.host.api.upsertTransaction(input, version);
        this.host.lastSavedEntityId = res.entityId ?? input.id;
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
        if (this.host.summary?.hasBudgetResolutions && input.sourceTxUpdate)
          await this.reviewBudgetChange(
            'transaction',
            { transaction: input.sourceTxUpdate },
            version,
          );
        const res = await this.host.api.createTransactionsBatch(input, version);
        this.host.lastSavedEntityId = res.entityIds[0] ?? null;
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
        if (this.host.summary?.hasBudgetResolutions)
          await this.reviewBudgetChange('transaction', { deleteId: id }, version);
        return this.host.api.deleteTransaction(id, version);
      },
      'info',
      () => t('Transaction deleted'),
      t('Transaction deleted, but view refresh failed'),
    );
  }

  saveBalanceAssertion(input: CreateBalanceAssertionInput): Promise<boolean> {
    return this.runMutation(
      () =>
        this.host.api.createBalanceAssertion(
          input,
          this.checkedVersion(
            this.host.activeModal.kind === 'balance'
              ? this.host.activeModal.sourceVersion
              : this.mutationVersion(),
          ),
        ),
      'success',
      () => t('Balance assertion recorded for {0} ({1})', input.account, input.date),
      t('Balance assertion was saved, but view refresh failed'),
    );
  }

  async removeBalanceAssertion(id: EntityId, version = this.mutationVersion()): Promise<void> {
    await this.runMutation(
      () => this.host.api.deleteBalanceAssertion(id, this.checkedVersion(version)),
      'info',
      () => t('Balance assertion deleted'),
      t('Balance assertion deleted, but view refresh failed'),
    );
  }

  dispose() {
    this.finishBudgetImpact(false);
    this.previewGen++;
    this.cancelDraftPreviewTimer();
    this.pendingGuardedAction = null;
    this.draftPageResolvingKey = null;
    if (this.pastedHighlightTimer !== null) clearTimeout(this.pastedHighlightTimer);
    this.pastedHighlightTimer = null;
  }
}
