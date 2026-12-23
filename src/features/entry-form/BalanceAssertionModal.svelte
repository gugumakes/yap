<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onMount, untrack } from 'svelte';
  import DateInput from '../../lib/components/DateInput.svelte';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import { isValidIsoDate, nudgeIsoDate, todayIso } from '../../lib/date';
  import { isValidCurrencyCode, parseExactDecimal } from '../../lib/decimal';
  import { accountRootType, rootDotClass } from '../../lib/ledger/account';
  import { suggestAccountCurrency } from '../../lib/ledger/currency';
  import { hasPrimaryMod, isComposing, modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import { buildCatalogFuzzyItems } from './catalogItems';

  let { modalSeq, defaultAccount = null }: { modalSeq?: number; defaultAccount?: string | null } =
    $props();

  const mod = modKeyLabel();
  const defaultCcy = ledger.summary?.displayCurrency ?? 'CNY';
  let date = $state<string>(todayIso());
  let account = $state<string>(untrack(() => defaultAccount ?? ''));
  let amount = $state<string>('');
  let currency = $state<string>('');
  let currencyAutoFilled = $state<boolean>(false);
  let error = $state<string | null>(null);
  let saving = $state<boolean>(false);

  let accountInputEl = $state<HTMLInputElement | null>(null);

  const catalogItems = $derived(buildCatalogFuzzyItems(ledger.catalog));

  function autofillCurrency(accName: string, force: boolean) {
    const suggestion = suggestAccountCurrency(ledger.catalog.accounts, accName);
    if (!suggestion) return;
    if (force || suggestion.isSingleAllowed || !currency.trim() || currencyAutoFilled) {
      currency = suggestion.currency;
      currencyAutoFilled = true;
    }
  }

  onMount(() => {
    if (defaultAccount) {
      autofillCurrency(defaultAccount, true);
    }
    accountInputEl?.focus();
  });

  function onAccountSelected(accName: string) {
    autofillCurrency(accName, true);
  }

  function onAccountInput(accName: string) {
    autofillCurrency(accName, false);
  }

  function handleDateKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || hasPrimaryMod(e) || e.altKey) return;
    if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      date = todayIso();
    } else if (e.key === '[' || (e.key === '-' && isValidIsoDate(date))) {
      e.preventDefault();
      date = nudgeIsoDate(date, -1);
    } else if (e.key === ']' || e.key === '+' || e.key === '=') {
      e.preventDefault();
      date = nudgeIsoDate(date, 1);
    }
  }

  async function submit() {
    if (saving || ledger.isMutationsLocked) return;
    error = null;

    if (!isValidIsoDate(date)) {
      error = t('Please enter a valid YYYY-MM-DD date.');
      return;
    }
    if (!account.trim()) {
      error = t('Account is required.');
      return;
    }
    if (!parseExactDecimal(amount)) {
      error = t('Amount must be a valid exact decimal (up to 18 decimal places).');
      return;
    }
    const normalizedCcy = currency.trim().toUpperCase();
    if (!isValidCurrencyCode(normalizedCcy)) {
      error = t('Currency must use uppercase letters [A-Z] only (1–24 chars).');
      return;
    }

    saving = true;
    const mySeq = modalSeq;
    try {
      const ok = await ledger.saveBalanceAssertion({
        date,
        account: account.trim(),
        amount: amount.trim(),
        currency: normalizedCcy,
      });
      if (ok) {
        ledger.closeModal(mySeq);
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={t('New End-of-Day Balance Assertion')}
  maxWidthClass="max-w-lg"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  onClose={() => ledger.closeModal(modalSeq)}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="scale" size={14} class="text-ink-secondary" />
      <h2 class="ink-display text-amount text-ink">{t('End-of-Day Balance Assertion')}</h2>
    </div>
    <button
      type="button"
      onclick={() => ledger.closeModal()}
      aria-label={t('Close balance assertion')}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 bg-slip px-4 py-3.5">
    <p
      class="rounded-[1.5px] border border-dashed border-border bg-paper px-3 py-2 text-compact text-ink-secondary"
    >
      {t('Checks the exact account balance at')} <strong>{t('End-of-Day')}</strong>
      {t(
        '(including all transactions on the selected date). Use raw ledger sign (e.g., negative for credit card liabilities).',
      )}
    </p>

    <div>
      <div class="mb-1 text-note font-bold uppercase tracking-[0.06em] text-ink-muted">
        {t('Statement Date (End-of-Day)')}
      </div>
      <div
        class="inline-flex items-center rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 focus-within:border-accent"
      >
        <DateInput
          ariaLabel={t('Statement Date (End-of-Day)')}
          value={date}
          clearable={false}
          onKeyDown={handleDateKeyDown}
          onChange={(next) => {
            if (next) date = next;
          }}
        />
      </div>
    </div>

    <div>
      <div
        class="mb-1 flex items-center gap-1.5 text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span
          class="h-[5px] w-[5px] rounded-[1px] {account.trim()
            ? rootDotClass(accountRootType(account.trim()))
            : 'bg-border-strong'}"
        ></span>
        <span>{t('Account')}</span>
      </div>
      <FuzzyCombobox
        bind:value={account}
        bind:inputEl={accountInputEl}
        items={catalogItems.accounts}
        placeholder={t('e.g. Assets:Bank:CMB or Liabilities:Card:Chase')}
        onSelect={onAccountSelected}
        onInput={onAccountInput}
      />
    </div>

    <div class="grid grid-cols-3 gap-2.5">
      <div class="col-span-2">
        <label
          class="mb-1 block text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
          for="bal-amt"
        >
          {t('Expected Exact Balance (Raw Sign)')}
        </label>
        <input
          id="bal-amt"
          type="text"
          bind:value={amount}
          placeholder="-1280.50"
          inputmode="decimal"
          class="ink-display-input num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-right text-section text-ink focus:border-accent focus:outline-none"
        />
      </div>
      <div>
        <div class="mb-1 text-note font-bold uppercase tracking-[0.06em] text-ink-muted">
          {t('Currency')}
        </div>
        <FuzzyCombobox
          bind:value={currency}
          items={catalogItems.currencies}
          placeholder={defaultCcy}
          showAllOnOpen={true}
          limit={0}
          onSelect={() => {
            currencyAutoFilled = false;
          }}
          onInput={() => {
            currencyAutoFilled = false;
          }}
          inputClass="num uppercase text-center"
        />
      </div>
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
      onclick={() => ledger.closeModal()}
      class="rounded-[1.5px] border border-border bg-slip px-3 py-1.5 text-compact font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      {t('Cancel')}
    </button>
    <button
      type="button"
      disabled={saving}
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Recording...') : t('Record Assertion')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-caption opacity-85"
        >{mod}↵</span
      >
    </button>
  </div>
</ModalShell>
