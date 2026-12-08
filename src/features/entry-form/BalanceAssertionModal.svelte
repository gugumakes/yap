<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { isValidIsoDate, nudgeIsoDate, todayIso } from '../../lib/date';
  import { isValidCurrencyCode, parseExactDecimal } from '../../lib/decimal';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { hasPrimaryMod, isComposing } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  let { modalSeq, defaultAccount = null }: { modalSeq?: number; defaultAccount?: string | null } =
    $props();

  const defaultCcy = ledger.summary?.displayCurrency ?? 'CNY';
  let date = $state<string>(todayIso());
  let account = $state<string>(untrack(() => defaultAccount ?? ''));
  let amount = $state<string>('');
  let currency = $state<string>('');
  let currencyAutoFilled = $state<boolean>(false);
  let error = $state<string | null>(null);
  let saving = $state<boolean>(false);

  let accountInputEl = $state<HTMLInputElement | null>(null);

  const accountItems = $derived<FuzzyItem[]>(
    ledger.catalog.accounts.map((a) => ({
      value: a.name,
      sublabel:
        a.allowedCurrencies.length > 0
          ? a.allowedCurrencies.join('/')
          : (a.autofillCurrency ?? a.rootType),
      usageCount: a.usageCount,
    })),
  );

  const currencyItems = $derived<FuzzyItem[]>(ledger.catalog.currencies.map((c) => ({ value: c })));

  function autofillCurrency(accName: string, force: boolean) {
    const def = ledger.catalog.accounts.find((a) => a.name === accName.trim());
    if (!def) return;
    const suggested =
      def.autofillCurrency ??
      (def.allowedCurrencies.length === 1 ? def.allowedCurrencies[0]! : null);
    if (!suggested) return;
    if (force || def.allowedCurrencies.length === 1 || !currency.trim() || currencyAutoFilled) {
      currency = suggested;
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
      error = 'Please enter a valid YYYY-MM-DD date.';
      return;
    }
    if (!account.trim()) {
      error = 'Account is required.';
      return;
    }
    if (!parseExactDecimal(amount)) {
      error = 'Amount must be a valid exact decimal (up to 18 decimal places).';
      return;
    }
    const normalizedCcy = currency.trim().toUpperCase();
    if (!isValidCurrencyCode(normalizedCcy)) {
      error = 'Currency must use uppercase letters [A-Z] only (1–24 chars).';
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

  function handleKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ledger.closeModal();
      return;
    }
    if (hasPrimaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      void submit();
    }
  }
</script>

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeModal();
  }}
>
  <div
    class="w-full max-w-lg overflow-hidden rounded border border-border-strong bg-surface shadow-xl"
    onkeydown={handleKeyDown}
    role="dialog"
    aria-modal="true"
    aria-label="New End-of-Day Balance Assertion"
    tabindex="-1"
  >
    <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
      <div class="flex items-center gap-2">
        <Icon name="scale" size={14} class="text-ink-secondary" />
        <h2 class="text-[13.5px] font-semibold text-ink">End-of-Day Balance Assertion</h2>
      </div>
      <button
        type="button"
        onclick={() => ledger.closeModal()}
        class="rounded-[3px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
      >
        <Icon name="x" size={14} />
      </button>
    </div>

    <div class="space-y-3 px-4 py-3.5">
      <p
        class="rounded-[3px] border border-border bg-surface-subtle/50 px-3 py-2 text-[11.5px] text-ink-secondary"
      >
        Checks the exact account balance at <strong>End-of-Day</strong> (including all transactions on
        the selected date). Use raw ledger sign (e.g., negative for credit card liabilities).
      </p>

      <div>
        <div class="mb-1 text-[11px] font-medium text-ink-muted">Statement Date (End-of-Day)</div>
        <input
          type="text"
          bind:value={date}
          onkeydown={handleDateKeyDown}
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[3px] border border-border bg-surface px-2.5 py-1.5 text-[12.5px] text-ink focus:border-ink focus:outline-none"
        />
      </div>

      <div>
        <div class="mb-1 text-[11px] font-medium text-ink-muted">Account</div>
        <FuzzyCombobox
          bind:value={account}
          bind:inputEl={accountInputEl}
          items={accountItems}
          placeholder="e.g. Assets:Bank:CMB or Liabilities:Card:Chase"
          onSelect={onAccountSelected}
          onInput={onAccountInput}
        />
      </div>

      <div class="grid grid-cols-3 gap-2.5">
        <div class="col-span-2">
          <label class="mb-1 block text-[11px] font-medium text-ink-muted" for="bal-amt">
            Expected Exact Balance (Raw Sign)
          </label>
          <input
            id="bal-amt"
            type="text"
            bind:value={amount}
            placeholder="-1280.50"
            inputmode="decimal"
            class="num w-full rounded-[3px] border border-border bg-surface px-2.5 py-1.5 text-right text-[13px] font-semibold text-ink focus:border-ink focus:outline-none"
          />
        </div>
        <div>
          <div class="mb-1 text-[11px] font-medium text-ink-muted">Currency</div>
          <FuzzyCombobox
            bind:value={currency}
            items={currencyItems}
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
          class="flex items-center gap-2 rounded-[3px] border border-negative/35 bg-negative-soft px-3 py-2 text-[11.5px] text-negative"
          role="alert"
        >
          <Icon name="alert-octagon" size={14} />
          <span>{error}</span>
        </div>
      {/if}
    </div>

    <div
      class="flex items-center justify-end gap-1.5 border-t border-border bg-surface-subtle/50 px-4 py-2.5"
    >
      <button
        type="button"
        onclick={() => ledger.closeModal()}
        class="rounded-[3px] border border-border bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
      >
        Cancel
      </button>
      <button
        type="button"
        disabled={saving}
        onclick={() => void submit()}
        class="inline-flex items-center gap-1.5 rounded-[3px] bg-ink px-3.5 py-1.5 text-[11.5px] font-semibold text-surface hover:opacity-90 disabled:opacity-50"
      >
        {saving ? 'Recording...' : 'Record Assertion'}
        <span
          class="rounded-[2px] border border-surface/25 px-1 py-0.2 font-mono text-[9.5px] opacity-80"
          >⌘↵</span
        >
      </button>
    </div>
  </div>
</div>
