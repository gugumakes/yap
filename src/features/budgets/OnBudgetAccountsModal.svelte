<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { untrack } from 'svelte';
  import type {
    AccountOnBudgetUpdateDto,
    AccountTreeNodeDto,
    AutocompleteAccountItem,
    CurrencyAmount,
    IsoDate,
  } from '../../api/types';
  import DateInput from '../../lib/components/DateInput.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import { todayIso } from '../../lib/date';
  import { defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';
  import { isValidPersistedIsoDate } from '../../lib/ledger/budget';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  let {
    accounts,
    asOfDate,
    budgetStartDate = null,
    hasExistingOnBudgetAccounts = false,
    onClose,
  }: {
    accounts: readonly AutocompleteAccountItem[];
    asOfDate: IsoDate;
    budgetStartDate?: IsoDate | null;
    hasExistingOnBudgetAccounts?: boolean;
    onClose: () => void;
  } = $props();

  const mod = modKeyLabel();
  const today = $derived(todayIso());
  const isInitialOnboarding = untrack(
    () => !hasExistingOnBudgetAccounts && budgetStartDate === null,
  );
  let chosenStartDate = $state<IsoDate | null>(isInitialOnboarding ? todayIso() : null);
  let startDateEditedByUser = $state(false);
  const displayedStartDate = $derived(
    startDateEditedByUser ? chosenStartDate : (budgetStartDate ?? chosenStartDate),
  );

  interface CandidateAccount {
    name: string;
    rootType: 'assets' | 'liabilities';
    initialOnBudget: boolean;
    balances: CurrencyAmount[] | null;
  }

  let unfilteredTree = $state<readonly AccountTreeNodeDto[] | null>(null);
  let treeLoading = $state(true);
  let treeLoadFailed = $state(false);
  let treeReqSeq = 0;

  $effect(() => {
    const targetDate = asOfDate;
    const _snapshotVersion = ledger.summary?.snapshotVersion ?? 0;
    void _snapshotVersion;
    const seq = ++treeReqSeq;
    unfilteredTree = null;
    treeLoading = true;
    treeLoadFailed = false;

    void ledger.api
      .getAccountTree({ asOfDate: targetDate, filter: null })
      .then((nodes) => {
        if (seq !== treeReqSeq) return;
        unfilteredTree = nodes;
        treeLoading = false;
      })
      .catch(() => {
        if (seq !== treeReqSeq) return;
        unfilteredTree = null;
        treeLoadFailed = true;
        treeLoading = false;
      });
  });

  const candidateAccounts = $derived.by<CandidateAccount[]>(() => {
    const balancesReady = !treeLoading && !treeLoadFailed && unfilteredTree !== null;
    const balanceMap = new Map<string, CurrencyAmount[]>();
    const treeAccounts = new Map<
      string,
      { rootType: 'assets' | 'liabilities'; onBudget: boolean }
    >();

    if (unfilteredTree !== null) {
      const visit = (nodes: readonly AccountTreeNodeDto[]) => {
        for (const n of nodes) {
          if ((n.rootType === 'assets' || n.rootType === 'liabilities') && !n.isVirtual) {
            balanceMap.set(n.name, n.directBalances);
            treeAccounts.set(n.name, { rootType: n.rootType, onBudget: n.onBudget });
          }
          if (n.children.length > 0) visit(n.children);
        }
      };
      visit(unfilteredTree);
    }

    const byName = new Map<string, CandidateAccount>();
    for (const acc of accounts) {
      if (acc.rootType !== 'assets' && acc.rootType !== 'liabilities') continue;
      byName.set(acc.name, {
        name: acc.name,
        rootType: acc.rootType,
        initialOnBudget: acc.onBudget,
        balances: balancesReady ? (balanceMap.get(acc.name) ?? []) : null,
      });
    }
    for (const [name, meta] of treeAccounts.entries()) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          rootType: meta.rootType,
          initialOnBudget: meta.onBudget,
          balances: balancesReady ? (balanceMap.get(name) ?? []) : null,
        });
      }
    }

    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  const assetAccounts = $derived(candidateAccounts.filter((a) => a.rootType === 'assets'));
  const liabilityAccounts = $derived(candidateAccounts.filter((a) => a.rootType === 'liabilities'));

  let toggledOverrides = $state<Record<string, boolean>>({});

  let saving = $state(false);
  let error = $state<string | null>(null);

  function isChecked(acc: CandidateAccount): boolean {
    return Object.prototype.hasOwnProperty.call(toggledOverrides, acc.name)
      ? toggledOverrides[acc.name]!
      : acc.initialOnBudget;
  }

  function toggleAccount(acc: CandidateAccount) {
    const next = !isChecked(acc);
    if (next === acc.initialOnBudget) {
      const rest = { ...toggledOverrides };
      delete rest[acc.name];
      toggledOverrides = rest;
    } else {
      toggledOverrides = { ...toggledOverrides, [acc.name]: next };
    }
  }

  const selectedCount = $derived(candidateAccounts.filter((a) => isChecked(a)).length);

  function formatBalances(balances: readonly CurrencyAmount[] | null): string {
    if (balances === null) return '—';
    if (balances.length === 0) return '0.00';
    return balances
      .map(
        (b) =>
          `${formatAmountDisplay(b.amount, { minDecimals: defaultDisplayDecimals(b.currency) })} ${b.currency}`,
      )
      .join(' · ');
  }

  async function submit() {
    if (saving || ledger.isMutationsLocked) return;
    error = null;

    const byName = new Map(candidateAccounts.map((a) => [a.name, a]));
    const updates: AccountOnBudgetUpdateDto[] = [];
    for (const [accName, desired] of Object.entries(toggledOverrides)) {
      const acc = byName.get(accName);
      if (acc && desired !== acc.initialOnBudget) {
        updates.push({
          name: acc.name,
          onBudget: desired,
        });
      }
    }

    if (updates.length === 0) {
      onClose();
      return;
    }

    const shouldSubmitStartDate =
      isInitialOnboarding && (startDateEditedByUser || budgetStartDate === null);
    if (
      shouldSubmitStartDate &&
      displayedStartDate !== null &&
      !isValidPersistedIsoDate(displayedStartDate)
    ) {
      error = t('Budget start date must be a valid YYYY-MM-DD date.');
      return;
    }

    saving = true;
    try {
      const ok = shouldSubmitStartDate
        ? await ledger.setAccountsOnBudget(updates, displayedStartDate)
        : await ledger.setAccountsOnBudget(updates);
      if (ok) {
        onClose();
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={t('Configure On-Budget Accounts')}
  testId="on-budget-accounts-modal"
  maxWidthClass="max-w-xl"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="scale" size={14} class="text-ink-secondary" />
      <h2 class="ink-display text-amount text-ink">{t('On-Budget Cash & Card Boundary')}</h2>
    </div>
    <button
      type="button"
      onclick={onClose}
      aria-label={t('Close on-budget accounts modal')}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 overflow-y-auto bg-slip px-4 py-3.5">
    <p
      class="rounded-[1.5px] border border-dashed border-border bg-paper px-3 py-2 text-compact text-ink-secondary"
    >
      {t('Select liquid')} <strong>{t('Assets')}</strong>
      {t('(checking, cash, wallets) and everyday')}
      <strong>{t('Liabilities')}</strong>
      {t(
        '(credit cards) that form your spendable cash pool. Keep long-term brokerage, property, and mortgages unchecked so transfers to them count as savings or debt payoff.',
      )}
    </p>

    {#if isInitialOnboarding}
      <div
        data-testid="onboarding-budget-start-section"
        class="rounded-[2px] border border-border bg-paper px-3 py-2.5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-note font-bold uppercase tracking-[0.07em] text-ink">
            {t('Budget Start Date')}
          </span>
          <div class="inline-flex items-center gap-1.5">
            <div
              class="inline-flex h-[27px] items-center rounded-[2px] border border-border bg-slip px-2"
            >
              <DateInput
                value={displayedStartDate}
                placeholder={t('All history')}
                clearable={true}
                showClearButton={false}
                autoFillTodayOnFocus={false}
                ariaLabel={t('Initial budget start date')}
                onChange={(next) => {
                  chosenStartDate = next;
                  startDateEditedByUser = true;
                }}
              />
            </div>
            {#if displayedStartDate !== today}
              <button
                type="button"
                data-testid="onboarding-start-today-btn"
                onclick={() => {
                  chosenStartDate = today;
                  startDateEditedByUser = true;
                }}
                class="num h-[27px] rounded-[2px] border border-border-strong bg-slip px-2 text-caption font-bold uppercase text-ink-secondary hover:text-ink"
              >
                {t('Today')}
              </button>
            {/if}
            {#if displayedStartDate !== null}
              <button
                type="button"
                data-testid="onboarding-start-clear-btn"
                onclick={() => {
                  chosenStartDate = null;
                  startDateEditedByUser = true;
                }}
                class="num h-[27px] rounded-[2px] border border-border bg-slip px-2 text-caption font-bold uppercase text-ink-muted hover:border-border-strong hover:text-ink"
              >
                {t('Clear')}
              </button>
            {/if}
          </div>
        </div>
        <p class="mt-1.5 text-note text-ink-secondary">
          {t(
            'Earlier transactions remain settled in your starting cash balances instead of counting as unbudgeted outflows.',
          )}
        </p>
      </div>
    {/if}

    <div class="flex items-center justify-between text-note text-ink-muted">
      <span
        >{t(
          '{0} of {1} accounts included in budget pools',
          selectedCount,
          candidateAccounts.length,
        )}</span
      >
    </div>

    <!-- Assets Group -->
    <div class="rounded-[2px] border border-border bg-paper">
      <div
        class="border-b border-dashed border-border px-3 py-1.5 text-caption font-bold uppercase tracking-[0.08em] text-ink-muted"
      >
        {t('Assets ({0})', assetAccounts.length)}
      </div>
      {#if assetAccounts.length === 0}
        <div class="px-3 py-2 text-compact text-ink-muted">{t('No asset accounts declared.')}</div>
      {:else}
        <div class="divide-y divide-dashed divide-border">
          {#each assetAccounts as acc (acc.name)}
            {@const checked = isChecked(acc)}
            <label
              class="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-body hover:bg-surface-hover/55"
            >
              <span class="flex min-w-0 items-center gap-2.5">
                <input
                  type="checkbox"
                  {checked}
                  data-testid={`on-budget-checkbox-${acc.name}`}
                  onchange={() => toggleAccount(acc)}
                  class="accent-accent"
                />
                <span class="truncate font-bold text-ink">{acc.name}</span>
              </span>
              <span class="num shrink-0 text-note text-ink-secondary">
                {formatBalances(acc.balances)}
              </span>
            </label>
          {/each}
        </div>
      {/if}
    </div>

    <!-- Liabilities Group -->
    <div class="rounded-[2px] border border-border bg-paper">
      <div
        class="border-b border-dashed border-border px-3 py-1.5 text-caption font-bold uppercase tracking-[0.08em] text-ink-muted"
      >
        {t('Liabilities ({0})', liabilityAccounts.length)}
      </div>
      {#if liabilityAccounts.length === 0}
        <div class="px-3 py-2 text-compact text-ink-muted">
          {t('No liability accounts declared.')}
        </div>
      {:else}
        <div class="divide-y divide-dashed divide-border">
          {#each liabilityAccounts as acc (acc.name)}
            {@const checked = isChecked(acc)}
            <label
              class="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-body hover:bg-surface-hover/55"
            >
              <span class="flex min-w-0 items-center gap-2.5">
                <input
                  type="checkbox"
                  {checked}
                  data-testid={`on-budget-checkbox-${acc.name}`}
                  onchange={() => toggleAccount(acc)}
                  class="accent-accent"
                />
                <span class="truncate font-bold text-ink">{acc.name}</span>
              </span>
              <span class="num shrink-0 text-note text-ink-secondary">
                {formatBalances(acc.balances)}
              </span>
            </label>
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
    class="accounting-double-rule-top flex items-center justify-end gap-1.5 bg-paper px-4 py-2.5"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 py-1.5 text-compact font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      {t('Cancel')}
    </button>
    <button
      type="button"
      disabled={saving}
      data-testid="save-on-budget-accounts-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Saving...') : t('Save Account Boundary')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-caption opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
