<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type {
    ProjectBudgetCapDto,
    ProjectBudgetSummaryDto,
    ProjectStatus,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import {
    formatExactDecimal,
    isNegativeExact,
    isValidCurrencyCode,
    parseExactDecimalResult,
  } from '../../lib/decimal';
  import { isValidPersistedIsoDate, resolveTotalCadenceBounds } from '../../lib/ledger/budget';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  let {
    initial = null,
    existingCaps,
    currencies,
    displayCurrency,
    onClose,
    onSaved,
  }: {
    initial?: ProjectBudgetSummaryDto | null;
    existingCaps: readonly ProjectBudgetCapDto[];
    currencies: readonly string[];
    displayCurrency: string;
    onClose: () => void;
    onSaved?: (projectName: string) => void;
  } = $props();

  const mod = modKeyLabel();
  const isEdit = untrack(() => initial !== null);

  let name = $state(untrack(() => initial?.name ?? ''));
  let status = $state<ProjectStatus>(untrack(() => initial?.status ?? 'active'));
  let startDate = $state(untrack(() => initial?.startDate ?? ''));
  let endDate = $state(untrack(() => initial?.endDate ?? ''));
  let description = $state(untrack(() => initial?.description ?? ''));
  const initialCaps = untrack(() =>
    initial
      ? existingCaps
          .filter((c) => c.project === initial.name)
          .map((c) => {
            const parsed = parseExactDecimalResult(c.target);
            return {
              currency: c.currency,
              target: parsed.ok ? formatExactDecimal(parsed.value) : c.target,
            };
          })
      : [],
  );
  const initialCapsByCurrency = new Map<string, string>(
    initialCaps.map((c) => [c.currency, c.target]),
  );
  let capDrafts = $state<{ currency: string; target: string }[]>(
    initialCaps.map((c) => ({ ...c })),
  );
  let error = $state<string | null>(null);
  let saving = $state(false);
  let nameInputEl = $state<HTMLInputElement | null>(null);

  onMount(() => {
    if (!isEdit) {
      nameInputEl?.focus();
    }
  });

  function addCapRow() {
    const used = new Set(capDrafts.map((c) => c.currency.trim().toUpperCase()));
    const nextCcy = [displayCurrency, ...currencies].find((c) => !used.has(c.toUpperCase())) ?? '';
    capDrafts = [...capDrafts, { currency: nextCcy, target: '' }];
  }

  function removeCapRow(index: number) {
    capDrafts = capDrafts.filter((_, idx) => idx !== index);
  }

  async function submit() {
    if (saving || ledger.isMutationsLocked) return;
    error = null;

    const trimmedName = name.trim();
    if (!trimmedName) {
      error = 'Project name is required.';
      return;
    }

    if (!isEdit) {
      const lower = trimmedName.toLowerCase();
      const dupInOverview =
        ledger.budgetOverview?.projects.some((p) => p.name.trim().toLowerCase() === lower) ?? false;
      const dupInCatalog = ledger.catalog.projects.some(
        (p) => p.name.trim().toLowerCase() === lower,
      );
      if (dupInOverview || dupInCatalog) {
        error = `A project named "${trimmedName}" already exists.`;
        return;
      }
    }

    const normStart = startDate.trim() || null;
    const normEnd = endDate.trim() || null;
    if (normStart && !isValidPersistedIsoDate(normStart)) {
      error = 'Start date must be a valid YYYY-MM-DD date.';
      return;
    }
    if (normEnd && !isValidPersistedIsoDate(normEnd)) {
      error = 'End date must be a valid YYYY-MM-DD date.';
      return;
    }
    if (normStart && normEnd && normEnd < normStart) {
      error = 'End date cannot precede start date.';
      return;
    }

    const candidateProjBounds = { startDate: normStart, endDate: normEnd };
    const attachedEnvelopes =
      ledger.budgetOverview?.envelopes.filter((env) => env.project === trimmedName) ?? [];
    for (const env of attachedEnvelopes) {
      if (env.cadence.kind === 'total') {
        const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(
          env.cadence.start,
          env.cadence.end,
          candidateProjBounds,
        );
        if (effStart && effEnd && effStart > effEnd) {
          error = `Project dates conflict with envelope "${env.name}": effective Total window start (${effStart}) would be after end (${effEnd}).`;
          return;
        }
      }
    }

    const validatedCaps: ProjectBudgetCapDto[] = [];
    const seenCapCurrencies = new Set<string>();
    for (const row of capDrafts) {
      const ccy = row.currency.trim().toUpperCase();
      const rawTarget = row.target.trim();
      if (!ccy && !rawTarget) continue;
      if (!isValidCurrencyCode(ccy)) {
        error = `Invalid cap currency "${row.currency}". Use uppercase ASCII letters (e.g. CNY, USD).`;
        return;
      }
      if (seenCapCurrencies.has(ccy)) {
        error = `Duplicate budget cap currency "${ccy}".`;
        return;
      }
      seenCapCurrencies.add(ccy);
      const parsedTarget = parseExactDecimalResult(rawTarget);
      if (!parsedTarget.ok || isNegativeExact(parsedTarget.value)) {
        error = `Budget cap target for ${ccy} must be a non-negative exact decimal.`;
        return;
      }
      validatedCaps.push({
        project: trimmedName,
        currency: ccy,
        target: formatExactDecimal(parsedTarget.value),
      });
    }

    // Merge only user-edited/added/removed caps onto the latest live project caps so any
    // concurrent external cap addition or update while the modal was open is preserved.
    let finalCaps: ProjectBudgetCapDto[];
    if (isEdit) {
      const liveCapsSource = ledger.budgetOverview?.projectCaps ?? existingCaps;
      const mergedCaps = new Map<string, string>();
      for (const c of liveCapsSource) {
        if (c.project === trimmedName) {
          mergedCaps.set(c.currency, c.target);
        }
      }
      for (const initCcy of initialCapsByCurrency.keys()) {
        if (!seenCapCurrencies.has(initCcy)) {
          mergedCaps.delete(initCcy);
        }
      }
      for (const cap of validatedCaps) {
        const initTarget = initialCapsByCurrency.get(cap.currency);
        if (initTarget === undefined || initTarget !== cap.target) {
          mergedCaps.set(cap.currency, cap.target);
        }
      }
      finalCaps = [...mergedCaps.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, target]) => ({
          project: trimmedName,
          currency,
          target,
        }));
    } else {
      finalCaps = validatedCaps;
    }

    saving = true;
    try {
      const ok = await ledger.upsertProjectWithCaps({
        project: {
          name: trimmedName,
          status,
          startDate: normStart,
          endDate: normEnd,
          description: description.trim() || null,
        },
        caps: finalCaps,
      });
      if (!ok) return;

      onSaved?.(trimmedName);
      onClose();
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={isEdit ? `Edit Project ${initial?.name}` : 'New Project'}
  testId="project-form-modal"
  maxWidthClass="max-w-lg"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="folder" size={14} class="text-ink-secondary" />
      <h2 class="ink-display text-[15px] text-ink">
        {isEdit ? 'Edit Project & Budget Caps' : 'New Project'}
      </h2>
    </div>
    <button
      type="button"
      onclick={onClose}
      aria-label="Close project form"
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 overflow-y-auto bg-slip px-4 py-3.5">
    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      <div class="sm:col-span-2">
        <label
          for="proj-name-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Project Name
        </label>
        <input
          id="proj-name-input"
          bind:this={nameInputEl}
          type="text"
          bind:value={name}
          disabled={isEdit}
          data-testid="project-name-input"
          placeholder="e.g. Kyoto Autumn 2027"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12.5px] text-ink focus:border-accent focus:outline-none disabled:bg-surface-subtle disabled:text-ink-secondary"
        />
      </div>

      <div>
        <label
          for="proj-status-select"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Status
        </label>
        <select
          id="proj-status-select"
          bind:value={status}
          data-testid="project-status-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        >
          <option value="active">Active</option>
          <option value="completed">Completed</option>
          <option value="archived">Archived</option>
        </select>
      </div>
    </div>

    <div class="grid grid-cols-2 gap-2.5">
      <div>
        <label
          for="proj-start-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Start Date (Optional)
        </label>
        <input
          id="proj-start-input"
          type="text"
          bind:value={startDate}
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        />
      </div>

      <div>
        <label
          for="proj-end-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          End Date (Optional)
        </label>
        <input
          id="proj-end-input"
          type="text"
          bind:value={endDate}
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        />
      </div>
    </div>

    <div>
      <label
        for="proj-desc-input"
        class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        Description (Optional)
      </label>
      <input
        id="proj-desc-input"
        type="text"
        bind:value={description}
        data-testid="project-description-input"
        placeholder="Scope notes or deliverable summary"
        class="w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
      />
    </div>

    <!-- Optional Per-Currency Project Budget Caps -->
    <div class="rounded-[2px] border border-dashed border-border-strong bg-paper p-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <div class="text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink">
            Overall Project Budget Caps (Optional)
          </div>
          <p class="text-[10.5px] text-ink-muted">
            Tracks aggregate envelope assignments against an overall ceiling without double-counting
            cash.
          </p>
        </div>
        <button
          type="button"
          data-testid="add-project-cap-btn"
          onclick={addCapRow}
          class="inline-flex shrink-0 items-center gap-1 rounded-[1.5px] border border-border-strong bg-slip px-2 py-1 text-[10.5px] font-bold text-ink hover:border-ink"
        >
          <Icon name="plus" size={11} />
          <span>Add Cap</span>
        </button>
      </div>

      {#if capDrafts.length > 0}
        <div class="mt-2.5 space-y-2">
          {#each capDrafts as row, idx (idx)}
            <div class="flex items-center gap-2">
              <input
                type="text"
                bind:value={row.currency}
                placeholder={displayCurrency}
                aria-label={`Cap currency ${idx + 1}`}
                data-testid={`project-cap-currency-${idx}`}
                class="num w-20 rounded-[1.5px] border border-border bg-slip px-2 py-1 text-center text-[12px] uppercase text-ink focus:border-accent focus:outline-none"
              />
              <input
                type="text"
                bind:value={row.target}
                placeholder="25000.00"
                inputmode="decimal"
                aria-label={`Cap target amount ${idx + 1}`}
                data-testid={`project-cap-target-${idx}`}
                class="ink-display-input num flex-1 rounded-[1.5px] border border-border bg-slip px-2.5 py-1 text-right text-[13px] text-ink focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                onclick={() => removeCapRow(idx)}
                aria-label={`Remove cap ${idx + 1}`}
                class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-negative"
              >
                <Icon name="trash" size={12.5} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    {#if error}
      <div
        class="flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-3 py-2 text-[11.5px] text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={14} />
        <span>{error}</span>
      </div>
    {/if}
  </div>

  <div
    class="accounting-double-rule-top flex items-center justify-end gap-1.5 bg-paper px-4 py-2.5"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 py-1.5 text-[11.5px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      Cancel
    </button>
    <button
      type="button"
      disabled={saving}
      data-testid="save-project-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? 'Saving...' : isEdit ? 'Save Project' : 'Create Project'}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[9.5px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
