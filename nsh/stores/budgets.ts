import { batch, signal } from 'nsh';
import type { BudgetDialog, BudgetSource, OpenBudgetDialog, Snapshot } from '../budgets/session';
import { LoadingFrame, memo } from '../runtime';
import { t } from '../i18n';
import type { ResolutionFilter, ResolutionRequest } from '../api/types';
import {
  EMPTY_REGISTER_FILTER,
  type AccountOnBudgetUpdateDto,
  type BudgetAllocationDto,
  type BudgetAllocationFilterDto,
  type BudgetEnvelopeEvaluationDto,
  type CloseProjectInputDto,
  type EntityId,
  type IsoDate,
  type ProjectBudgetCapDto,
  type PreviewCloseProjectInputDto,
  type ProjectBudgetSummaryDto,
  type RawProjectDto,
  type UnbudgetedOutflowItemDto,
  type UpsertBudgetAllocationInput,
  type UpsertBudgetEnvelopeInput,
  type UpsertProjectWithCapsInputDto,
} from '../api/types';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import type { StoreContext } from './state';

export class BudgetsStore {
  constructor(private readonly host: StoreContext) {
    this.dialogOpen = memo(() => this.budgetDialog() !== null);
  }
  private readonly loadingFrame = new LoadingFrame();
  readonly budgetDialog = signal<OpenBudgetDialog | null>(null);

  captureSource(snapshot: Snapshot): BudgetSource {
    return {
      snapshot,
      sourceVersion: snapshot.snapshotVersion,
      workspaceEpoch: this.host.workspace.workspaceEpoch,
    };
  }

  openDialog(dialog: BudgetDialog, source?: BudgetSource) {
    const snapshot = this.host.budgetOverview;
    if (!snapshot) return;
    this.budgetDialog.set({ ...dialog, source: source ?? this.captureSource(snapshot) });
  }

  sourceChanged({ snapshot, sourceVersion, workspaceEpoch }: BudgetSource) {
    return (
      this.host.switchingWorkspace ||
      workspaceEpoch !== this.host.workspace.workspaceEpoch ||
      sourceVersion !== this.host.summary?.snapshotVersion ||
      sourceVersion !== this.host.budgetOverview?.snapshotVersion ||
      snapshot.asOfDate !== this.host.budgetAsOfDate ||
      snapshot.asOfDate !== this.host.budgetOverview.asOfDate
    );
  }

  conflictMessage() {
    return t('The budget changed. Reopen this dialog to review the latest values.');
  }

  private checkedSourceVersion(source: BudgetSource) {
    if (this.sourceChanged(source) || this.budgetSnapshotStale)
      throw Error('STALE_SNAPSHOT ' + this.conflictMessage());
    return source.sourceVersion;
  }

  private readonly dialogOpen;

  get budgetModalOpen() {
    return this.dialogOpen();
  }

  private budgetGen = 0;
  private budgetLoadedVersion = 0;

  private budgetLoadedAsOf: IsoDate | null = null;

  get budgetSnapshotStale() {
    if (this.host.budgetError) return true;
    if (this.host.budgetOverview === null) return false;
    if (this.host.budgetOverview.asOfDate !== this.host.budgetAsOfDate) return true;
    const expectedVersion = this.host.workspace.snapshotVersion;
    if (expectedVersion > 0 && this.host.budgetOverview.snapshotVersion < expectedVersion) {
      return true;
    }
    return this.host.budgetStale;
  }

  // ---- Zero-Based Multi-Currency Budgets & Project Lifecycle ----

  private detailRequest = 0;
  private previewRequest = 0;

  async budgetPayments(filter: ResolutionFilter) {
    const request = ++this.detailRequest;
    const page = await this.host.api.getBudgetResolutionItems(filter);
    if (
      request !== this.detailRequest ||
      page.snapshotVersion !== this.host.budgetOverview?.snapshotVersion ||
      page.asOfDate !== this.host.budgetAsOfDate
    )
      throw Error(t('STALE_SNAPSHOT Refresh payments'));
    return page;
  }

  async previewSettlement(input: ResolutionRequest) {
    const request = ++this.previewRequest;
    const result = await this.host.api.previewBudgetResolution(input);
    if (
      request !== this.previewRequest ||
      result.snapshotVersion !== this.host.budgetOverview?.snapshotVersion ||
      input.asOfDate !== this.host.budgetAsOfDate
    )
      throw Error(t('STALE_SNAPSHOT Refresh payments'));
    return result;
  }

