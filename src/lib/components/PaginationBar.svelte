<script module lang="ts">
  export type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

  export function buildPageTokens(current: number, total: number): PageToken[] {
    if (total <= 1) return [];
    if (total <= 7) {
      return Array.from({ length: total }, (_, i) => i);
    }
    const tokens: PageToken[] = [0];
    const start = Math.max(1, current - 1);
    const end = Math.min(total - 2, current + 1);
    if (start > 1) tokens.push('ellipsis-left');
    for (let p = start; p <= end; p++) tokens.push(p);
    if (end < total - 2) tokens.push('ellipsis-right');
    tokens.push(total - 1);
    return tokens;
  }
</script>

<script lang="ts">
  import Icon from './Icon.svelte';

  let {
    page,
    totalPages,
    pageStart,
    pageEnd,
    totalCount,
    pageSize = 1000,
    variant = 'full',
    ariaLabel = 'Register pages',
    onPageChange,
  }: {
    page: number;
    totalPages: number;
    pageStart: number;
    pageEnd: number;
    totalCount: number;
    pageSize?: number;
    variant?: 'full' | 'compact';
    ariaLabel?: string;
    onPageChange: (nextPage: number) => void;
  } = $props();

  const tokens = $derived(buildPageTokens(page, totalPages));
</script>

{#if variant === 'compact'}
  <nav class="flex items-center gap-1" aria-label={ariaLabel}>
    <span class="num mr-1 text-[10.5px] text-ink-muted">
      {pageStart + 1}–{pageEnd} / {totalCount}
    </span>
    <button
      type="button"
      disabled={page <= 0}
      onclick={() => onPageChange(page - 1)}
      class="rounded-[3px] border border-border bg-surface px-1.5 py-0.5 text-[10.5px] hover:border-border-strong disabled:opacity-40"
    >
      Prev
    </button>
    {#each tokens as token (token)}
      {#if token === 'ellipsis-left' || token === 'ellipsis-right'}
        <span class="px-1 text-ink-muted">…</span>
      {:else}
        <button
          type="button"
          onclick={() => onPageChange(token)}
          aria-current={page === token ? 'page' : undefined}
          class="num min-w-[22px] rounded-[3px] border px-1 py-0.5 text-center text-[10.5px] {page ===
          token
            ? 'border-ink bg-ink font-semibold text-surface'
            : 'border-border bg-surface text-ink-secondary hover:border-border-strong'}"
        >
          {token + 1}
        </button>
      {/if}
    {/each}
    <button
      type="button"
      disabled={page >= totalPages - 1}
      onclick={() => onPageChange(page + 1)}
      class="rounded-[3px] border border-border bg-surface px-1.5 py-0.5 text-[10.5px] hover:border-border-strong disabled:opacity-40"
    >
      Next
    </button>
  </nav>
{:else}
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/75 px-4 py-1.5 text-[11px] text-ink-secondary"
    data-testid="register-pagination-bar"
  >
    <div class="flex items-center gap-2">
      <span class="num font-medium text-ink">
        {pageStart + 1}–{pageEnd}
      </span>
      <span class="num text-ink-muted">
        of {totalCount} entries ({pageSize}/page)
      </span>
    </div>

    <nav class="flex items-center gap-1" aria-label={ariaLabel}>
      <button
        type="button"
        disabled={page <= 0}
        onclick={() => onPageChange(page - 1)}
        class="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-40"
      >
        <Icon name="chevron-left" size={12} />
        <span>Prev</span>
      </button>

      {#each tokens as token (token)}
        {#if token === 'ellipsis-left' || token === 'ellipsis-right'}
          <span class="px-1 text-ink-muted">…</span>
        {:else}
          <button
            type="button"
            onclick={() => onPageChange(token)}
            aria-current={page === token ? 'page' : undefined}
            class="num min-w-[24px] rounded-[3px] border px-1.5 py-0.5 text-center text-[11px] font-medium transition-colors {page ===
            token
              ? 'border-ink bg-ink font-semibold text-surface'
              : 'border-border bg-surface text-ink-secondary hover:border-border-strong hover:text-ink'}"
          >
            {token + 1}
          </button>
        {/if}
      {/each}

      <button
        type="button"
        disabled={page >= totalPages - 1}
        onclick={() => onPageChange(page + 1)}
        class="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-40"
      >
        <span>Next</span>
        <Icon name="chevron-right" size={12} />
      </button>
    </nav>
  </div>
{/if}
