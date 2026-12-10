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
      ? 'gap-0.5 rounded-[1.5px] px-1 py-0 text-[9.5px] leading-[1.3]'
      : size === 'md'
        ? 'h-[26px] gap-1 rounded-[1.5px] px-2 text-[10.5px]'
        : 'gap-0.5 rounded-[1.5px] px-1 py-[1px] text-[9.5px]',
  );
  const iconSize = $derived(size === 'md' ? 11 : 9);
</script>

{#if onclick}
  <button
    type="button"
    data-testid={testId}
    data-posting-link={dataPostingLink ? link : undefined}
    {onclick}
    title={title ?? `Filter linked group: ^${link}`}
    class="num inline-flex shrink-0 items-center border border-dashed font-bold {sizeClass} {meta.badgeClass}"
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
    class="num inline-flex shrink-0 items-center border border-dashed font-bold {sizeClass} {meta.badgeClass}"
  >
    <Icon name={meta.icon} size={iconSize} />
    <span>{label}</span>
  </span>
{/if}
