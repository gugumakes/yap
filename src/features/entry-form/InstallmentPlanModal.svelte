<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onMount, untrack } from 'svelte';
  import type { TransactionDto } from '../../api/types';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import type SplitDateInput from '../../lib/components/SplitDateInput.svelte';
  import { isValidIsoDate } from '../../lib/date';
  import {
    absExact,
    addExact,
    defaultDisplayDecimals,
    formatExactDecimal,
    isNegativeExact,
    isZeroExact,
    negExact,
    parseExactDecimal,
    parsePostingAmountResult,
    ZERO_DECIMAL,
    type ExactDecimal,
  } from '../../lib/decimal';
  import { accountRootType, rootDotClass } from '../../lib/ledger/account';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import { buildCatalogFuzzyItems } from './catalogItems';
  import PayPeriodField from './PayPeriodField.svelte';
  import {
    advanceDateByPayPeriod,
    buildInstallmentBatch,
    formatFixedExact,
    getBusinessPostings,
    matchUnbilledCounterparty,
    resolvePostingActionLink,
    splitPrincipalExact,
    type InstallmentRowDraft,
    type PayPeriodConfig,
    type PayPeriodPreset,
    type PayPeriodUnit,
  } from './postingActions';
  import TxMetaStrip from './TxMetaStrip.svelte';

  let {
    modalSeq,
    transaction,
    postingIndex,
  }: {
    modalSeq?: number;
    transaction: TransactionDto;
    postingIndex: number;
  } = $props();

  const seed = untrack(() => {
    const business = getBusinessPostings(transaction);
    const target = business[postingIndex]!;
    const parsed = parsePostingAmountResult(target.amount);
    const sum = parsed.ok ? parsed.value.sum : ZERO_DECIMAL;
    const minDecimals = defaultDisplayDecimals(target.currency);
    const autoCounterparty =
      matchUnbilledCounterparty(target.account, ledger.catalog.accounts) ?? '';
    const link = resolvePostingActionLink(transaction, postingIndex, 'inst');
    const baseMemo = transaction.memo.trim() || target.account.split(':').pop() || t('Installment');
    return {
      tx: transaction,
      postingIndex,
      target,
      sum,
      absTarget: absExact(sum),
      offsetPositive: isNegativeExact(sum),
      minDecimals,
      autoCounterparty,
      link,
      memoTemplate: `${baseMemo} ({i}/{n})`,
    };
  });

  const mod = modKeyLabel();

  let periodsInput = $state<string>('');
  let payPeriodPreset = $state<PayPeriodPreset>('monthly');
  let customEveryInput = $state<string>('2');
  let customUnit = $state<PayPeriodUnit>('weeks');
  let firstDate = $state<string>(seed.tx.date);
  let project = $state<string>(seed.tx.project ?? '');
  let txTags = $state<string[]>([...seed.tx.tags]);
  let txTagDraft = $state<string>('');
  let memoTemplate = $state<string>(seed.memoTemplate);
  let counterpartyAccount = $state<string>(seed.autoCounterparty);
  let defaultInterest = $state<string>('');
  let interestAccount = $state<string>('');
  let rows = $state<InstallmentRowDraft[]>([]);
  let validationError = $state<string | null>(null);
  let saving = $state<boolean>(false);

  let periodsInputEl = $state<HTMLInputElement | null>(null);
  let splitDateRef = $state<SplitDateInput | null>(null);
  let metaStripRef = $state<TxMetaStrip | null>(null);

  const catalogItems = $derived(buildCatalogFuzzyItems(ledger.catalog));

  const parsedPeriods = $derived.by((): number | null => {
    const trimmed = periodsInput.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 2 || n > 120) return null;
    return n;
  });

  const payPeriodConfig = $derived<PayPeriodConfig>({
    preset: payPeriodPreset,
    customEvery: Math.max(1, Number.parseInt(customEveryInput.trim(), 10) || 1),
    customUnit,
  });

  function formatRowMemo(tpl: string, idx: number, total: number): string {
    const base = tpl.trim() || t('Installment ({i}/{n})');
    return base.replaceAll('{i}', String(idx + 1)).replaceAll('{n}', String(total));
  }

  function rebuildRows(n: number | null) {
    if (n === null) {
      rows = [];
      return;
    }
    const shares = splitPrincipalExact(seed.absTarget, n, seed.target.currency);
    const defIntTrimmed = defaultInterest.trim();
    const cfg = payPeriodConfig;
    rows = shares.map((share, idx) => ({
      date: isValidIsoDate(firstDate) ? advanceDateByPayPeriod(firstDate, cfg, idx) : firstDate,
      memo: formatRowMemo(memoTemplate, idx, n),
      principal: formatFixedExact(share, seed.minDecimals),
      interest: defIntTrimmed,
    }));
  }

  function handlePeriodsInput(raw: string) {
    // Allow digits only so integer constraint is immediate and self-evident
    const digitsOnly = raw.replace(/[^\d]/g, '');
    periodsInput = digitsOnly;
    validationError = null;
    rebuildRows(parsedPeriods);
  }

  function syncRowDatesFromSchedule() {
    if (rows.length === 0 || !isValidIsoDate(firstDate)) return;
    const cfg = payPeriodConfig;
    rows = rows.map((r, idx) => ({
      ...r,
      date: advanceDateByPayPeriod(firstDate, cfg, idx),
    }));
  }

  function syncRowMemosFromTemplate() {
    if (rows.length === 0) return;
    const n = rows.length;
    rows = rows.map((r, idx) => ({
      ...r,
      memo: formatRowMemo(memoTemplate, idx, n),
    }));
  }

  function syncDefaultInterestToRows(raw: string) {
    defaultInterest = raw;
    if (rows.length === 0) return;
    const val = raw.trim();
    rows = rows.map((r) => ({ ...r, interest: val }));
  }

  // Live totals & validation
  const scheduleAnalysis = $derived.by(() => {
    let principalSum: ExactDecimal = ZERO_DECIMAL;
    let interestSum: ExactDecimal = ZERO_DECIMAL;
    let hasPositiveInterest = false;
    let parseError: string | null = null;
    const rowTotals: (string | null)[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const pDec = parseExactDecimal(r.principal.trim());
      if (!pDec || isNegativeExact(pDec) || isZeroExact(pDec)) {
        parseError ??= t('#{0} principal must be > 0', i + 1);
        rowTotals.push(null);
        continue;
      }

      let iDec: ExactDecimal = ZERO_DECIMAL;
      if (r.interest.trim()) {
        const parsedInt = parseExactDecimal(r.interest.trim());
        if (!parsedInt || isNegativeExact(parsedInt)) {
          parseError ??= t('#{0} invalid interest', i + 1);
          rowTotals.push(null);
          continue;
        }
        iDec = parsedInt;
      }

      if (!isZeroExact(iDec)) hasPositiveInterest = true;
      principalSum = addExact(principalSum, pDec);
      interestSum = addExact(interestSum, iDec);
      const mag = addExact(pDec, iDec);
      const signed = seed.offsetPositive ? negExact(mag) : mag;
      rowTotals.push(formatFixedExact(signed, seed.minDecimals));
    }

    const principalDiff = addExact(seed.absTarget, negExact(principalSum));
    const principalBalanced = rows.length >= 2 && !parseError && isZeroExact(principalDiff);
    const grandTotal = addExact(principalSum, interestSum);

    return {
      principalSum,
      interestSum,
      grandTotal,
      principalDiff,
      principalBalanced,
      hasPositiveInterest,
      parseError,
      rowTotals,
    };
  });

  function absorbDiffIntoFirst() {
    if (rows.length === 0 || scheduleAnalysis.parseError) return;
    const firstP = parseExactDecimal(rows[0]!.principal.trim());
    if (!firstP) return;
    const adjusted = addExact(firstP, scheduleAnalysis.principalDiff);
    if (isNegativeExact(adjusted) || isZeroExact(adjusted)) return;
    rows[0]!.principal = formatFixedExact(adjusted, seed.minDecimals);
    rows = [...rows];
  }

  // Re-sync dates whenever firstDate or pay period changes and rows exist
  let lastScheduleKey = `${seed.tx.date}|monthly|2|weeks`;
  $effect(() => {
    const key = `${firstDate}|${payPeriodPreset}|${customEveryInput}|${customUnit}`;
    if (key !== lastScheduleKey && isValidIsoDate(firstDate)) {
      lastScheduleKey = key;
      syncRowDatesFromSchedule();
    }
  });

  onMount(() => {
    periodsInputEl?.focus();
  });

  const fixedSignChar = seed.offsetPositive ? '+' : '-';
  const counterSignChar = seed.offsetPositive ? '-' : '+';

  async function submitPlan() {
    if (saving || ledger.isMutationsLocked) return;
    validationError = null;
    splitDateRef?.commitDraft();
    if (txTagDraft.trim()) metaStripRef?.addTag();

    if (parsedPeriods === null || rows.length < 2) {
      validationError = t('Periods must be an integer ≥ 2.');
      periodsInputEl?.focus();
      return;
    }
    if (!counterpartyAccount.trim()) {
      validationError = t('Counterparty account is required.');
      return;
    }
    if (scheduleAnalysis.parseError) {
      validationError = scheduleAnalysis.parseError;
      return;
    }
    if (!scheduleAnalysis.principalBalanced) {
      validationError = t(
        'Principal total ({0}) ≠ {1} {2}.',
        formatFixedExact(scheduleAnalysis.principalSum, seed.minDecimals),
        formatFixedExact(seed.absTarget, seed.minDecimals),
        seed.target.currency,
      );
      return;
    }
    if (scheduleAnalysis.hasPositiveInterest && !interestAccount.trim()) {
      validationError = t('Interest account is required.');
      return;
    }
    for (let i = 0; i < rows.length; i++) {
      if (!isValidIsoDate(rows[i]!.date)) {
        validationError = t('Period #{0}: invalid date ({1}).', i + 1, rows[i]!.date);
        return;
      }
    }

    let built;
    try {
      built = buildInstallmentBatch({
        sourceTx: seed.tx,
        businessPostingIndex: seed.postingIndex,
        counterpartyAccount,
        interestAccount,
        project: project.trim() || null,
        tags: txTags,
        rows,
      });
    } catch (err) {
      validationError = err instanceof Error ? err.message : String(err);
      return;
    }

    saving = true;
    const mySeq = modalSeq;
    try {
      const ok = await ledger.saveTransactionsBatch(
        built.batch,
        t('Created {0} installments', rows.length),
      );
      if (ok) {
        ledger.closeModal(mySeq);
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={t('Installment Plan')}
  testId="installment-plan-modal"
  maxWidthClass="max-w-4xl"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  onClose={() => ledger.closeModal(modalSeq)}
  onSubmit={() => void submitPlan()}
>
  <!-- Header -->
  <div
    class="flex items-center justify-between gap-3 border-b border-dashed border-border bg-paper px-4 py-2"
  >
    <div class="flex min-w-0 flex-1 items-center gap-2">
      <span
        class="num shrink-0 rounded-[1.5px] border border-dashed border-accent/55 bg-accent-soft px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-accent"
      >
        {t('INSTALLMENT')}
      </span>
      <LinkBadge link={seed.link} size="sm" />
      <input
        type="text"
        aria-label={t('Memo template')}
        bind:value={memoTemplate}
        oninput={syncRowMemosFromTemplate}
        placeholder={t('Memo template ({i}/{n})')}
        class="ink-display-input min-w-0 flex-1 rounded-[1.5px] border border-transparent bg-transparent px-1.5 py-1 text-section text-ink placeholder:text-ink-muted/60 hover:border-border focus:border-accent focus:bg-slip focus:outline-none"
      />
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <span
        class="num inline-flex items-center gap-1.5 rounded-[1.5px] border border-dashed border-positive/55 bg-positive-soft px-2 py-0.5 text-caption font-bold uppercase tracking-[0.06em] text-positive"
      >
        <span class="h-[5px] w-[5px] rounded-[1px] bg-positive"></span>
        {t('Cleared')}
      </span>
      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[1.5px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
        aria-label={t('Close modal')}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  </div>

  <!-- Unified Metadata Strip: First Date | Project | Tags -->
  <TxMetaStrip
    bind:this={metaStripRef}
    bind:date={firstDate}
    bind:project
    bind:tags={txTags}
    bind:tagDraft={txTagDraft}
    bind:splitDateRef
    projectItems={catalogItems.projects}
    tagItems={catalogItems.tags}
    dateTitle={t('First installment date')}
    projectAriaLabel={t('Installment project')}
    tagAriaLabel={t('Add installment tag')}
  />

  <!-- Body -->
  <div class="flex flex-1 flex-col gap-3 overflow-y-auto bg-slip p-4">
    <!-- Accounts Row: Fixed Source Account -> Counterparty Account -->
    <div class="grid grid-cols-1 items-stretch gap-2.5 md:grid-cols-[1fr_auto_1fr]">
      <div
        class="flex flex-col justify-center gap-1 rounded-[2px] border border-dashed border-border-strong bg-paper px-3 py-2"
      >
        <div class="flex items-center justify-between gap-2 text-caption font-bold text-ink-muted">
          <span class="inline-flex items-center gap-1.5">
            <span
              class="h-[5px] w-[5px] rounded-[1px] {rootDotClass(
                accountRootType(seed.target.account),
              )}"
            ></span>
            <Icon name="lock" size={10} />
            <span>{seed.target.currency}</span>
          </span>
          <span
            class="num rounded-[1.5px] px-1.5 py-[1px] text-caption font-bold {seed.offsetPositive
              ? 'bg-positive-soft text-positive'
              : 'bg-negative-soft text-negative'}"
          >
            {fixedSignChar}{formatFixedExact(seed.absTarget, seed.minDecimals)}
          </span>
        </div>
        <div class="num truncate text-body font-bold text-ink" title={seed.target.account}>
          {seed.target.account}
        </div>
      </div>

      <div class="hidden items-center justify-center text-ink-muted md:flex">
        <Icon name="chevron-right" size={15} />
      </div>

      <div
        class="flex flex-col justify-center gap-1 rounded-[2px] border border-border bg-paper/65 px-3 py-2 focus-within:border-accent focus-within:bg-slip"
      >
        <div class="flex items-center justify-between gap-2 text-caption font-bold text-ink-muted">
          <span class="inline-flex items-center gap-1.5">
            <span
              class="h-[5px] w-[5px] rounded-[1px] {counterpartyAccount.trim()
                ? rootDotClass(accountRootType(counterpartyAccount.trim()))
                : 'bg-border-strong'}"
            ></span>
            <span>{t('Counterparty *')}</span>
          </span>
          <span
            class="num rounded-[1.5px] px-1.5 py-[1px] text-caption font-bold {seed.offsetPositive
              ? 'bg-negative-soft text-negative'
              : 'bg-positive-soft text-positive'}"
          >
            {counterSignChar}
          </span>
        </div>
        <FuzzyCombobox
          bind:value={counterpartyAccount}
          items={catalogItems.accounts}
          placeholder={t('Account...')}
          ariaLabel={t('Counterparty account')}
          inputClass="!border-0 !bg-transparent !p-0 !font-mono !text-body !font-bold"
          openOnFocus={true}
        />
      </div>
    </div>

    <!-- Parameters Row: Periods | Pay Period | Interest / period | Interest Account -->
    <div class="grid grid-cols-1 gap-2.5 md:grid-cols-[110px_180px_145px_minmax(0,1fr)]">
      <label class="flex flex-col gap-1">
        <span class="text-note font-medium text-ink-muted">{t('Periods *')}</span>
        <div
          class="flex h-8 items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2.5 focus-within:border-border-strong"
        >
          <input
            bind:this={periodsInputEl}
            data-testid="installment-periods-input"
            type="text"
            inputmode="numeric"
            aria-label={t('Periods')}
            value={periodsInput}
            oninput={(e) => handlePeriodsInput(e.currentTarget.value)}
            placeholder={t('e.g. 12')}
            class="num w-full bg-transparent text-body font-semibold text-ink placeholder:font-normal placeholder:text-ink-muted/60 focus:outline-none"
          />
        </div>
      </label>

      <PayPeriodField
        bind:preset={payPeriodPreset}
        bind:customEveryInput
        bind:customUnit
        testIdPrefix="installment"
        compact={true}
      />

      <label class="flex flex-col gap-1">
        <span class="text-note font-medium text-ink-muted">{t('Interest / period')}</span>
        <div
          class="flex h-8 items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2.5 focus-within:border-border-strong"
        >
          <input
            data-testid="installment-default-interest"
            type="text"
            inputmode="decimal"
            aria-label={t('Default interest per period')}
            value={defaultInterest}
            oninput={(e) => syncDefaultInterestToRows(e.currentTarget.value)}
            placeholder="0.00"
            class="num w-full bg-transparent text-body font-semibold text-ink placeholder:font-normal placeholder:text-ink-muted/60 focus:outline-none"
          />
          <span class="num text-caption font-semibold text-ink-muted">{seed.target.currency}</span>
        </div>
      </label>

      <div class="flex flex-col gap-1">
        <span class="text-note font-medium text-ink-muted">
          {t('Interest Account{0}', scheduleAnalysis.hasPositiveInterest ? ' *' : '')}
        </span>
        <div
          class="flex h-8 items-center rounded-[3px] border border-border bg-surface px-2.5 focus-within:border-border-strong"
        >
          <FuzzyCombobox
            bind:value={interestAccount}
            items={catalogItems.expenseAccounts}
            placeholder={t('Expenses:Interest...')}
            ariaLabel={t('Interest account')}
            inputClass="!border-0 !bg-transparent !p-0 !font-mono !text-body !ring-0 focus:!ring-0"
            openOnFocus={true}
          />
        </div>
      </div>
    </div>

    <!-- Editable Monthly Schedule Table -->
    {#if rows.length > 0}
      <div class="overflow-hidden rounded border border-border">
        <div class="max-h-[260px] overflow-y-auto">
          <table class="w-full border-collapse text-compact">
            <thead
              class="sticky top-0 z-10 border-b border-border bg-surface-subtle text-caption font-semibold uppercase tracking-wider text-ink-muted"
            >
              <tr>
                <th class="w-12 px-2.5 py-1.5 text-left">#</th>
                <th class="w-32 px-2.5 py-1.5 text-left">{t('Date')}</th>
                <th class="px-2.5 py-1.5 text-left">{t('Memo')}</th>
                <th class="w-32 px-2.5 py-1.5 text-right">{t('Principal')}</th>
                <th class="w-28 px-2.5 py-1.5 text-right">{t('Interest')}</th>
                <th class="w-32 px-2.5 py-1.5 text-right">{t('Total')}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/70 bg-surface">
              {#each rows as row, idx (idx)}
                <tr data-testid="installment-row-{idx}" class="hover:bg-surface-subtle/35">
                  <td class="num px-2.5 py-1.5 font-semibold text-ink-muted">
                    {idx + 1}/{rows.length}
                  </td>
                  <td class="px-2.5 py-1.5">
                    <input
                      type="text"
                      aria-label={t('Date period {0}', idx + 1)}
                      bind:value={row.date}
                      class="num w-full rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-compact text-ink focus:border-border-strong focus:outline-none"
                    />
                  </td>
                  <td class="px-2.5 py-1.5">
                    <input
                      type="text"
                      aria-label={t('Memo period {0}', idx + 1)}
                      bind:value={row.memo}
                      class="w-full rounded-[2px] border border-transparent bg-transparent px-1.5 py-0.5 text-compact text-ink hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
                    />
                  </td>
                  <td class="px-2.5 py-1.5 text-right">
                    <input
                      data-testid="installment-principal-{idx}"
                      type="text"
                      inputmode="decimal"
                      aria-label={t('Principal period {0}', idx + 1)}
                      bind:value={row.principal}
                      class="num w-full rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-right text-compact font-semibold text-ink focus:border-border-strong focus:outline-none"
                    />
                  </td>
                  <td class="px-2.5 py-1.5 text-right">
                    <input
                      data-testid="installment-interest-{idx}"
                      type="text"
                      inputmode="decimal"
                      aria-label={t('Interest period {0}', idx + 1)}
                      bind:value={row.interest}
                      placeholder="0.00"
                      class="num w-full rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-right text-compact text-ink placeholder:text-ink-muted/45 focus:border-border-strong focus:outline-none"
                    />
                  </td>
                  <td
                    class="num px-2.5 py-1.5 text-right font-bold {seed.offsetPositive
                      ? 'text-negative'
                      : 'text-positive'}"
                  >
                    {scheduleAnalysis.rowTotals[idx] ?? '--'}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/if}

    {#if validationError}
      <div
        class="flex items-center gap-2 rounded-[3px] border border-negative/35 bg-negative-soft px-3 py-1.5 text-compact text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={13} />
        <span>{validationError}</span>
      </div>
    {/if}
  </div>

  <!-- Compact Footer -->
  <div
    class="accounting-double-rule-top flex flex-wrap items-center justify-between gap-2 bg-paper px-4 py-2.5"
  >
    <div class="flex flex-wrap items-center gap-2">
      {#if rows.length === 0}
        <span
          class="num rounded-[3px] border border-border bg-surface px-2 py-0.5 text-note text-ink-muted"
        >
          {formatFixedExact(seed.absTarget, seed.minDecimals)}
          {seed.target.currency}
        </span>
      {:else if scheduleAnalysis.parseError}
        <span
          class="inline-flex items-center gap-1 rounded-[3px] border border-negative/35 bg-negative-soft px-2 py-0.5 text-note font-medium text-negative"
        >
          <Icon name="alert-octagon" size={12} />
          {scheduleAnalysis.parseError}
        </span>
      {:else if scheduleAnalysis.principalBalanced}
        <span
          data-testid="installment-balance-status"
          class="num inline-flex items-center gap-1.5 rounded-[3px] border border-positive/35 bg-positive-soft px-2 py-0.5 text-note font-semibold text-positive"
        >
          <Icon name="check-circle" size={12} />
          <span
            >{formatFixedExact(scheduleAnalysis.principalSum, seed.minDecimals)}
            {seed.target.currency}</span
          >
        </span>
        {#if !isZeroExact(scheduleAnalysis.interestSum)}
          <span class="num text-note text-ink-secondary">
            {t(
              '+{0} interest = {1} {2}',
              formatFixedExact(scheduleAnalysis.interestSum, seed.minDecimals),
              formatFixedExact(scheduleAnalysis.grandTotal, seed.minDecimals),
              seed.target.currency,
            )}
          </span>
        {/if}
      {:else}
        <span
          data-testid="installment-balance-status"
          class="num inline-flex items-center gap-1.5 rounded-[3px] border border-warning/35 bg-warning-soft px-2 py-0.5 text-note font-semibold text-warning"
        >
          <Icon name="alert-triangle" size={12} />
          <span>Δ {formatExactDecimal(scheduleAnalysis.principalDiff)} {seed.target.currency}</span>
        </span>
        <button
          type="button"
          onclick={absorbDiffIntoFirst}
          class="rounded-[3px] border border-border bg-surface px-2 py-0.5 text-note font-medium text-ink hover:border-border-strong"
        >
          {t('Fit #1')}
        </button>
        <button
          type="button"
          onclick={() => rebuildRows(parsedPeriods)}
          class="rounded-[3px] border border-border bg-surface px-2 py-0.5 text-note font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
        >
          {t('Reset')}
        </button>
      {/if}
    </div>

    <div class="ml-auto flex items-center gap-1.5">
      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[3px] border border-border bg-surface px-3 py-1.5 text-compact font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
      >
        {t('Cancel')}
      </button>
      <button
        type="button"
        data-testid="installment-submit-btn"
        disabled={saving || rows.length < 2 || !scheduleAnalysis.principalBalanced}
        onclick={() => void submitPlan()}
        class="inline-flex items-center gap-1.5 rounded-[3px] bg-ink px-3.5 py-1.5 text-compact font-semibold text-surface hover:opacity-90 disabled:opacity-45"
        title={t('Create installments ({0}↵)', mod)}
      >
        {saving
          ? t('Saving...')
          : rows.length >= 2
            ? t('Create {0} Entries', rows.length)
            : t('Create')}
      </button>
    </div>
  </div>
</ModalShell>
