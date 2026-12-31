import type { Accessor } from 'nsh';
import * as budgetInput from '../api/budgetInput';
import type { LedgerApi } from '../api/nativeClient';
import { EMPTY_REGISTER_FILTER } from '../api/types';
import type * as api from '../api/types';
import { t } from '../i18n';
import type { LedgerStore, ToastNotice } from '../ledgerStore';
import type { BudgetSource } from './types';

export type BudgetOperationsApi = Pick<
  LedgerApi,
  | 'getBudgetResolutionItems'
  | 'previewBudgetResolution'
  | 'applyBudgetResolution'
  | 'upsertProject'
  | 'upsertProjectWithCaps'
  | 'readPreviewCloseProject'
  | 'closeProject'
  | 'setAccountsOnBudget'
  | 'setBudgetStartDate'
  | 'upsertBudgetEnvelope'
  | 'deleteBudgetEnvelope'
  | 'upsertProjectBudgetCap'
  | 'deleteProjectBudgetCap'
  | 'upsertBudgetAllocation'
  | 'deleteBudgetAllocation'
  | 'createBudgetAllocationsBatch'
>;

export interface BudgetOperationsHost {
  readonly api: BudgetOperationsApi;
  readonly workspaceEpoch: number;
  readonly refreshSeq: number;
  readonly busy: boolean;
  readonly isMutationsLocked: boolean;
  readonly summary: Pick<api.WorkspaceSummaryDto, 'hasBudgetResolutions'> | null;
  readonly catalog: Pick<api.AutocompleteCatalogDto, 'projects'>;
  readonly runMutation: LedgerStore['runMutation'];
  readonly reviewBudgetChange: LedgerStore['reviewBudgetChange'];
  readonly drillToTransactions: LedgerStore['drillToTransactions'];
}

function cleanCap({ project, currency, target }: api.ProjectBudgetCapDto) {
  return { project: project.trim(), currency: currency.trim().toUpperCase(), target };
}

function cleanAllocation(input: api.UpsertBudgetAllocationInput, id: number | null) {
  return { ...budgetInput.allocation(input), id, currency: input.currency.trim().toUpperCase() };
}

interface BudgetOperationsContext {
  readonly host: BudgetOperationsHost;
  readonly workspaceEpoch: number;
  readonly isDisposed: () => boolean;
  readonly isActive: () => boolean;
  readonly overview: Accessor<api.BudgetOverviewDto | null>;
  readonly asOfDate: Accessor<string>;
  readonly isStale: Accessor<boolean>;
  readonly sourceChanged: (source: BudgetSource) => boolean;
  readonly conflictMessage: () => string;
}

