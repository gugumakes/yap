<script lang="ts">
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import TagTokenInput from '../../lib/components/TagTokenInput.svelte';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { parsePostingAccountDisplay, rootBarClass } from '../../lib/ledger/account';
  import type { PostingFieldKey } from '../../lib/ledger/autoBalance';
  import { amountToneClass, type DraftPosting } from './txFormModel';

  let {
    row = $bindable(),
    idx,
    isActive,
    canRemove,
    hasOwnerColumn,
    knownOwners,
    ownerEmojis,
    defaultCcy,
    mod,
    expressionPreview = undefined,
    accountItems,
    payeeItems,
    tagItems,
    currencyItems,
    rowFieldEls = $bindable(),
    fieldRefKey,
    onFocusIn,
    onRowKeyDown,
    onAccountSelected,
    onAccountInput,
    onAmountKeyDown,
    onAutoBalance,
    onDuplicate,
    onRemove,
  }: {
    row: DraftPosting;
    idx: number;
    isActive: boolean;
    canRemove: boolean;
    hasOwnerColumn: boolean;
    knownOwners: ReadonlySet<string>;
    ownerEmojis: Readonly<Record<string, string>>;
    defaultCcy: string;
    mod: string;
    expressionPreview?: string;
    accountItems: readonly FuzzyItem[];
    payeeItems: readonly FuzzyItem[];
    tagItems: readonly FuzzyItem[];
    currencyItems: readonly FuzzyItem[];
    rowFieldEls: Record<string, HTMLInputElement | null | undefined>;
    fieldRefKey: (uid: number, field: PostingFieldKey) => string;
    onFocusIn: () => void;
    onRowKeyDown: (e: KeyboardEvent) => void;
    onAccountSelected: (val: string) => void;
    onAccountInput: (val: string) => void;
    onAmountKeyDown: (e: KeyboardEvent) => void;
    onAutoBalance: () => void;
    onDuplicate: () => void;
    onRemove: () => void;
  } = $props();

  const accInfo = $derived(
    row.account.trim()
      ? parsePostingAccountDisplay(row.account.trim(), knownOwners, ownerEmojis)
      : null,
  );
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  onfocusin={onFocusIn}
  onkeydown={onRowKeyDown}
  data-form-posting-row={idx + 1}
  class="grid items-center gap-2.5 px-4 py-2 transition-colors {isActive
    ? 'bg-accent-soft/25 shadow-[inset_2.5px_0_0_0_var(--accent-primary)]'
    : 'bg-surface hover:bg-surface-subtle/40'}"
  style="grid-template-columns: {hasOwnerColumn
    ? '2.5px 18px minmax(0, 1fr) auto auto'
    : '2.5px minmax(0, 1fr) auto auto'};"
