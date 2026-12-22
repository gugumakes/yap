import { onMount, tick } from 'svelte';

// Components can be destroyed between capture and restore. Only keep their data
// in the history entry, and deliver it to the newly mounted instance by name.
export class ViewSnapshots {
  private mounted = new Map<
    string,
    { capture: () => unknown; restore: (value: unknown) => void }
  >();
  private pending = new Map<string, unknown>();

  track<T>(name: string, capture: () => T, restore: (value: T) => void) {
    onMount(() => {
      const entry = { capture, restore: (value: unknown) => restore(value as T) };
      this.mounted.set(name, entry);
      this.apply(name);
      return () => {
        if (this.mounted.get(name) === entry) this.mounted.delete(name);
      };
    });
  }

  private apply(name: string) {
    const entry = this.mounted.get(name);
    if (!entry || !this.pending.has(name)) return;
    const data = this.pending.get(name);
    this.pending.delete(name);
    entry.restore(data);
  }

  capture() {
    this.pending.clear();
    return new Map([...this.mounted].map(([key, entry]) => [key, entry.capture()]));
  }

  restore(data: Map<string, unknown>) {
    this.pending = data;
    for (const name of data.keys()) this.apply(name);
  }
}

export async function restoreScroll(el: HTMLElement | null, top: number, left = 0) {
  await tick();
  if (!el?.isConnected) return;
  el.scrollTop = top;
  el.scrollLeft = left;
  el.dispatchEvent(new Event('scroll'));
}
