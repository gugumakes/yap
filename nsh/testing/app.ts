import { open, type OpenOptions } from 'nsh/test';
import { mockLedgerModule } from './mockBridge';

type DemoOptions = Pick<
  OpenOptions,
  'width' | 'height' | 'locale' | 'storage' | 'reducedMotion'
> & {
  date?: string;
  bridge?: ReturnType<typeof mockLedgerModule>;
  folder?: string | null;
  entry?: string;
};

// Use a fresh ledger and a fixed cutoff for each headless app VM.
export async function openDemo({
  date = '2026-12-20',
  bridge = mockLedgerModule(),
  entry = '../App.tsx',
  folder,
  ...options
}: DemoOptions = {}) {
  const app = await open(entry, {
    width: 1360,
    height: 860,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date(date + 'T12:00:00Z') },
    modules: {
      'yap-native': bridge,
      ...(folder === undefined ? {} : { 'nsh/desktop': { 'FileDialog.openFolder': () => folder } }),
    },
    ...options,
  });
  // The navigation shell mounts before the first usable ledger snapshot.
  await app.waitFor('id:dashboard-total');
  return app;
}
