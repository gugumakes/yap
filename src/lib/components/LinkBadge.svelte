<script lang="ts">
  import { classifyPostingLink, formatPostingLinkLabel, getLinkVisualMeta } from '../ledger/links';
  import Icon from './Icon.svelte';

  let {
    link,
    active = false,
    size = 'sm',
    removable = false,
    dataPostingLink = false,
    testId = undefined,
    title = undefined,
    onclick,
  }: {
    link: string;
    active?: boolean;
    size?: 'xs' | 'sm' | 'md';
    removable?: boolean;
    dataPostingLink?: boolean;
    testId?: string;
    title?: string;
    onclick?: (e: MouseEvent) => void;
  } = $props();

  const kind = $derived(classifyPostingLink(link));
  const meta = $derived(getLinkVisualMeta(kind, active));
  const label = $derived(formatPostingLinkLabel(link));

  const sizeClass = $derived(
    size === 'xs'
      ? 'gap-0.5 rounded-[2px] px-1 py-0 text-[8.5px] leading-[1.35]'
      : size === 'md'
        ? 'gap-1 rounded-[4px] px-2 py-1 text-[11px]'
        : 'gap-0.5 rounded-[2px] px-1 text-[9px]',
  );
  const iconSize = $derived(size === 'md' ? 11 : size === 'xs' ? 8.5 : 8.5);
</script>

{#if onclick}
  <button
    type="button"
    data-testid={testId}
    data-posting-link={dataPostingLink ? link : undefined}
    {onclick}
    title={title ?? `Filter linked group: ^${link}`}
    class="num inline-flex shrink-0 items-center border font-semibold transition-colors {sizeClass} {meta.badgeClass}"
  >
    <Icon name={meta.icon} size={iconSize} />
    <span>{label}</span>
    {#if removable}
      <Icon name="x" size={iconSize} />
    {/if}
  </button>
{:else}
  <span
    data-testid={testId}
    title={title ?? `^${link}`}
    class="num inline-flex shrink-0 items-center border font-semibold {sizeClass} {meta.badgeClass}"
  >
    <Icon name={meta.icon} size={iconSize} />
    <span>{label}</span>
  </span>
{/if}