  cancelSettlement() {
    this.previewRequest++;
    this.detailRequest++;
  }

  async applySettlement(input: ResolutionRequest, source: BudgetSource) {
    if (
      this.host.busy ||
      this.budgetSnapshotStale ||
      this.host.workspace.isMutationsLocked ||
      this.sourceChanged(source) ||
      source.snapshot.asOfDate !== input.asOfDate ||
      source.sourceVersion !== input.expectedVersion
    )
      return false;
    return this.host.editor.runMutation(
      () => this.host.api.applyBudgetResolution(input),
      'success',
      () => t('Budget payments updated'),
      t('Payment saved, refresh failed'),
    );
  }

  async openBudgetTransaction(id: number) {
    await this.host.navigation.drillToTransactions({
      ...EMPTY_REGISTER_FILTER,
      txIds: [id],
      dateTo: this.host.budgetAsOfDate,
    });
  }

  markBudgetStale(): void {
    this.cancelSettlement();
    this.budgetGen++;
    this.budgetPending = null;
    this.host.budgetLoading = false;
    this.host.budgetStale = true;
  }

  private budgetPending: { date: IsoDate; version: number; promise: Promise<void> } | null = null;

  ensureBudgetOverview(): Promise<void> {
    const pending = this.budgetPending;
    if (
      pending?.date === this.host.budgetAsOfDate &&
      pending.version === this.host.workspace.snapshotVersion
    )
      return pending.promise;
    if (
      this.host.budgetOverview &&
      !this.budgetSnapshotStale &&
      this.budgetLoadedAsOf === this.host.budgetAsOfDate
    )
      return Promise.resolve();
    return this.refreshBudgetOverview();
  }

  refreshBudgetOverview(): Promise<void> {
    const date = this.host.budgetAsOfDate;
    const gen = ++this.budgetGen;
    const promise = this.loadBudgetOverview(date, gen).finally(() => {
      if (gen === this.budgetGen) this.budgetPending = null;
    });
    this.budgetPending = { date, version: this.host.workspace.snapshotVersion, promise };
    return promise;
  }

  private async loadBudgetOverview(targetAsOf: IsoDate, gen: number): Promise<void> {
    const cancelLoading = this.loadingFrame.schedule(() => {
      if (gen === this.budgetGen) this.host.budgetLoading = true;
    });

    try {
      const res = await this.host.api.getBudgetOverview({ asOfDate: targetAsOf });
      if (gen !== this.budgetGen) return;
      batch(() => {
        this.host.budgetLoading = false;
        this.host.budgetError = null;
        const expectedVersion = this.host.workspace.snapshotVersion;
        const minVersion = Math.max(
          this.budgetLoadedVersion,
          this.host.budgetOverview?.snapshotVersion ?? 0,
        );
        if (
          res.asOfDate !== targetAsOf ||
          (expectedVersion > 0 && res.snapshotVersion !== expectedVersion)
        )
          throw Error('STALE_SNAPSHOT Refresh budget');
        if (res.snapshotVersion < minVersion) {
          this.host.budgetStale = true;
          return;
        }
        this.host.budgetOverview = res;
        this.budgetLoadedVersion = res.snapshotVersion;
        this.budgetLoadedAsOf = res.asOfDate;
        this.host.budgetStale = false;

        if (
          this.host.selectedBudgetProject !== null &&
          !res.projects.some((p) => p.name === this.host.selectedBudgetProject)
        ) {
          this.host.selectedBudgetProject = null;
        }
        if (
          this.host.selectedBudgetCurrency !== null &&
          res.pools.length > 0 &&
          !res.pools.some((p) => p.currency === this.host.selectedBudgetCurrency)
        ) {
          this.host.selectedBudgetCurrency = null;
        }
      });
    } catch (err) {
      if (gen === this.budgetGen)
        batch(() => {
          this.host.budgetError = this.host.notifications.errMsg(err);
          this.host.budgetLoading = false;
        });
    } finally {
      cancelLoading();
    }
  }

