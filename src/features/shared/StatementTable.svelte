<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    label,
    grid = false,
    class: className = 'min-w-[760px]',
    header,
    children,
  }: {
    label: string;
    grid?: boolean;
    class?: string;
    header: Snippet;
    children: Snippet;
  } = $props();
</script>

<table
  data-statement-table
  class="w-full table-fixed border-collapse {className}"
  role={grid ? 'grid' : undefined}
  aria-label={label}
>
  <thead
    class="sticky top-0 z-10 border-b border-border bg-surface text-left font-mono text-caption font-semibold uppercase tracking-wider text-ink-muted"
  >
    <tr>{@render header()}</tr>
  </thead>
  <tbody class="divide-y divide-border/70 text-body">
    {@render children()}
  </tbody>
</table>

<style>
  /* A transaction and its postings share a single selection outline. */
  tbody :global(tr[data-selected-group]) {
    box-shadow:
      inset 1px 0 var(--color-accent),
      inset -1px 0 var(--color-accent),
      inset 0 var(--edge, 0px) var(--color-accent);
  }
  tbody :global(tr[data-selected-group='start']) {
    --edge: 1px;
  }
  tbody :global(tr[data-selected-group='end']) {
    --edge: -1px;
  }
</style>
