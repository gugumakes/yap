/**
 * Keyboard shortcut helpers with CJK IME composition safety and macOS/Win-Linux parity.
 */

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return true;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function hasPrimaryMod(e: KeyboardEvent): boolean {
  return e.metaKey || e.ctrlKey;
}

export function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export const DOUBLE_ESC_WINDOW_MS = 450;

export function modKeyLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl';
}