  async setBudgetAsOfDate(date: IsoDate): Promise<void> {
    const trimmed = date.trim();
    if (!isValidPersistedIsoDate(trimmed)) return;
    if (
      this.host.budgetOverview !== null &&
      this.host.budgetOverview.asOfDate === trimmed &&
      this.host.budgetOverview.snapshotVersion >= this.host.workspace.snapshotVersion
    ) {
      this.budgetGen++;
      this.budgetPending = null;
      this.host.budgetAsOfDate = trimmed;
      this.budgetLoadedAsOf = trimmed;
      this.host.budgetError = null;
      this.host.budgetLoading = false;
      this.host.budgetStale = false;
      return;
    }
    this.markBudgetStale();
    this.host.budgetAsOfDate = trimmed;
    if (this.host.activePage === 'budgets') {
      await this.refreshBudgetOverview();
    }
  }

  async openNewProjectInBudgets(): Promise<void> {
    const workspace = this.host.workspace.workspaceEpoch;
    await this.host.navigation.navigate('budgets');
    if (
      this.host.workspace.workspaceEpoch === workspace &&
      this.host.activePage === 'budgets' &&
      this.host.budgetOverview
    )
      this.openDialog({ kind: 'project' });
  }

  async reviewBudgetEnvelope(env: BudgetEnvelopeEvaluationDto, date: IsoDate) {
    await this.setBudgetAsOfDate(date);
    this.host.selectedBudgetProject = env.project;
    this.host.selectedBudgetCurrency = env.currency;
    this.host.openBudgetEnvelope = env.id;
    await this.host.navigation.navigate('budgets');
  }

  getBudgetAllocations(filter?: BudgetAllocationFilterDto | null): Promise<BudgetAllocationDto[]> {
    return this.host.api.getBudgetAllocations(filter);
  }