>
  <span
    class="h-[30px] w-[2.5px] rounded-[1px] {rootBarClass(accInfo?.rootType ?? null)}"
    title={accInfo?.rootType ?? 'Account'}
  ></span>

  {#if hasOwnerColumn}
    <OwnerBadge
      info={accInfo}
      size="md"
      showTrading={true}
      emptyPlaceholder="dot"
      testAttr="form"
    />
  {/if}

  <!-- Left 2-Tier Stack: Full-width Account + Payee / Posting Tags / Posting Memo -->
  <div class="flex min-w-0 flex-col gap-1">
    <div class="-ml-1.5">
      <FuzzyCombobox
        bind:value={row.account}
        bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'account')]}
        items={accountItems}
        placeholder="Account (e.g. Assets:Bank:CMB)"
        ariaLabel="Posting {idx + 1} account"
        inputClass="!rounded-[3px] !border-transparent !bg-transparent !px-1.5 !py-0.5 !text-[12.5px] !font-medium hover:!border-border focus:!border-border-strong focus:!bg-surface focus:!ring-0"
        openOnFocus={false}
        stopEscapePropagation={false}
        onSelect={onAccountSelected}
        onInput={onAccountInput}
        onKeyDown={onRowKeyDown}
      />
    </div>

    <div class="grid grid-cols-12 items-center gap-1.5">
      <div
        class="-ml-1.5 col-span-4 flex min-w-0 items-center gap-0.5 rounded-[3px] border border-transparent px-1.5 py-0.5 transition-colors hover:border-border focus-within:border-border-strong focus-within:bg-surface"
      >
        <span class="shrink-0 select-none font-mono text-[10px] text-ink-muted/65">@</span>
        <FuzzyCombobox
          bind:value={row.payee}
          bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'payee')]}
          items={payeeItems}
          placeholder="Payee"
          ariaLabel="Posting {idx + 1} payee"
          inputClass="!border-0 !bg-transparent !p-0 !text-[11px] !text-ink-secondary !ring-0 focus:!ring-0"
          openOnFocus={false}
          stopEscapePropagation={false}
          onKeyDown={onRowKeyDown}
        />
      </div>

      <div
        class="col-span-4 flex min-w-0 items-center gap-0.5 rounded-[3px] border border-transparent px-1.5 py-0.5 transition-colors hover:border-border focus-within:border-border-strong focus-within:bg-surface"
      >
        <TagTokenInput
          bind:value={row.tagsInput}
          bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'tagsInput')]}
          items={tagItems}
          placeholder="#tags (comma sep)"
          inputClass="!border-0 !bg-transparent !p-0 !text-[11px] !text-ink-secondary focus:!ring-0"
          openOnFocus={false}
          stopEscapePropagation={false}
          onKeyDown={onRowKeyDown}
        />
      </div>

      <div class="col-span-4 min-w-0">
        <input
          bind:this={rowFieldEls[fieldRefKey(row.uid, 'memo')]}
          type="text"
          bind:value={row.memo}
          placeholder="Posting memo..."
          aria-label="Posting {idx + 1} memo"
          class="w-full rounded-[3px] border border-transparent bg-transparent px-1.5 py-0.5 text-[11px] text-ink-secondary placeholder:text-ink-muted/55 hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
        />
      </div>
    </div>
  </div>

  <!-- Right Hero Money Control: Sharp [ Bold Colored Amount | CCY ] -->
  <div class="flex shrink-0 flex-col items-end gap-0.5">
    <div
      class="flex h-[34px] items-center overflow-hidden rounded-[3px] border border-border bg-surface transition-colors focus-within:border-ink"
    >
      <input
        bind:this={rowFieldEls[fieldRefKey(row.uid, 'amount')]}
        type="text"
        bind:value={row.amount}
        onkeydown={onAmountKeyDown}
        placeholder="0.00"
        aria-label="Posting {idx + 1} amount"
        class="num w-[124px] border-0 bg-transparent px-2 text-right text-[16px] font-bold tracking-tight placeholder:font-medium placeholder:text-ink-muted/45 focus:outline-none {amountToneClass(
          row.amount,
        )}"
      />
      <div class="h-full w-[52px] border-l border-border bg-surface-subtle/55">
        <FuzzyCombobox
          bind:value={row.currency}
          bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'currency')]}
          items={currencyItems}
          placeholder={defaultCcy}
          ariaLabel="Posting {idx + 1} currency"
          inputClass="num h-[32px] !rounded-none !border-0 !bg-transparent !px-1 !py-0 text-center !text-[10.5px] !font-bold uppercase tracking-wider !text-ink-muted focus:!bg-surface focus:!text-ink !ring-0 focus:!ring-0"
          openOnFocus={false}
          showAllOnOpen={true}
          limit={0}
          stopEscapePropagation={false}
          onSelect={() => {
            row.currencyAutoFilled = false;
          }}
          onInput={() => {
            row.currencyAutoFilled = false;
          }}
          onKeyDown={onRowKeyDown}
        />
      </div>
    </div>

    {#if expressionPreview}
      <div
        data-testid="posting-expr-sum-{idx + 1}"
        class="num pr-1 text-right text-[10px] text-ink-muted"
      >
        = {expressionPreview}
      </div>
    {/if}
  </div>

  <!-- Row Micro-Actions -->
  <div class="flex shrink-0 items-center gap-0.5">
    <button
      type="button"
      onclick={onAutoBalance}
      class="num rounded-[3px] px-1.5 py-1 text-[11.5px] font-bold text-ink-muted hover:bg-surface-hover hover:text-ink"
      title="Auto-balance this row (=)"
    >
      =
    </button>
    <button
      type="button"
      onclick={onDuplicate}
      class="rounded-[3px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
      title="Duplicate row ({mod}D)"
    >
      <Icon name="copy" size={12} />
    </button>
    <button
      type="button"
      onclick={onRemove}
      disabled={!canRemove}
      class="rounded-[3px] p-1 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-30"
      title="Remove row"
    >
      <Icon name="trash" size={12} />
    </button>
  </div>
</div>
