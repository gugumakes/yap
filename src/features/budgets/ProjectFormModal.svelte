<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
      error = t('Project name is required.');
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
        error = t('A project named "{0}" already exists.', trimmedName);
        return;
      }
    }

    const normStart = startDate.trim() || null;
    const normEnd = endDate.trim() || null;
    if (normStart && !isValidPersistedIsoDate(normStart)) {
      error = t('Start date must be a valid YYYY-MM-DD date.');
      return;
    }
    if (normEnd && !isValidPersistedIsoDate(normEnd)) {
      error = t('End date must be a valid YYYY-MM-DD date.');
      return;
    }
    if (normStart && normEnd && normEnd < normStart) {
      error = t('End date cannot precede start date.');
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
          error = t(
            'Project dates conflict with envelope "{0}": effective Total window start ({1}) would be after end ({2}).',
            env.name,
            effStart,
            effEnd,
          );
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
        error = t(
          'Invalid cap currency "{0}". Use uppercase ASCII letters (e.g. CNY, USD).',
          row.currency,
        );
        return;
      }
      if (seenCapCurrencies.has(ccy)) {
        error = t('Duplicate budget cap currency "{0}".', ccy);
        return;
      }
      seenCapCurrencies.add(ccy);
      const parsedTarget = parseExactDecimalResult(rawTarget);
      if (!parsedTarget.ok || isNegativeExact(parsedTarget.value)) {
        error = t('Budget cap target for {0} must be a non-negative exact decimal.', ccy);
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
  ariaLabel={isEdit ? t('Edit Project {0}', initial?.name) : t('New Project')}
  testId="project-form-modal"
  maxWidthClass="max-w-[514px]"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-[17px] py-[10px]"
  >
    <h2 class="ink-display pt-[3px] text-[17px] leading-tight text-ink">
      {isEdit ? t('Edit project') : t('New project')}
    </h2>
    <button
      type="button"
      onclick={onClose}
      aria-label={t('Close project form')}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={16} />
    </button>
  </div>

  <div
    class="grid min-h-0 grid-cols-[minmax(0,1fr)] gap-[12px] overflow-y-auto bg-slip px-[20px] pt-[17px] pb-[19px] text-[13px] max-[430px]:px-[14px]"
  >
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="proj-name-input"
        >{t('Name')}</label
      ><input
        id="proj-name-input"
        bind:this={nameInputEl}
        type="text"
        bind:value={name}
        disabled={isEdit}
        data-testid="project-name-input"
        placeholder={t('e.g. Kyoto Autumn 2027')}
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent disabled:bg-surface-subtle disabled:text-ink-secondary"
      />
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="proj-status-select"
        >{t('Status')}</label
      ><select
        id="proj-status-select"
        bind:value={status}
        data-testid="project-status-select"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        <option value="active">{t('Active')}</option>
        <option value="completed">{t('Completed')}</option>
        <option value="archived">{t('Archived')}</option>
      </select>
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="proj-start-input"
        >{t('Start')}</label
      ><input
        id="proj-start-input"
        type="text"
        bind:value={startDate}
        placeholder="YYYY-MM-DD"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="proj-end-input">End</label><input
        id="proj-end-input"
        type="text"
        bind:value={endDate}
        placeholder="YYYY-MM-DD"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="proj-desc-input"
        >{t('Description')}</label
      ><input
        id="proj-desc-input"
        type="text"
        bind:value={description}
        data-testid="project-description-input"
        placeholder={t('Optional notes')}
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    <hr class="my-[3px] border-dashed border-border" />
    <!-- Optional Per-Currency Project Budget Caps -->
    <div class="min-w-0">
      <div class="flex items-center justify-between gap-2">
        <div>
          <div class="text-[12px] font-bold text-ink-secondary">{t('Budget caps')}</div>
          <p class="text-[12px] text-ink-muted">
            {t('Optional limit on total assignments per currency.')}
          </p>
        </div>
        <button
          type="button"
          data-testid="add-project-cap-btn"
          onclick={addCapRow}
          class="inline-flex shrink-0 items-center gap-1 rounded-[1.5px] border border-border-strong bg-slip px-2 py-1 text-note font-bold text-ink hover:border-ink"
        >
          <Icon name="plus" size={11} />
          <span>{t('Add cap')}</span>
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
                aria-label={t('Cap currency {0}', idx + 1)}
                data-testid={`project-cap-currency-${idx}`}
                class="num h-[32px] min-w-0 w-[86px] rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent text-center uppercase"
              />
              <input
                type="text"
                bind:value={row.target}
                placeholder="25000.00"
                inputmode="decimal"
                aria-label={t('Cap target amount {0}', idx + 1)}
                data-testid={`project-cap-target-${idx}`}
                class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent flex-1 text-right font-bold"
              />
              <button
                type="button"
                onclick={() => removeCapRow(idx)}
                aria-label={t('Remove cap {0}', idx + 1)}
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
        class="flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-3 py-2 text-compact text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={14} />
        <span>{error}</span>
      </div>
    {/if}
  </div>

  <div
    class="accounting-double-rule-top flex items-center justify-end gap-[8px] bg-paper px-[18px] py-[11px]"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 min-h-[30px] text-[12px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      {t('Cancel')}
    </button>
    <button
      type="button"
      disabled={saving}
      data-testid="save-project-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3.5 min-h-[30px] text-[12px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Saving…') : isEdit ? t('Save') : t('Create project')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[11px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
