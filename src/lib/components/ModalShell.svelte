<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { hasPrimaryMod, isComposing } from '../shortcuts';

  let {
    ariaLabel,
    testId = undefined,
    maxWidthClass = 'max-w-3xl',
    zIndexClass = 'z-50',
    backdropClass = 'items-center justify-center p-4',
    dialogClass = 'flex max-h-[90vh] flex-col rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-xl outline-none',
    suspendShortcuts = false,
    closeOnEscape = true,
    focusDialogOnMount = false,
    dialogEl = $bindable<HTMLDivElement | null>(null),
    onClose,
    onSubmit,
    onDialogKeyDown,
    onDialogFocusIn,
    children,
  }: {
    ariaLabel: string;
    testId?: string;
    maxWidthClass?: string;
    zIndexClass?: string;
    backdropClass?: string;
    dialogClass?: string;
    suspendShortcuts?: boolean;
    closeOnEscape?: boolean;
    focusDialogOnMount?: boolean;
    dialogEl?: HTMLDivElement | null;
    onClose: () => void;
    onSubmit?: (e: KeyboardEvent) => void;
    onDialogKeyDown?: (e: KeyboardEvent) => void;
    onDialogFocusIn?: (e: FocusEvent) => void;
    children: Snippet;
  } = $props();

  onMount(() => {
    if (focusDialogOnMount) {
      dialogEl?.focus({ preventScroll: true });
    }
  });

  function handleWindowKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || suspendShortcuts) return;
    if (closeOnEscape && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (onSubmit && hasPrimaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      onSubmit(e);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeyDown} />

<div
  class="fixed inset-0 flex bg-black/40 {zIndexClass} {backdropClass}"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div
    bind:this={dialogEl}
    data-testid={testId}
    class="w-full overflow-hidden overscroll-contain {maxWidthClass} {dialogClass}"
    onkeydown={onDialogKeyDown}
    onfocusin={onDialogFocusIn}
    role="dialog"
    aria-modal="true"
    aria-label={ariaLabel}
    tabindex="-1"
  >
    {@render children()}
  </div>
</div>
