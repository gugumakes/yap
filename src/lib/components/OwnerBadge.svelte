<script lang="ts">
  import type { PostingAccountDisplay } from '../ledger/account';

  let {
    info,
    size = 'md',
    showTrading = false,
    tradingOverride = false,
    emptyPlaceholder = 'blank',
    testAttr = 'none',
    title = undefined,
  }: {
    info: PostingAccountDisplay | null;
    size?: 'sm' | 'md' | 'lg';
    showTrading?: boolean;
    tradingOverride?: boolean;
    emptyPlaceholder?: 'none' | 'blank' | 'dot';
    testAttr?: 'none' | 'register' | 'form';
    title?: string;
  } = $props();

  const resolvedTitle = $derived(
    title ?? (info?.owner ? `${info.owner} · ${info.fullName}` : (info?.fullName ?? '')),
  );

  const boxClass = $derived(
    size === 'sm' ? 'h-4 w-4' : size === 'lg' ? 'h-5 w-5' : 'h-[18px] w-[18px]',
  );
  const emojiTextClass = $derived(
    size === 'sm' ? 'text-[12px]' : size === 'lg' ? 'text-[15px]' : 'text-[13.5px]',
  );
  const fallbackTextClass = $derived(size === 'sm' ? 'text-[8.5px]' : 'text-[9.5px]');
</script>

{#if info?.ownerEmoji}
  <span
    data-owner-emoji={testAttr === 'register' ? info.owner : undefined}
    data-form-owner-emoji={testAttr === 'form' ? info.owner : undefined}
    class="inline-flex shrink-0 select-none items-center justify-center leading-none {boxClass} {emojiTextClass}"
    title={resolvedTitle}
  >
    {info.ownerEmoji}
  </span>
{:else if info?.ownerFallback}
  <span
    data-owner-fallback={testAttr === 'register' ? info.owner : undefined}
    class="inline-flex shrink-0 select-none items-center justify-center rounded-[2px] bg-surface-subtle font-mono font-bold text-ink-secondary {boxClass} {fallbackTextClass}"
    title={resolvedTitle}
  >
    {info.ownerFallback}
  </span>
{:else if showTrading && (info?.isTrading || tradingOverride)}
  <span
    class="inline-flex shrink-0 items-center justify-center text-[10px] text-exchange {boxClass}"
    title={info?.fullName}
  >
    ⇄
  </span>
{:else if emptyPlaceholder === 'dot'}
  <span
    class="inline-flex shrink-0 items-center justify-center font-mono text-[10px] text-ink-muted/35 {boxClass}"
  >
    ·
  </span>
{:else if emptyPlaceholder === 'blank'}
  <span class="inline-block shrink-0 {boxClass}"></span>
{/if}
