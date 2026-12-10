import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  shift,
  size,
  type Middleware,
  type Placement,
} from '@floating-ui/dom';
import type { ActionReturn } from 'svelte/action';

export interface FloatingOptions {
  /** Anchor element the floating surface is positioned relative to. */
  reference: HTMLElement | null | undefined;
  /** Preferred placement (default: 'bottom-start'). */
  placement?: Placement;
  /** Gap in px between reference and floating element (default: 4). */
  offset?: number;
  /** Viewport edge padding in px for flip/shift/size (default: 8). */
  padding?: number;
  /** Width matching mode against the reference element. */
  matchWidth?: 'none' | 'min' | 'exact';
  /** Upper bound for floating width in px when matchWidth is 'min' (default: 448). */
  maxWidth?: number;
  /** Upper bound for floating height in px, clamped to available viewport space. */
  maxHeight?: number;
  /** Portal into document.body to escape overflow/stacking contexts (default: true). */
  portal?: boolean;
  /** Optional dismiss handler triggered on outside mousedown or Escape key. */
  onDismiss?: () => void;
}

/**
 * Svelte action that portals an overlay to `document.body` and positions it with
 * `@floating-ui/dom` (`fixed` strategy, `offset`, `flip`, `shift`, `size`, and `autoUpdate`).
 */
export function portalFloating(
  node: HTMLElement,
  initialOptions: FloatingOptions,
): ActionReturn<FloatingOptions> {
  let options = initialOptions;
  let cleanupAutoUpdate: (() => void) | null = null;
  let cleanupDismiss: (() => void) | null = null;
  let destroyed = false;
  let runId = 0;

  const shouldPortal = () => options.portal !== false;

  if (shouldPortal() && typeof document !== 'undefined' && node.parentNode !== document.body) {
    document.body.appendChild(node);
  }

  node.style.position = 'fixed';
  node.style.top = '0px';
  node.style.left = '0px';

  function buildMiddleware(opts: FloatingOptions): Middleware[] {
    const padding = opts.padding ?? 8;
    const matchWidth = opts.matchWidth ?? 'none';
    const maxWidthCap = opts.maxWidth ?? 448;
    const maxHeightCap = opts.maxHeight;

    const list: Middleware[] = [offset(opts.offset ?? 4), flip({ padding }), shift({ padding })];

    if (matchWidth !== 'none' || maxHeightCap !== undefined) {
      list.push(
        size({
          padding,
          apply({ rects, availableWidth, availableHeight, elements }) {
            const floating = elements.floating;
            if (matchWidth === 'exact' && rects.reference.width > 0) {
              floating.style.width = `${Math.round(rects.reference.width)}px`;
            } else if (matchWidth === 'min') {
              if (rects.reference.width > 0) {
                floating.style.minWidth = `${Math.round(rects.reference.width)}px`;
              }
              const boundedWidth =
                availableWidth > 0
                  ? Math.min(maxWidthCap, Math.max(160, Math.floor(availableWidth)))
                  : maxWidthCap;
              floating.style.maxWidth = `${boundedWidth}px`;
            }

            if (maxHeightCap !== undefined) {
              const boundedHeight =
                availableHeight > 0
                  ? Math.min(maxHeightCap, Math.max(96, Math.floor(availableHeight)))
                  : maxHeightCap;
              floating.style.maxHeight = `${boundedHeight}px`;
            }
          },
        }),
      );
    }

    return list;
  }

  function updatePosition() {
    const ref = options.reference;
    if (destroyed || !ref || !ref.isConnected || !node.isConnected) return;

    const seq = ++runId;
    void computePosition(ref, node, {
      strategy: 'fixed',
      placement: options.placement ?? 'bottom-start',
      middleware: buildMiddleware(options),
    })
      .then(({ x, y }) => {
        if (destroyed || seq !== runId) return;
        node.style.left = `${Math.round(x)}px`;
        node.style.top = `${Math.round(y)}px`;
      })
      .catch(() => {
        // Ignore teardown races if reference/node disconnected mid-measurement
      });
  }

  function bindAutoUpdate() {
    cleanupAutoUpdate?.();
    cleanupAutoUpdate = null;

    const ref = options.reference;
    if (destroyed || !ref) return;
    cleanupAutoUpdate = autoUpdate(ref, node, updatePosition);
  }

  function bindDismiss() {
    cleanupDismiss?.();
    cleanupDismiss = null;
    if (destroyed || !options.onDismiss || typeof window === 'undefined') return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (options.reference?.contains(target) || node.contains(target)) return;
      options.onDismiss?.();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        options.onDismiss?.();
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    cleanupDismiss = () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }

  bindAutoUpdate();
  bindDismiss();

  return {
    update(nextOptions: FloatingOptions) {
      const prevRef = options.reference;
      const prevPortal = shouldPortal();
      const hadDismiss = Boolean(options.onDismiss);
      options = nextOptions;

      if (
        shouldPortal() &&
        !prevPortal &&
        typeof document !== 'undefined' &&
        node.parentNode !== document.body
      ) {
        document.body.appendChild(node);
      }

      if (nextOptions.reference !== prevRef) {
        bindAutoUpdate();
      } else {
        updatePosition();
      }
      if (Boolean(nextOptions.onDismiss) !== hadDismiss) {
        bindDismiss();
      }
    },
    destroy() {
      destroyed = true;
      runId++;
      cleanupAutoUpdate?.();
      cleanupAutoUpdate = null;
      cleanupDismiss?.();
      cleanupDismiss = null;
      if (node.parentNode === document.body) {
        node.remove();
      }
    },
  };
}
