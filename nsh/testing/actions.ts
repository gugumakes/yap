import { expect, type App } from 'nsh/test';

// Wait for a specific observable result after navigation or a shortcut.
// Keep each wait in order, as selectors may appear in successive frames.
export async function pressAndWait(
  app: App,
  target: string | string[],
  ...results: (string | { gone: string })[]
) {
  if (Array.isArray(target)) await pressAll(app, ...target);
  else await app.press(target);
  for (const result of results) {
    if (typeof result === 'string') await app.waitFor(result);
    else await app.waitFor(result.gone, { state: 'gone' });
  }
}

export async function keyAndWait(app: App, key: string, result: string) {
  await app.keyboard.press(key);
  await app.waitFor(result);
}

export async function pressAll(app: App, ...targets: string[]) {
  for (const target of targets) await app.press(target);
}

export async function replaceInput(app: App, field: string, value: string) {
  await app.clear(field);
  await app.type(field, value);
}

export async function expectStale(write: Promise<unknown>) {
  await expect(write).rejects.toThrow('STALE_SNAPSHOT');
}
