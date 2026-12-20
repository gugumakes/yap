<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import TagTokenInput from '../../lib/components/TagTokenInput.svelte';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { parsePostingAccountDisplay, rootDotClass } from '../../lib/ledger/account';
  import type { PostingFieldKey } from '../../lib/ledger/autoBalance';
  import { amountToneClass, parseCsvTags, type DraftPosting } from './txFormModel';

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

  const parsedRowTags = $derived(parseCsvTags(row.tagsInput));
  const hasCollapsedSummary = $derived(
    !isActive &&
      (Boolean(row.payee.trim()) ||
        parsedRowTags.length > 0 ||
        Boolean(row.memo.trim()) ||
        row.links.length > 0),
  );
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  onfocusin={onFocusIn}
  onkeydown={onRowKeyDown}
  data-form-posting-row={idx + 1}
  data-row-expanded={isActive ? 'true' : 'false'}
  class="flex flex-col px-3 py-2 {isActive ? 'bg-accent-soft/45' : 'bg-slip hover:bg-paper/65'}"
>
  <!-- Tier 1 (Always Visible): 5px Ink Dot + Optional Owner Emoji + Account Combobox + Amount & CCY -->
  <div class="flex min-w-0 items-center gap-1.5">
    <span
      class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(accInfo?.rootType ?? null)}"
      title={accInfo ? t(accInfo.rootType) : t('Account')}
    ></span>

    {#if hasOwnerColumn}
      <OwnerBadge
        info={accInfo}
        size="sm"
        showTrading={true}
        emptyPlaceholder="dot"
        testAttr="form"
      />
    {/if}

    <div class="min-w-0 flex-1">
      <FuzzyCombobox
        bind:value={row.account}
        bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'account')]}
        items={accountItems}
        placeholder={t('Account (e.g. Assets:Bank:CMB)')}
        ariaLabel={t('Posting {0} account', idx + 1)}
        inputClass="!rounded-[1.5px] !border-transparent !bg-transparent !px-1.5 !py-0.5 !text-body hover:!border-border focus:!border-accent focus:!bg-slip"
        openOnFocus={false}
        stopEscapePropagation={false}
        onSelect={onAccountSelected}
        onInput={onAccountInput}
        onKeyDown={onRowKeyDown}
      />
    </div>

    <!-- Right Money Box: [ Ink Amount | CCY ] -->
    <div
      class="flex h-[30px] shrink-0 items-center overflow-hidden rounded-[1.5px] border border-border bg-paper/60 focus-within:border-accent focus-within:bg-slip"
    >
      <input
        bind:this={rowFieldEls[fieldRefKey(row.uid, 'amount')]}
        type="text"
        bind:value={row.amount}
        onkeydown={onAmountKeyDown}
        placeholder="0.00"
        aria-label={t('Posting {0} amount', idx + 1)}
        class="ink-display-input num w-[104px] border-0 bg-transparent px-1.5 text-right text-section placeholder:font-normal placeholder:text-ink-muted/45 focus:outline-none {amountToneClass(
          row.amount,
        )}"
      />
      <div class="h-full w-[46px] border-l border-border bg-surface-subtle/75">
        <FuzzyCombobox
          bind:value={row.currency}
          bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'currency')]}
          items={currencyItems}
          placeholder={defaultCcy}
          ariaLabel={t('Posting {0} currency', idx + 1)}
          inputClass="num h-[28px] !rounded-none !border-0 !bg-transparent !px-0.5 !py-0 text-center !text-caption !font-bold uppercase tracking-[0.06em] !text-ink-muted focus:!bg-slip focus:!text-ink"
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
  </div>

  <!-- Arithmetic Expression Sum Preview (always mounted when +/- expression present) -->
  {#if expressionPreview}
    <div class="mt-0.5 flex items-center justify-end gap-1.5 pr-1 text-note">
      {#if isActive}
        <span class="num truncate text-ink-muted">{row.amount.trim()}</span>
      {/if}
      <span data-testid="posting-expr-sum-{idx + 1}" class="num font-bold text-warning">
        = {expressionPreview}
      </span>
    </div>
  {/if}

  <!-- Non-focused Compact Summary Line (only when secondary fields have content) -->
  {#if hasCollapsedSummary}
    <div
      data-testid="posting-collapsed-summary-{idx + 1}"
      class="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 pl-3 text-note leading-[1.35] text-ink-muted"
    >
      {#if row.payee.trim()}
        <span class="truncate text-ink-secondary">@{row.payee.trim()}</span>
      {/if}
      {#each parsedRowTags as tag (tag)}
        <span class="num rounded-[1.5px] bg-surface-subtle px-1 text-caption">#{tag}</span>
      {/each}
      {#each row.links as link (link)}
        <LinkBadge {link} size="xs" />
      {/each}
      {#if row.memo.trim()}
        <span class="truncate">{row.memo.trim()}</span>
      {/if}
    </div>
  {/if}

  <!-- Tier 2 (Progressive CSS Grid Disclosure: all inputs permanently stay in DOM for keyboard & focus navigation!) -->
  <div
    class="grid transition-[grid-template-rows,opacity] duration-160 ease-[cubic-bezier(0.16,1,0.3,1)] {isActive
      ? 'mt-1.5 grid-rows-[1fr] opacity-100'
      : 'grid-rows-[0fr] opacity-0'}"
  >
    <div class="min-h-0 overflow-hidden">
      <div class="flex flex-col gap-1.5 pl-3">
        <div class="grid grid-cols-2 gap-1.5">
          <div
            class="flex min-w-0 items-center gap-0.5 rounded-[1.5px] border border-border bg-paper/55 px-1.5 py-0.5 focus-within:border-accent focus-within:bg-slip"
          >
            <span class="shrink-0 select-none font-mono text-caption text-ink-muted">@</span>
            <FuzzyCombobox
              bind:value={row.payee}
              bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'payee')]}
              items={payeeItems}
              placeholder={t('Payee')}
              ariaLabel={t('Posting {0} payee', idx + 1)}
              inputClass="!border-0 !bg-transparent !p-0 !text-note !text-ink"
              openOnFocus={false}
              stopEscapePropagation={false}
              onKeyDown={onRowKeyDown}
            />
          </div>

          <div
            class="flex min-w-0 items-center gap-0.5 rounded-[1.5px] border border-border bg-paper/55 px-1.5 py-0.5 focus-within:border-accent focus-within:bg-slip"
          >
            <TagTokenInput
              bind:value={row.tagsInput}
              bind:inputEl={rowFieldEls[fieldRefKey(row.uid, 'tagsInput')]}
              items={tagItems}
              placeholder={t('#tags (comma sep)')}
              inputClass="!border-0 !bg-transparent !p-0 !text-note !text-ink"
              openOnFocus={false}
              stopEscapePropagation={false}
              onKeyDown={onRowKeyDown}
            />
          </div>
        </div>

        <div class="flex min-w-0 items-center gap-1.5">
          <input
            bind:this={rowFieldEls[fieldRefKey(row.uid, 'memo')]}
            type="text"
            bind:value={row.memo}
            placeholder={t('Posting memo...')}
            aria-label={t('Posting {0} memo', idx + 1)}
            class="min-w-0 flex-1 rounded-[1.5px] border border-border bg-paper/55 px-1.5 py-0.5 text-note text-ink placeholder:text-ink-muted/60 focus:border-accent focus:bg-slip focus:outline-none"
          />

          {#each row.links as link (link)}
            <LinkBadge {link} size="xs" />
          {/each}

          <div class="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onclick={onAutoBalance}
              class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
              title={t('Auto-balance this row (=)')}
            >
              =
            </button>
            <button
              type="button"
              onclick={onDuplicate}
              class="rounded-[1.5px] border border-border bg-paper p-1 text-ink-muted hover:border-border-strong hover:text-ink"
              title={t('Duplicate row ({0}D)', mod)}
              aria-label={t('Duplicate row {0}', idx + 1)}
            >
              <Icon name="copy" size={11} />
            </button>
            <button
              type="button"
              onclick={onRemove}
              disabled={!canRemove}
              class="rounded-[1.5px] border border-border bg-paper p-1 text-ink-muted hover:border-negative/50 hover:text-negative disabled:opacity-30"
              title={t('Remove row')}
              aria-label={t('Remove row {0}', idx + 1)}
            >
              <Icon name="trash" size={11} />
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
