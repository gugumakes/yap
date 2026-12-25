<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { PostingDto } from '../../api/types';

  let {
    posting,
    transactionTags,
    last,
    amount,
    currency,
    tone,
    hasSplitColumn = false,
    selected = false,
    children,
    ...attributes
  }: HTMLAttributes<HTMLTableRowElement> & {
    posting?: PostingDto;
    transactionTags: string[];
    last: boolean;
    amount: string;
    currency?: string;
    tone?: 'positive' | 'negative';
    hasSplitColumn?: boolean;
    selected?: boolean;
    children?: Snippet;
  } = $props();
</script>

<tr
  {...attributes}
  data-statement-row="posting"
  data-selected-group={selected ? (last ? 'end' : 'middle') : undefined}
  class="text-note text-ink-secondary {selected
    ? 'bg-surface-selected'
    : 'hover:bg-surface-hover/60'}"
  class:cursor-pointer={!!attributes.onclick}
  class:border-none={!last}
>
  <td></td>
  <td class="px-2.5 align-top" class:pb-2={last}>
    <div class="ml-1 border-l-2 border-accent/30 py-1 pl-3">
      <div class="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 [overflow-wrap:anywhere]">
        {#if posting?.payee}<span class="font-medium text-ink">@{posting.payee}</span>{/if}
        {#if posting?.memo}<span>{posting.payee ? '· ' : ''}{posting.memo}</span>{/if}
        {#each posting?.tags ?? [] as tag (tag)}
          {#if !transactionTags.includes(tag)}
            <span
              class="num rounded-[2px] border border-border bg-surface px-1 text-stamp text-ink-secondary"
              >#{tag}</span
            >
          {/if}
        {/each}
      </div>
      {#if children}
        {@render children()}
      {:else if posting}
        <div class="mt-0.5 text-caption text-ink-secondary [overflow-wrap:anywhere]">
          {posting.account}
        </div>
      {/if}
    </div>
  </td>
  {#if hasSplitColumn}<td></td>{/if}
  <td></td>
  <td
    class="num whitespace-nowrap px-2.5 py-1 text-right align-top"
    class:text-positive={tone === 'positive'}
    class:text-negative={tone === 'negative'}
  >
    {amount}
    {#if currency}
      <span class="ml-0.5 text-stamp font-semibold text-ink-muted">{currency}</span>
    {/if}
  </td>
  <td colspan="2"></td>
</tr>