export function createBudgetOperations(ctx: BudgetOperationsContext) {
  const { host, workspaceEpoch } = ctx;
  const { api: client } = host;
  let detailRequest = 0;
  let previewRequest = 0;

  function mutate<T extends { summary: api.WorkspaceSummaryDto; snapshotVersion: number }>(
    execute: () => Promise<T>,
    getToastMessage: (res: T) => string,
    refreshFailurePrefix: string,
    tone: ToastNotice['tone'] = 'success',
  ) {
    return host.runMutation(execute, tone, getToastMessage, refreshFailurePrefix, undefined, {
      refreshOnStale: ctx.isActive,
    });
  }

  // Always check the snapshot the dialog opened on, even after a refresh.
  function checkedSourceVersion(source: BudgetSource) {
    if (ctx.sourceChanged(source) || ctx.isStale())
      throw Error('STALE_SNAPSHOT ' + ctx.conflictMessage());
    return source.sourceVersion;
  }

  function checkedBudgetVersion(version?: number) {
    const snapshot = ctx.overview();
    if (!snapshot) throw Error('STALE_SNAPSHOT ' + ctx.conflictMessage());
    return checkedSourceVersion({
      snapshot,
      sourceVersion: version ?? snapshot.snapshotVersion,
      workspaceEpoch,
    });
  }

  function budgetWrite(
    source: BudgetSource,
    kind: 'accounts' | 'startDate' | 'envelope',
    payload: api.BudgetImpact['payload'],
    save: (version: number) => Promise<api.MutationResultDto>,
  ) {
    return async () => {
      const version = checkedSourceVersion(source);
      if (host.summary?.hasBudgetResolutions) {
        await host.reviewBudgetChange(kind, payload, version);
        // A dialog may outlive its workspace. Never rebase an approved preview.
        checkedSourceVersion(source);
      }
      return save(version);
    };
  }

  function checkSettlement(current: boolean, revision: number, version: number, date: string) {
    if (
      !current ||
      ctx.isDisposed() ||
      workspaceEpoch !== host.workspaceEpoch ||
      revision !== host.refreshSeq ||
      version !== ctx.overview()?.snapshotVersion ||
      date !== ctx.asOfDate()
    )
      throw Error(t('STALE_SNAPSHOT Refresh payments'));
  }

  function saveProject(
    input: api.RawProjectDto,
    caps?: api.ProjectBudgetCapDto[],
    message?: string,
    version?: number,
  ) {
    const project = { ...budgetInput.project(input), name: input.name.trim() };
    const existed = host.catalog.projects.some((p) => p.name === project.name);
    return mutate(
      () =>
        caps
          ? client.upsertProjectWithCaps(
              { project, caps: caps.map(cleanCap) },
              checkedBudgetVersion(version),
            )
          : client.upsertProject(project, checkedBudgetVersion(version)),
      () =>
        message ??
        (existed ? t('Updated project {0}', project.name) : t('Created project {0}', project.name)),
      t('Project was saved, but view refresh failed'),
    );
  }

  function upsertBudgetEnvelope(
    input: api.UpsertBudgetEnvelopeInput,
    source: BudgetSource,
    successMessage?: string,
  ) {
    const isUpdate = Boolean(input.id && input.id > 0);
    const archived = Boolean(input.archived);
    const archivedAt = archived ? (input.archivedAt ?? source.snapshot.asOfDate) : null;
    const cleanInput = budgetInput.envelope({
      ...input,
      id: isUpdate ? input.id! : null,
      name: input.name.trim(),
      currency: input.currency.trim().toUpperCase(),
      matchAllOutflows: Boolean(input.matchAllOutflows),
      autoAllocateRules: input.autoAllocateRules?.length ? input.autoAllocateRules : undefined,
      archived,
      archivedAt,
    });
    return mutate(
      budgetWrite(source, 'envelope', { envelope: cleanInput }, (version) =>
        client.upsertBudgetEnvelope(cleanInput, version),
      ),
      () =>
        successMessage ??
        (isUpdate
          ? t('Updated envelope {0}', cleanInput.name)
          : t('Created envelope {0}', cleanInput.name)),
      t('Budget envelope saved, but view refresh failed'),
    );
  }

  async function drill(txIds: number[], dateTo: string, filters: Partial<api.RegisterFilter>) {
    if (txIds.length)
      await host.drillToTransactions(
        { ...EMPTY_REGISTER_FILTER, ...filters, txIds, dateTo },
        dateTo,
      );
  }

  return {
    upsertBudgetEnvelope,
    upsertProject: (input: api.RawProjectDto, message?: string) =>
      saveProject(input, undefined, message),
    upsertProjectWithCaps: (
      { project, caps }: api.UpsertProjectWithCapsInputDto,
      message?: string,
      version?: number,
    ) => saveProject(project, caps, message, version),
    // Lists may load concurrently. Only the active payment and its preview
    // supersede earlier requests of the same kind.
    async paymentPage(
      snapshot: api.BudgetOverviewDto,
      filter: Omit<api.ResolutionFilter, 'asOfDate'>,
    ) {
      const page = await client.getBudgetResolutionItems({
        ...filter,
        asOfDate: snapshot.asOfDate,
      });
      if (page.snapshotVersion !== snapshot.snapshotVersion || page.asOfDate !== snapshot.asOfDate)
        throw Error(t('Refresh payments'));
      return page;
    },

    async budgetPayments(filter: api.ResolutionFilter) {
      const request = ++detailRequest;
      const revision = host.refreshSeq;
      const page = await client.getBudgetResolutionItems(filter);
      checkSettlement(request === detailRequest, revision, page.snapshotVersion, page.asOfDate);
      return page;
    },

    async previewSettlement(input: api.ResolutionRequest) {
      const request = ++previewRequest;
      const revision = host.refreshSeq;
      const result = await client.previewBudgetResolution(input);
      checkSettlement(request === previewRequest, revision, result.snapshotVersion, input.asOfDate);
      return result;
    },

    cancelSettlement() {
      previewRequest++;
      detailRequest++;
    },

    async applySettlement(input: api.ResolutionRequest, source: BudgetSource) {
      if (
        host.busy ||
        ctx.isStale() ||
        host.isMutationsLocked ||
        ctx.overview()?.snapshotVersion !== input.expectedVersion ||
        ctx.sourceChanged(source) ||
        source.snapshot.asOfDate !== input.asOfDate
      )
        return false;
      return mutate(
        () => client.applyBudgetResolution(input),
        () => t('Budget payments updated'),
        t('Payment saved, refresh failed'),
      );
    },

    async previewCloseProject(input: api.PreviewCloseProjectInputDto, version: number) {
      const res = await client.readPreviewCloseProject(input);
      if (res.snapshotVersion !== version)
        throw Error(t('Refresh the budget to see the latest projections.'));
      return res;
    },

    closeProject(input: api.CloseProjectInputDto, previewVersion?: number) {
      const cleanInput = {
        ...budgetInput.closeProject(input),
        name: input.name.trim(),
        sweepRemainingBalances: Boolean(input.sweepRemainingBalances),
      };
      return mutate(
        () => client.closeProject(cleanInput, checkedBudgetVersion(previewVersion)),
        () =>
          cleanInput.status === 'archived'
            ? t('Archived project {0}', cleanInput.name)
            : t('Completed project {0}', cleanInput.name),
        t('Project was closed, but view refresh failed'),
      );
    },

    reopenProject(
      project: Pick<api.ProjectBudgetSummaryDto, 'name' | 'startDate' | 'endDate' | 'description'>,
    ) {
      return saveProject(
        { ...project, status: 'active' },
        undefined,
        t('Reopened project {0}', project.name),
      );
    },

    setAccountsOnBudget(
      updates: api.AccountOnBudgetUpdateDto[],
      source: BudgetSource,
      budgetStartDate?: string | null,
    ) {
      return mutate(
        budgetWrite(source, 'accounts', { updates, startDate: budgetStartDate }, (version) =>
          client.setAccountsOnBudget(updates, budgetStartDate, version),
        ),
        () =>
          updates.length === 1
            ? t('Updated on-budget status for {0}', updates[0]!.name)
            : t('Updated {0} on-budget accounts', updates.length),
        t('On-budget accounts saved, but view refresh failed'),
      );
    },

    setBudgetStartDate(startDate: string | null, source: BudgetSource) {
      const norm = startDate?.trim() || null;
      return mutate(
        budgetWrite(source, 'startDate', { startDate: norm }, (version) =>
          client.setBudgetStartDate(norm, version),
        ),
        () =>
          norm
            ? t('Budget start date set to {0}', norm)
            : t('Cleared budget start date (all history)'),
        t('Budget start date saved, but view refresh failed'),
      );
    },

    deleteBudgetEnvelope(id: number, source: BudgetSource, name?: string) {
      return mutate(
        () => client.deleteBudgetEnvelope(id, checkedSourceVersion(source)),
        () => (name ? t('Deleted envelope {0}', name) : t('Deleted budget envelope')),
        t('Budget envelope deleted, but view refresh failed'),
        'info',
      );
    },

    archiveBudgetEnvelope(
      env: Omit<api.UpsertBudgetEnvelopeInput, 'archived'> & { id: number },
      source: BudgetSource,
      archived = true,
    ) {
      return upsertBudgetEnvelope(
        { ...env, archived },
        source,
        archived ? t('Archived envelope {0}', env.name) : t('Unarchived envelope {0}', env.name),
      );
    },

    upsertProjectBudgetCap(input: api.ProjectBudgetCapDto) {
      const cleanInput = cleanCap(input);
      return mutate(
        () => client.upsertProjectBudgetCap(cleanInput, checkedBudgetVersion()),
        () => t('Saved {0} cap for {1}', cleanInput.currency, cleanInput.project),
        t('Project budget cap saved, but view refresh failed'),
      );
    },

    deleteProjectBudgetCap(project: string, currency: string) {
      return mutate(
        () => client.deleteProjectBudgetCap(project, currency, checkedBudgetVersion()),
        () => t('Removed {0} cap for {1}', currency, project),
        t('Project budget cap removed, but view refresh failed'),
        'info',
      );
    },

    upsertBudgetAllocation(
      input: api.UpsertBudgetAllocationInput,
      source: BudgetSource,
      successMessage?: string,
    ) {
      const isUpdate = Boolean(input.id && input.id > 0);
      const cleanInput = cleanAllocation(input, isUpdate ? input.id! : null);
      return mutate(
        () => client.upsertBudgetAllocation(cleanInput, checkedSourceVersion(source)),
        () =>
          successMessage ??
          (isUpdate ? t('Budget allocation updated') : t('Budget allocation recorded')),
        t('Budget allocation saved, but view refresh failed'),
      );
    },

    deleteBudgetAllocation(id: number, source: BudgetSource) {
      return mutate(
        () => client.deleteBudgetAllocation(id, checkedSourceVersion(source)),
        () => t('Budget allocation deleted'),
        t('Budget allocation deleted, but view refresh failed'),
        'info',
      );
    },

    createBudgetAllocationsBatch(
      allocations: api.UpsertBudgetAllocationInput[],
      source: BudgetSource,
      description?: string | null,
    ) {
      const batch = {
        allocations: allocations.map((a) => cleanAllocation(a, null)),
        description: description ?? null,
      };
      return mutate(
        () => client.createBudgetAllocationsBatch(batch, checkedSourceVersion(source)),
        (res) =>
          description ??
          (res.entityIds.length === 1
            ? t('Budget allocation recorded')
            : t('{0} budget allocations recorded', res.entityIds.length)),
        t('Budget allocations saved, but view refresh failed'),
      );
    },

    drillEnvelopeToTransactions(env: api.BudgetEnvelopeEvaluationDto, detail: api.EnvelopeDetail) {
      const end = detail.current ? env.periodEnd : detail.to;
      const asOf = ctx.overview()?.asOfDate ?? ctx.asOfDate();
      return drill(detail.transactionIds, end && end < asOf ? end : asOf, {
        project: env.project ?? null,
        accountPrefix:
          !env.matchAllOutflows && env.categories.length === 1 ? env.categories[0]! : null,
        dateFrom: detail.current ? (env.periodStart ?? null) : detail.from,
      });
    },

    drillUnbudgetedToTransactions(item: api.UnbudgetedOutflowItemDto, date: string) {
      return drill([...item.txIds], date, {
        project: item.project ?? null,
        accountPrefix: item.account,
      });
    },

    openTransaction(id: number) {
      return host.drillToTransactions({
        ...EMPTY_REGISTER_FILTER,
        txIds: [id],
        dateTo: ctx.asOfDate(),
      });
    },
  };
}
