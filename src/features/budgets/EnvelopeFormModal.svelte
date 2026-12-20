<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onMount, untrack } from 'svelte';
  import type {
    AutocompleteAccountItem,
    BudgetCadence,
    BudgetEnvelopeEvaluationDto,
    IsoDate,
    ProjectBudgetSummaryDto,
  } from '../../api/types';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import {
    formatExactDecimal,
    isNegativeExact,
    isValidCurrencyCode,
    parseExactDecimalResult,
  } from '../../lib/decimal';
  import {
    isValidPersistedIsoDate,
    MAX_CADENCE_COUNTS,
    periodicIndexAndBounds,
    resolveTotalCadenceBounds,
  } from '../../lib/ledger/budget';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  type EnvelopeMode = 'categories' | 'catch-all' | 'savings';
  type CadenceKind = BudgetCadence['kind'];

  let {
    initial = null,
    defaultProject = null,
    defaultCurrency = 'CNY',
    preset = null,
    projects,
    accounts,
    currencies,
    asOfDate,
    budgetStartDate = null,
    onClose,
  }: {
    initial?: BudgetEnvelopeEvaluationDto | null;
    defaultProject?: string | null;
    defaultCurrency?: string;
    preset?: {
      name?: string;
      currency?: string;
      matchAllOutflows?: boolean;
      categories?: string[];
    } | null;
    projects: readonly ProjectBudgetSummaryDto[];
    accounts: readonly AutocompleteAccountItem[];
    currencies: readonly string[];
    asOfDate: IsoDate;
    budgetStartDate?: IsoDate | null;
    onClose: () => void;
  } = $props();

  const mod = modKeyLabel();
  const isEdit = untrack(() => initial !== null);

  let name = $state(untrack(() => initial?.name ?? preset?.name ?? ''));
  let projectValue = $state<string>(
    untrack(() => (initial ? (initial.project ?? '') : (defaultProject ?? ''))),
  );
  let currency = $state(untrack(() => initial?.currency ?? preset?.currency ?? defaultCurrency));
  let mode = $state<EnvelopeMode>(
    untrack(() => {
      if (initial) {
        if (initial.matchAllOutflows) return 'catch-all';
        if (initial.categories.length === 0) return 'savings';
        return 'categories';
      }
      if (preset?.matchAllOutflows) return 'catch-all';
      return 'categories';
    }),
  );
  let selectedCategories = $state<string[]>(
    untrack(() => (initial ? [...initial.categories] : [...(preset?.categories ?? [])])),
  );
  let categoryDraft = $state('');

  let cadenceKind = $state<CadenceKind>(
    untrack(() => initial?.cadence.kind ?? (defaultProject ? 'total' : 'months')),
  );
  let cadenceCount = $state<string>(
    untrack(() =>
      initial && initial.cadence.kind !== 'total' ? String(initial.cadence.count) : '1',
    ),
  );
  let cadenceAnchor = $state<string>(
    untrack(() =>
      initial && initial.cadence.kind !== 'total'
        ? initial.cadence.anchor
        : `${asOfDate.slice(0, 7)}-01`,
    ),
  );
  let totalStart = $state<string>(
    untrack(() => (initial?.cadence.kind === 'total' ? (initial.cadence.start ?? '') : '')),
  );
  let totalEnd = $state<string>(
    untrack(() => (initial?.cadence.kind === 'total' ? (initial.cadence.end ?? '') : '')),
  );
  let target = $state<string>(untrack(() => initial?.target ?? '0.00'));
  let archived = $state<boolean>(untrack(() => initial?.archived ?? false));
  const rules = $derived(initial?.autoAllocateRules ?? []);
  const autoFrom = $derived.by(() => {
    if (cadenceKind === 'total') return null;
    const count = Number(cadenceCount);
    const anchor = cadenceAnchor.trim();
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_CADENCE_COUNTS[cadenceKind] ||
      !isValidPersistedIsoDate(anchor)
    )
      return null;
    const period = periodicIndexAndBounds({ kind: cadenceKind, count, anchor }, asOfDate);
    const projectStart = projects.find((p) => p.name === projectValue)?.startDate;
    return [period?.start ?? '', anchor, budgetStartDate ?? '', projectStart ?? ''].sort().at(-1)!;
  });
  const priorRule = $derived(rules.filter((rule) => autoFrom && rule.from <= autoFrom).at(-1));
  let autoChoice = $state<boolean | null>(null);
  const autoEnabled = $derived(autoChoice ?? priorRule?.target != null);

  let error = $state<string | null>(null);
  let saving = $state(false);
  let nameInputEl = $state<HTMLInputElement | null>(null);

  onMount(() => {
    nameInputEl?.focus();
  });

  const currencyItems = $derived<FuzzyItem[]>(currencies.map((c) => ({ value: c, label: c })));

  const onBudgetNameSet = $derived(new Set(accounts.filter((a) => a.onBudget).map((a) => a.name)));

  const eligiblePrefixItems = $derived.by<FuzzyItem[]>(() => {
    const prefixes = new Map<string, { sublabel: string; usageCount: number }>();
    for (const acc of accounts) {
      if (acc.onBudget || acc.rootType === 'income' || acc.rootType === 'equity') continue;
      if (acc.name.startsWith('Equity:Trading:')) continue;

      const sublabel =
        acc.rootType === 'expenses'
          ? t('Expense category')
          : acc.rootType === 'assets'
            ? t('Off-budget asset (savings / investment)')
            : t('Off-budget liability (debt payoff)');

      prefixes.set(acc.name, { sublabel, usageCount: acc.usageCount });

      const parts = acc.name.split(':');
      for (let len = 2; len < parts.length; len++) {
        const ancestor = parts.slice(0, len).join(':');
        if (!onBudgetNameSet.has(ancestor) && !prefixes.has(ancestor)) {
          prefixes.set(ancestor, {
            sublabel: t('{0} subtree', sublabel),
            usageCount: acc.usageCount,
          });
        }
      }
    }

    return [...prefixes.entries()]
      .filter(([p]) => !selectedCategories.includes(p))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([value, meta]) => ({
        value,
        label: value,
        sublabel: meta.sublabel,
        usageCount: meta.usageCount,
      }));
  });

  function addCategoryPrefix(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (!selectedCategories.includes(trimmed)) {
      selectedCategories = [...selectedCategories, trimmed];
    }
    categoryDraft = '';
  }

  function removeCategoryPrefix(prefix: string) {
    selectedCategories = selectedCategories.filter((c) => c !== prefix);
  }

  async function submit() {
    if (saving || ledger.isMutationsLocked) return;
    error = null;

    const trimmedName = name.trim();
    if (!trimmedName) {
      error = t('Envelope name is required.');
      return;
    }

    const normCcy = currency.trim().toUpperCase();
    if (!isValidCurrencyCode(normCcy)) {
      error = t('Currency must use uppercase ASCII letters (e.g. CNY, USD).');
      return;
    }

    const parsedTarget = parseExactDecimalResult(target.trim() || '0');
    if (!parsedTarget.ok || isNegativeExact(parsedTarget.value)) {
      error = t('Target must be a non-negative exact decimal.');
      return;
    }

    let finalCategories: string[] = [];
    let matchAllOutflows = false;
    if (mode === 'catch-all') {
      matchAllOutflows = true;
    } else if (mode === 'categories') {
      const pending = categoryDraft.trim();
      const merged =
        pending && !selectedCategories.includes(pending)
          ? [...selectedCategories, pending]
          : [...selectedCategories];
      if (merged.length === 0) {
        error = t(
          'Add at least one account/category prefix, or switch mode to Pure Savings or All Outflows.',
        );
        return;
      }
      for (const cat of merged) {
        if (onBudgetNameSet.has(cat)) {
          error = t(
            '"{0}" is an on-budget cash/card account and cannot be a budget category.',
            cat,
          );
          return;
        }
        if (!(
          cat === 'Expenses' ||
          cat.startsWith('Expenses:') ||
          cat === 'Assets' ||
          cat.startsWith('Assets:') ||
          cat === 'Liabilities' ||
          cat.startsWith('Liabilities:')
        )) {
          error = t('Category "{0}" must start with Expenses, Assets, or Liabilities.', cat);
          return;
        }
      }
      finalCategories = merged;
    }

    const resolvedProjectName = projectValue.trim() || null;
    const selectedProj =
      resolvedProjectName !== null
        ? (projects.find((p) => p.name === resolvedProjectName) ?? null)
        : null;

    let cadence: BudgetCadence;
    if (cadenceKind === 'total') {
      const s = totalStart.trim() || null;
      const e = totalEnd.trim() || null;
      if (s && !isValidPersistedIsoDate(s)) {
        error = t('Total start date must be a valid YYYY-MM-DD date.');
        return;
      }
      if (e && !isValidPersistedIsoDate(e)) {
        error = t('Total end date must be a valid YYYY-MM-DD date.');
        return;
      }
      const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(s, e, selectedProj);
      if (effStart && effEnd && effStart > effEnd) {
        error = t(
          'Effective Total window start ({0}) must not be after end ({1}).',
          effStart,
          effEnd,
        );
        return;
      }
      cadence = { kind: 'total', start: s, end: e };
    } else {
      const rawCount = String(cadenceCount ?? '').trim();
      const maxCount = MAX_CADENCE_COUNTS[cadenceKind];
      const countNum = /^\d+$/.test(rawCount) ? Number(rawCount) : Number.NaN;
      if (!Number.isInteger(countNum) || countNum < 1 || countNum > maxCount) {
        error = t(
          'Cadence interval count for {0} must be an integer between 1 and {1}.',
          t(cadenceKind),
          maxCount,
        );
        return;
      }
      const anc = cadenceAnchor.trim();
      if (!isValidPersistedIsoDate(anc)) {
        error = t('Cadence anchor date must be a valid YYYY-MM-DD date.');
        return;
      }
      cadence = { kind: cadenceKind, count: countNum, anchor: anc };
    }

    const normalizedTarget = formatExactDecimal(parsedTarget.value);
    // Preserve both past and scheduled versions on unrelated edits.
    let autoAllocateRules = cadence.kind === 'total' ? [] : rules;
    if (
      autoFrom &&
      (autoEnabled !== (priorRule?.target != null) ||
        (autoEnabled && normalizedTarget !== initial?.target))
    ) {
      autoAllocateRules = [
        ...rules.filter((rule) => rule.from !== autoFrom),
        { from: autoFrom, target: autoEnabled ? normalizedTarget : null },
      ].sort((a, b) => a.from.localeCompare(b.from));
    }
    saving = true;
    try {
      const ok = await ledger.upsertBudgetEnvelope({
        id: initial?.id ?? null,
        name: trimmedName,
        project: projectValue.trim() || null,
        currency: normCcy,
        categories: finalCategories,
        matchAllOutflows,
        cadence,
        target: normalizedTarget,
        autoAllocateRules,
        archived,
        archivedAt: archived ? (initial?.archivedAt ?? asOfDate) : null,
      });
      if (ok) {
        onClose();
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={isEdit ? t('Edit Envelope {0}', initial?.name) : t('New Budget Envelope')}
  testId="envelope-form-modal"
  maxWidthClass="max-w-[514px]"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-[17px] py-[10px]"
  >
    <h2 class="ink-display pt-[3px] text-[17px] leading-tight text-ink">
      {isEdit ? t('Edit envelope') : t('New envelope')}
    </h2>
    <button
      type="button"
      onclick={onClose}
      aria-label={t('Close envelope form')}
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
      <label class="text-[12px] font-bold text-ink-secondary" for="env-name-input"
        >{t('Name')}</label
      ><input
        id="env-name-input"
        bind:this={nameInputEl}
        type="text"
        bind:value={name}
        data-testid="envelope-name-input"
        placeholder={t('e.g. Groceries & Dining')}
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="env-project-select"
        >{t('Project')}</label
      ><select
        id="env-project-select"
        value={projectValue}
        onchange={(e) => (projectValue = e.currentTarget.value)}
        data-testid="envelope-project-select"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        <option value="">{t('General (Everyday)')}</option>
        {#each projects as proj (proj.name)}
          <option value={proj.name}>{proj.name}</option>
        {/each}
      </select>
    </div>
    <hr class="my-[3px] border-dashed border-border" />
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="env-target-input"
        >{t('Target')}</label
      >
      <div class="grid grid-cols-[minmax(0,1fr)_85px] items-center gap-[8px]">
        <input
          id="env-target-input"
          type="text"
          bind:value={target}
          data-testid="envelope-target-input"
          inputmode="decimal"
          placeholder="0.00"
          class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent text-right font-bold"
        />
        <div class="min-w-0">
          <FuzzyCombobox
            bind:value={currency}
            items={currencyItems}
            ariaLabel={t('Envelope currency')}
            placeholder={defaultCurrency}
            showAllOnOpen={true}
            limit={0}
            inputClass="num uppercase text-center h-[32px] text-[13px] border-border-strong"
          />
        </div>
      </div>
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="env-cadence-kind"
        >{t('Period')}</label
      ><select
        id="env-cadence-kind"
        value={cadenceKind}
        onchange={(e) => (cadenceKind = e.currentTarget.value as CadenceKind)}
        data-testid="envelope-cadence-select"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        <option value="months">{t('Months')}</option>
        <option value="weeks">{t('Weeks')}</option>
        <option value="days">{t('days')}</option>
        <option value="years">{t('Years')}</option>
        <option value="total">{t('Total')}</option>
      </select>
    </div>
    {#if cadenceKind !== 'total'}<div
        class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
      >
        <label class="text-[12px] font-bold text-ink-secondary" for="env-cadence-count"
          >{t('Every')}</label
        >
        <div class="flex items-center gap-[8px]">
          <input
            id="env-cadence-count"
            type="text"
            inputmode="numeric"
            data-testid="envelope-cadence-count-input"
            bind:value={cadenceCount}
            class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent max-w-[57px] text-center"
          /><span>{cadenceKind}</span>
        </div>
      </div>
      <div
        class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
      >
        <label class="text-[12px] font-bold text-ink-secondary" for="env-cadence-anchor"
          >{t('Starting')}</label
        ><input
          id="env-cadence-anchor"
          type="text"
          bind:value={cadenceAnchor}
          placeholder="YYYY-MM-DD"
          class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
        />
      </div>
      <p class="min-[431px]:ml-[94px] text-[12px] text-ink-muted">
        {t('Unused funds carry into Assigned. Unfunded spending carries into Spent.')}
      </p>
      <div class="min-[431px]:ml-[94px] border-t border-dashed border-border pt-2">
        <label class="flex cursor-pointer items-center gap-2 font-bold text-ink">
          <input
            type="checkbox"
            checked={autoEnabled}
            onchange={(e) => (autoChoice = e.currentTarget.checked)}
            data-testid="envelope-auto-allocate"
          />
          {t('Autoallocate')}
        </label>
        <p class="mt-1 text-[12px] text-ink-secondary">
          {t(
            'Fill to target once per period from available funds. Manual adjustments apply afterward.',
          )}
        </p>
        {#if autoFrom && (autoEnabled || priorRule?.target != null)}
          <p class="num mt-1 text-[12px] text-ink" data-testid="auto-allocate-effective">
            {t('{0} from {1}', autoEnabled ? t('Applies') : t('Stops'), autoFrom)}
            {#if autoEnabled && priorRule?.target != null && target === initial?.target && priorRule.target !== target}
              {t('· Saved rule {0} {1}', priorRule.target, currency)}
            {/if}
          </p>
        {/if}
      </div>
    {:else}
      {#if rules.length}
        <p class="text-warning min-[431px]:ml-[94px] text-[12px]" role="alert">
          {t('Switching to Total removes all Autoallocate rules and recalculates past funding.')}
        </p>
      {/if}
      <div
        class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
      >
        <label class="text-[12px] font-bold text-ink-secondary" for="env-total-start"
          >{t('Start')}</label
        ><input
          id="env-total-start"
          type="text"
          bind:value={totalStart}
          placeholder="YYYY-MM-DD"
          class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
        />
      </div>
      <div
        class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
      >
        <label class="text-[12px] font-bold text-ink-secondary" for="env-total-end">End</label
        ><input
          id="env-total-end"
          type="text"
          bind:value={totalEnd}
          placeholder="YYYY-MM-DD"
          class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
        />
      </div>
    {/if}
    <hr class="my-[3px] border-dashed border-border" />
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <strong class="text-[12px] font-bold text-ink-secondary">{t('Track')}</strong>
      <div
        class="flex flex-wrap items-center justify-between gap-x-[8px] gap-y-1 text-[12px]"
        role="radiogroup"
        aria-label={t('Envelope matching mode')}
      >
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'categories'}
          data-testid="envelope-mode-categories"
          onclick={() => (mode = 'categories')}
          class="inline-flex min-h-[25px] items-center gap-[6px]"
          ><span
            class="h-[13px] w-[13px] rounded-full border {mode === 'categories'
              ? 'border-[4px] border-accent'
              : 'border-border-strong'}"
          ></span>{t('Categories')}</button
        ><button
          type="button"
          role="radio"
          aria-checked={mode === 'catch-all'}
          data-testid="envelope-mode-catchall"
          onclick={() => (mode = 'catch-all')}
          class="inline-flex min-h-[25px] items-center gap-[6px]"
          ><span
            class="h-[13px] w-[13px] rounded-full border {mode === 'catch-all'
              ? 'border-[4px] border-accent'
              : 'border-border-strong'}"
          ></span>{t('Unmatched outflows')}</button
        ><button
          type="button"
          role="radio"
          aria-checked={mode === 'savings'}
          data-testid="envelope-mode-savings"
          onclick={() => (mode = 'savings')}
          class="inline-flex min-h-[25px] items-center gap-[6px]"
          ><span
            class="h-[13px] w-[13px] rounded-full border {mode === 'savings'
              ? 'border-[4px] border-accent'
              : 'border-border-strong'}"
          ></span>{t('Savings')}</button
        >
      </div>
    </div>
    {#if mode === 'categories'}<div class="min-[431px]:ml-[94px]">
        {#if selectedCategories.length > 0}
          <div class="mb-2 flex max-h-[112px] flex-wrap gap-1.5 overflow-auto">
            {#each selectedCategories as cat (cat)}
              <span
                class="num inline-flex max-w-full items-center wrap-anywhere gap-1 rounded-[1.5px] border border-border-strong bg-slip px-2 py-0.5 text-note text-ink"
              >
                <span>{cat}</span>
                <button
                  type="button"
                  onclick={() => removeCategoryPrefix(cat)}
                  aria-label={t('Remove {0}', cat)}
                  class="text-ink-muted hover:text-negative"
                >
                  <Icon name="x" size={11} />
                </button>
              </span>
            {/each}
          </div>
        {/if}

        <div class="flex items-center gap-1.5">
          <div class="min-w-0 flex-1">
            <FuzzyCombobox
              bind:value={categoryDraft}
              items={eligiblePrefixItems}
              ariaLabel={t('Add category prefix')}
              placeholder={t('Search accounts')}
              showAllOnOpen={true}
              limit={16}
              onSelect={(picked) => addCategoryPrefix(picked)}
            />
          </div>
          <button
            type="button"
            data-testid="add-category-prefix-btn"
            onclick={() => addCategoryPrefix(categoryDraft)}
            class="h-[29px] shrink-0 rounded-[1.5px] border border-border-strong bg-slip px-2.5 text-note font-bold text-ink hover:border-ink"
          >
            {t('Add')}
          </button>
        </div>
      </div>
    {/if}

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
      data-testid="save-envelope-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3.5 min-h-[30px] text-[12px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Saving…') : isEdit ? t('Save') : t('Create envelope')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[11px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
