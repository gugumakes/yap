import type * as api from './types';

// Both bridges accept display models at the call site. Copy only writable
// fields, keeping omitted properties distinct from explicit nulls on the wire.
export function project({
  name,
  status,
  startDate = null,
  endDate = null,
  description = null,
}: api.RawProjectDto) {
  return { name, status, startDate, endDate, description };
}

export function cap({ project, currency, target }: api.ProjectBudgetCapDto) {
  return { project, currency, target };
}

export function projectWithCaps(input: api.UpsertProjectWithCapsInputDto) {
  return { project: project(input.project), caps: input.caps.map(cap) };
}

export function closing({ name, closeDate, endDate = null }: api.PreviewCloseProjectInputDto) {
  return { name, closeDate, endDate };
}

export function closeProject(input: api.CloseProjectInputDto) {
  return {
    ...closing(input),
    status: input.status,
    sweepRemainingBalances: input.sweepRemainingBalances ?? false,
  };
}

export function account({ name, onBudget }: api.AccountOnBudgetUpdateDto) {
  return { name, onBudget };
}

export function allocation({
  id = null,
  date,
  currency,
  fromEnvelope = null,
  toEnvelope = null,
  amount,
  memo = null,
}: api.UpsertBudgetAllocationInput) {
  return { id, date, currency, fromEnvelope, toEnvelope, amount, memo };
}

export function envelope(input: api.UpsertBudgetEnvelopeInput): api.UpsertBudgetEnvelopeInput {
  const { cadence, autoAllocateRules, archivedAt } = input;
  return {
    id: input.id ?? null,
    name: input.name,
    project: input.project ?? null,
    currency: input.currency,
    categories: [...input.categories],
    matchAllOutflows: input.matchAllOutflows,
    cadence:
      cadence.kind === 'total'
        ? { kind: 'total', start: cadence.start ?? null, end: cadence.end ?? null }
        : { kind: cadence.kind, count: cadence.count, anchor: cadence.anchor },
    target: input.target,
    ...(autoAllocateRules && {
      autoAllocateRules: autoAllocateRules.map(({ from, target }) => ({ from, target })),
    }),
    archived: input.archived,
    ...(archivedAt != null && { archivedAt }),
  };
}
