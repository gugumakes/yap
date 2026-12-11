<script lang="ts">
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
  let rollover = $state<boolean>(untrack(() => initial?.rollover ?? true));
  let archived = $state<boolean>(untrack(() => initial?.archived ?? false));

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
          ? 'Expense category'
          : acc.rootType === 'assets'
            ? 'Off-budget asset (savings / investment)'
            : 'Off-budget liability (debt payoff)';

      prefixes.set(acc.name, { sublabel, usageCount: acc.usageCount });

      const parts = acc.name.split(':');
      for (let len = 2; len < parts.length; len++) {
        const ancestor = parts.slice(0, len).join(':');
        if (!onBudgetNameSet.has(ancestor) && !prefixes.has(ancestor)) {
          prefixes.set(ancestor, {
            sublabel: `${sublabel} subtree`,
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
      error = 'Envelope name is required.';
      return;
    }

    const normCcy = currency.trim().toUpperCase();
    if (!isValidCurrencyCode(normCcy)) {
      error = 'Currency must use uppercase ASCII letters (e.g. CNY, USD).';
      return;
    }

    const parsedTarget = parseExactDecimalResult(target.trim() || '0');
    if (!parsedTarget.ok || isNegativeExact(parsedTarget.value)) {
      error = 'Target must be a non-negative exact decimal.';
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
        error =
          'Add at least one account/category prefix, or switch mode to Pure Savings or All Outflows.';
        return;
      }
      for (const cat of merged) {
        if (onBudgetNameSet.has(cat)) {
          error = `"${cat}" is an on-budget cash/card account and cannot be a budget category.`;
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
          error = `Category "${cat}" must start with Expenses, Assets, or Liabilities.`;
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
        error = 'Total start date must be a valid YYYY-MM-DD date.';
        return;
      }
      if (e && !isValidPersistedIsoDate(e)) {
        error = 'Total end date must be a valid YYYY-MM-DD date.';
        return;
      }
      const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(s, e, selectedProj);
      if (effStart && effEnd && effStart > effEnd) {
        error = `Effective Total window start (${effStart}) must not be after end (${effEnd}).`;
        return;
      }
      cadence = { kind: 'total', start: s, end: e };
    } else {
      const rawCount = String(cadenceCount ?? '').trim();
      const maxCount = MAX_CADENCE_COUNTS[cadenceKind];
      const countNum = /^\d+$/.test(rawCount) ? Number(rawCount) : Number.NaN;
      if (!Number.isInteger(countNum) || countNum < 1 || countNum > maxCount) {
        error = `Cadence interval count for ${cadenceKind} must be an integer between 1 and ${maxCount}.`;
        return;
      }
      const anc = cadenceAnchor.trim();
      if (!isValidPersistedIsoDate(anc)) {
        error = 'Cadence anchor date must be a valid YYYY-MM-DD date.';
        return;
      }
      cadence = { kind: cadenceKind, count: countNum, anchor: anc };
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
        target: formatExactDecimal(parsedTarget.value),
        rollover: cadenceKind === 'total' ? true : rollover,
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
  ariaLabel={isEdit ? `Edit Envelope ${initial?.name}` : 'New Budget Envelope'}
  testId="envelope-form-modal"
  maxWidthClass="max-w-xl"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="tag" size={14} class="text-ink-secondary" />
      <h2 class="ink-display text-[15px] text-ink">
        {isEdit ? `Edit Envelope: ${initial?.name}` : 'New Budget Envelope'}
      </h2>
    </div>
    <button
      type="button"
      onclick={onClose}
      aria-label="Close envelope form"
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 overflow-y-auto bg-slip px-4 py-3.5">
    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-6">
      <div class="sm:col-span-3">
        <label
          for="env-name-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Envelope Name
        </label>
        <input
          id="env-name-input"
          bind:this={nameInputEl}
          type="text"
          bind:value={name}
          data-testid="envelope-name-input"
          placeholder="e.g. Groceries & Dining"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12.5px] text-ink focus:border-accent focus:outline-none"
        />
      </div>

      <div class="sm:col-span-2">
        <label
          for="env-project-select"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Scope / Project
        </label>
        <select
          id="env-project-select"
          value={projectValue}
          onchange={(e) => (projectValue = e.currentTarget.value)}
          data-testid="envelope-project-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        >
          <option value="">General (Everyday)</option>
          {#each projects as proj (proj.name)}
            <option value={proj.name}>{proj.name}</option>
          {/each}
        </select>
      </div>

      <div class="sm:col-span-1">
        <div class="mb-1 text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted">
          Currency
        </div>
        <FuzzyCombobox
          bind:value={currency}
          items={currencyItems}
          ariaLabel="Envelope currency"
          placeholder={defaultCurrency}
          showAllOnOpen={true}
          limit={0}
          inputClass="num uppercase text-center py-1.5"
        />
      </div>
    </div>

    <!-- Envelope Tracking Mode -->
    <div>
      <div class="mb-1 text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted">
        Outflow Matching Mode
      </div>
      <div
        class="grid grid-cols-1 gap-1.5 sm:grid-cols-3"
        role="radiogroup"
        aria-label="Envelope matching mode"
      >
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'categories'}
          data-testid="envelope-mode-categories"
          onclick={() => (mode = 'categories')}
          class="rounded-[2px] border px-2.5 py-2 text-left {mode === 'categories'
            ? 'border-ink border-t-2 bg-paper'
            : 'border-border bg-slip hover:border-border-strong'}"
        >
          <div class="text-[11.5px] font-bold text-ink">Category Prefixes</div>
          <div class="text-[10px] text-ink-muted">
            Match specific expense or off-budget accounts
          </div>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={mode === 'catch-all'}
          data-testid="envelope-mode-catchall"
          onclick={() => (mode = 'catch-all')}
          class="rounded-[2px] border px-2.5 py-2 text-left {mode === 'catch-all'
            ? 'border-ink border-t-2 bg-paper'
            : 'border-border bg-slip hover:border-border-strong'}"
        >
          <div class="text-[11.5px] font-bold text-ink">All Outflows in Scope</div>
          <div class="text-[10px] text-ink-muted">
            Catch-all for unmatched outflows in this scope
          </div>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={mode === 'savings'}
          data-testid="envelope-mode-savings"
          onclick={() => (mode = 'savings')}
          class="rounded-[2px] border px-2.5 py-2 text-left {mode === 'savings'
            ? 'border-ink border-t-2 bg-paper'
            : 'border-border bg-slip hover:border-border-strong'}"
        >
          <div class="text-[11.5px] font-bold text-ink">Pure Savings</div>
          <div class="text-[10px] text-ink-muted">
            No account link; holds earmarked cash in pool
          </div>
        </button>
      </div>
    </div>

    {#if mode === 'categories'}
      <div class="rounded-[2px] border border-dashed border-border-strong bg-paper p-2.5">
        <div class="mb-1.5 text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted">
          Account / Category Prefixes (Longest Prefix Wins)
        </div>

        {#if selectedCategories.length > 0}
          <div class="mb-2 flex flex-wrap gap-1.5">
            {#each selectedCategories as cat (cat)}
              <span
                class="num inline-flex items-center gap-1 rounded-[1.5px] border border-border-strong bg-slip px-2 py-0.5 text-[11px] text-ink"
              >
                <span>{cat}</span>
                <button
                  type="button"
                  onclick={() => removeCategoryPrefix(cat)}
                  aria-label={`Remove ${cat}`}
                  class="text-ink-muted hover:text-negative"
                >
                  <Icon name="x" size={11} />
                </button>
              </span>
            {/each}
          </div>
        {/if}

        <div class="flex items-center gap-1.5">
          <div class="flex-1">
            <FuzzyCombobox
              bind:value={categoryDraft}
              items={eligiblePrefixItems}
              ariaLabel="Add category prefix"
              placeholder="e.g. Expenses:Food or Assets:Broker:IndexFund"
              showAllOnOpen={true}
              limit={16}
              onSelect={(picked) => addCategoryPrefix(picked)}
            />
          </div>
          <button
            type="button"
            data-testid="add-category-prefix-btn"
            onclick={() => addCategoryPrefix(categoryDraft)}
            class="h-[29px] shrink-0 rounded-[1.5px] border border-border-strong bg-slip px-2.5 text-[11px] font-bold text-ink hover:border-ink"
          >
            Add
          </button>
        </div>
      </div>
    {/if}

    <!-- Cadence & Target -->
    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      <div>
        <label
          for="env-cadence-kind"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Cadence
        </label>
        <select
          id="env-cadence-kind"
          value={cadenceKind}
          onchange={(e) => (cadenceKind = e.currentTarget.value as CadenceKind)}
          data-testid="envelope-cadence-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        >
          <option value="months">Months</option>
          <option value="weeks">Weeks</option>
          <option value="days">Days</option>
          <option value="years">Years</option>
          <option value="total">Total (Lifetime / Window)</option>
        </select>
      </div>

      {#if cadenceKind !== 'total'}
        <div>
          <label
            for="env-cadence-count"
            class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            Every N {cadenceKind}
          </label>
          <input
            id="env-cadence-count"
            type="text"
            inputmode="numeric"
            data-testid="envelope-cadence-count-input"
            bind:value={cadenceCount}
            class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
          />
        </div>

        <div>
          <label
            for="env-cadence-anchor"
            class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            Cycle Anchor Date
          </label>
          <input
            id="env-cadence-anchor"
            type="text"
            bind:value={cadenceAnchor}
            placeholder="YYYY-MM-DD"
            class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
          />
        </div>
      {:else}
        <div>
          <label
            for="env-total-start"
            class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            Window Start (Optional)
          </label>
          <input
            id="env-total-start"
            type="text"
            bind:value={totalStart}
            placeholder="YYYY-MM-DD"
            class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
          />
        </div>

        <div>
          <label
            for="env-total-end"
            class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            Window End (Optional)
          </label>
          <input
            id="env-total-end"
            type="text"
            bind:value={totalEnd}
            placeholder="YYYY-MM-DD"
            class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
          />
        </div>
      {/if}
    </div>

    <div class="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
      <div>
        <label
          for="env-target-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Planned Target ({currency.trim().toUpperCase() || defaultCurrency})
        </label>
        <input
          id="env-target-input"
          type="text"
          bind:value={target}
          data-testid="envelope-target-input"
          inputmode="decimal"
          placeholder="0.00"
          class="ink-display-input num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-right text-[14px] text-ink focus:border-accent focus:outline-none"
        />
      </div>

      {#if cadenceKind !== 'total'}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-[2px] border border-border bg-paper px-2.5 py-2 text-[11px]"
        >
          <input
            type="checkbox"
            bind:checked={rollover}
            data-testid="envelope-rollover-checkbox"
            class="mt-0.5 accent-accent"
          />
          <span>
            <strong class="text-ink">Rollover unused balance</strong>
            <span class="block text-[10px] text-ink-muted">
              Uncheck to virtually return positive end-of-cycle surplus to Ready to Assign.
            </span>
          </span>
        </label>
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
      data-testid="save-envelope-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? 'Saving...' : isEdit ? 'Save Envelope' : 'Create Envelope'}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[9.5px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