  upsertProject(input: RawProjectDto, successMessage?: string): Promise<boolean> {
    const cleanInput: RawProjectDto = {
      name: input.name.trim(),
      status: input.status,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
      description: input.description ?? null,
    };
    const existed = this.host.catalog.projects.some((p) => p.name === cleanInput.name);
    return this.host.editor.runMutation(
      () => this.host.api.upsertProject(cleanInput, this.host.editor.checkedVersion()),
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
    const cleanName = input.project.name.trim();
    const cleanInput: UpsertProjectWithCapsInputDto = {
      project: {
        name: cleanName,
        status: input.project.status,
        startDate: input.project.startDate ?? null,
        endDate: input.project.endDate ?? null,
        description: input.project.description ?? null,
      },
      caps: input.caps.map((c) => ({
        project: c.project.trim(),
        currency: c.currency.trim().toUpperCase(),
        target: c.target,
      })),
    };
    const existed = this.host.catalog.projects.some((p) => p.name === cleanName);
    return this.host.editor.runMutation(
      () =>
        this.host.api.upsertProjectWithCaps(
          cleanInput,
          this.host.editor.checkedVersion(sourceVersion),
        ),
      'success',
      () =>
        successMessage ??
        (existed ? t('Updated project {0}', cleanName) : t('Created project {0}', cleanName)),
      t('Project was saved, but view refresh failed'),
    );
  }

  async previewCloseProject(input: PreviewCloseProjectInputDto, version: number) {
    const res = await this.host.api.readPreviewCloseProject?.(input);
    if (res) {
      if (res.snapshotVersion !== version)
        throw Error(t('Refresh the budget to see the latest projections.'));
      return res;
    }
    // Compatibility for injected clients without the atomic preview. Bracket
    // the read so a concurrent change cannot relabel the preview.
    const current = async () =>
      this.host.api.getWorkspaceSnapshotVersion?.() ??
      (await this.host.api.getWorkspaceSummary()).snapshotVersion;
    this.host.editor.checkedVersion(version);
    if ((await current()) !== version)
      throw Error(t('Refresh the budget to see the latest projections.'));
    const data = await this.host.api.previewCloseProject(input);
    const snapshotVersion = await current();
    if (snapshotVersion !== version)
      throw Error(t('Refresh the budget to see the latest projections.'));
    return { data, snapshotVersion };
  }

  closeProject(input: CloseProjectInputDto, previewVersion: number): Promise<boolean> {
    const cleanInput: CloseProjectInputDto = {
      name: input.name.trim(),
      status: input.status,
      endDate: input.endDate ?? null,
      closeDate: input.closeDate,
      sweepRemainingBalances: Boolean(input.sweepRemainingBalances),
    };
    return this.host.editor.runMutation(
      () => this.host.api.closeProject(cleanInput, this.host.editor.checkedVersion(previewVersion)),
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

  setAccountsOnBudget(
    updates: AccountOnBudgetUpdateDto[],
    source: BudgetSource,
    budgetStartDate?: IsoDate | null,
  ): Promise<boolean> {
    return this.host.editor.runMutation(
      async () => {
        if (this.host.summary?.hasBudgetResolutions)
          await this.host.editor.reviewBudgetChange(
            'accounts',
            { updates, startDate: budgetStartDate },
            this.checkedSourceVersion(source),
          );
        return this.host.api.setAccountsOnBudget(
          updates,
          budgetStartDate,
          this.checkedSourceVersion(source),
        );
      },
      'success',
      () =>
        updates.length === 1
          ? t('Updated on-budget status for {0}', updates[0]!.name)
          : t('Updated {0} on-budget accounts', updates.length),
      t('On-budget accounts saved, but view refresh failed'),
    );
  }

  setBudgetStartDate(startDate: IsoDate | null, source: BudgetSource): Promise<boolean> {
    const norm = startDate?.trim() || null;
    return this.host.editor.runMutation(
      async () => {
        if (this.host.summary?.hasBudgetResolutions)
          await this.host.editor.reviewBudgetChange(
            'startDate',
            { startDate: norm },
            this.checkedSourceVersion(source),
          );
        return this.host.api.setBudgetStartDate(norm, this.checkedSourceVersion(source));
      },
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
    source: BudgetSource,
    successMessage?: string,
  ): Promise<boolean> {
    const isUpdate = Boolean(input.id && input.id > 0);
    const archived = Boolean(input.archived);
    const archivedAt = archived ? (input.archivedAt ?? source.snapshot.asOfDate) : null;
    const cleanInput: UpsertBudgetEnvelopeInput = {
      id: isUpdate ? input.id! : null,
      name: input.name.trim(),
      project: input.project ?? null,
      currency: input.currency.trim().toUpperCase(),
      categories: [...input.categories],
      matchAllOutflows: Boolean(input.matchAllOutflows),
      cadence:
        input.cadence.kind === 'total'
          ? {
              kind: 'total',
              start: input.cadence.start ?? null,
              end: input.cadence.end ?? null,
            }
          : {
              kind: input.cadence.kind,
              count: input.cadence.count,
              anchor: input.cadence.anchor,
            },
      target: input.target,
      ...(input.autoAllocateRules?.length
        ? {
            autoAllocateRules: input.autoAllocateRules.map(({ from, target }) => ({
              from,
              target,
            })),
          }
        : {}),
      archived,
      ...(archivedAt !== null ? { archivedAt } : {}),
    };
    return this.host.editor.runMutation(
      async () => {
        if (this.host.summary?.hasBudgetResolutions)
          await this.host.editor.reviewBudgetChange(
            'envelope',
            { envelope: cleanInput },
            this.checkedSourceVersion(source),
          );
        return this.host.api.upsertBudgetEnvelope(cleanInput, this.checkedSourceVersion(source));
      },
      'success',
      () =>
        successMessage ??
        (isUpdate
          ? t('Updated envelope {0}', cleanInput.name)
          : t('Created envelope {0}', cleanInput.name)),
      t('Budget envelope saved, but view refresh failed'),
    );
  }

  deleteBudgetEnvelope(id: EntityId, source: BudgetSource, name?: string): Promise<boolean> {
    return this.host.editor.runMutation(
      () => this.host.api.deleteBudgetEnvelope(id, this.checkedSourceVersion(source)),
      'info',
      () => (name ? t('Deleted envelope {0}', name) : t('Deleted budget envelope')),
      t('Budget envelope deleted, but view refresh failed'),
    );
  }

  archiveBudgetEnvelope(
    env: Pick<
      BudgetEnvelopeEvaluationDto,
      | 'id'
      | 'name'
      | 'project'
      | 'currency'
      | 'categories'
      | 'matchAllOutflows'
      | 'cadence'
      | 'autoAllocateRules'
      | 'target'
      | 'archivedAt'
    >,
    source: BudgetSource,
    archived = true,
  ): Promise<boolean> {
    const defaultArchiveDate = source.snapshot.asOfDate;
    return this.upsertBudgetEnvelope(
      {
        id: env.id,
        name: env.name,
        project: env.project,
        currency: env.currency,
        categories: [...env.categories],
        matchAllOutflows: env.matchAllOutflows,
        cadence: env.cadence,
        target: env.target,
        autoAllocateRules: env.autoAllocateRules,
        archived,
        archivedAt: archived ? (env.archivedAt ?? defaultArchiveDate) : null,
      },
      source,
      archived ? t('Archived envelope {0}', env.name) : t('Unarchived envelope {0}', env.name),
    );
  }

  upsertProjectBudgetCap(input: ProjectBudgetCapDto): Promise<boolean> {
    const cleanInput: ProjectBudgetCapDto = {
      project: input.project.trim(),
      currency: input.currency.trim().toUpperCase(),
      target: input.target,
    };
    return this.host.editor.runMutation(
      () => this.host.api.upsertProjectBudgetCap(cleanInput, this.host.editor.checkedVersion()),
      'success',
      () => t('Saved {0} cap for {1}', cleanInput.currency, cleanInput.project),
      t('Project budget cap saved, but view refresh failed'),
    );
  }

  deleteProjectBudgetCap(project: string, currency: string): Promise<boolean> {
    return this.host.editor.runMutation(
      () =>
        this.host.api.deleteProjectBudgetCap(project, currency, this.host.editor.checkedVersion()),
      'info',
      () => t('Removed {0} cap for {1}', currency, project),
      t('Project budget cap removed, but view refresh failed'),
    );
  }

  upsertBudgetAllocation(
    input: UpsertBudgetAllocationInput,
    source: BudgetSource,
    successMessage?: string,
  ): Promise<boolean> {
    const isUpdate = Boolean(input.id && input.id > 0);
    const cleanInput: UpsertBudgetAllocationInput = {
      id: isUpdate ? input.id! : null,
      date: input.date,
      currency: input.currency.trim().toUpperCase(),
      fromEnvelope: input.fromEnvelope ?? null,
      toEnvelope: input.toEnvelope ?? null,
      amount: input.amount,
      memo: input.memo ?? null,
    };
    return this.host.editor.runMutation(
      () => this.host.api.upsertBudgetAllocation(cleanInput, this.checkedSourceVersion(source)),
      'success',
      () =>
        successMessage ??
        (isUpdate ? t('Budget allocation updated') : t('Budget allocation recorded')),
      t('Budget allocation saved, but view refresh failed'),
    );
  }

  deleteBudgetAllocation(id: EntityId, source: BudgetSource): Promise<boolean> {
    return this.host.editor.runMutation(
      () => this.host.api.deleteBudgetAllocation(id, this.checkedSourceVersion(source)),
      'info',
      () => t('Budget allocation deleted'),
      t('Budget allocation deleted, but view refresh failed'),
    );
  }

  createBudgetAllocationsBatch(
    allocations: UpsertBudgetAllocationInput[],
    source: BudgetSource,
    description?: string | null,
  ): Promise<boolean> {
    const cleanAllocations: UpsertBudgetAllocationInput[] = allocations.map((a) => ({
      id: null,
      date: a.date,
      currency: a.currency.trim().toUpperCase(),
      fromEnvelope: a.fromEnvelope ?? null,
      toEnvelope: a.toEnvelope ?? null,
      amount: a.amount,
      memo: a.memo ?? null,
    }));
    return this.host.editor.runMutation(
      () =>
        this.host.api.createBudgetAllocationsBatch(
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
    const loadedAsOf = this.host.budgetOverview?.asOfDate ?? this.host.budgetAsOfDate;
    const effectiveTo = env.periodEnd && env.periodEnd < loadedAsOf ? env.periodEnd : loadedAsOf;
    const accountPrefix =
      !env.matchAllOutflows && env.categories.length === 1 ? env.categories[0]! : null;
    await this.host.navigation.drillToTransactions(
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
    await this.host.navigation.drillToTransactions(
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

  dispose() {
    this.loadingFrame.cancel();
    this.markBudgetStale();
    this.budgetDialog.set(null);
    this.budgetLoadedVersion = 0;
    this.budgetLoadedAsOf = null;
  }
}
