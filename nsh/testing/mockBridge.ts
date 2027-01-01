import { afterEach, beforeEach } from 'nsh/test';
import process from 'process';
import * as native from 'yap-native';
import {
  createNativeLedgerClient,
  type TypedNativeModules,
  type LedgerApi,
  type NativeClientOptions,
} from '../api/nativeClient';
import { copyFixture } from './fixture';
import { destroyStores } from './stores';
export { testStore } from './stores';

function buildInitialGitBackup(): native.GitBackupStatus {
  return {
    statusVersion: 1,
    phase: 'disabled',
    mutationsLocked: false,
    settings: {
      enabled: false,
      autoCommitDebounceSeconds: 30,
      autoSyncIntervalMinutes: 10,
    },
    gitAvailable: true,
    gitVersion: 'git version 2.47.0 (Demo)',
    repoInitialized: false,
    nestedInParentRepo: false,
    parentRepoRoot: null,
    branch: null,
    remoteName: null,
    remoteUrl: null,
    upstreamRef: null,
    identityConfigured: true,
    userName: 'Demo User',
    userEmail: 'demo@yap.local',
    hasUncommittedChanges: false,
    ahead: 0,
    behind: 0,
    lastCommitAt: null,
    lastSyncAt: null,
    lastError: null,
    lastBackupBranch: null,
    divergence: null,
  };
}

// Each test runs against a new copy of the sample ledger, using the
// native register, analytics, mutation, undo and budget implementations.
let initial: string;

async function freshLedger() {
  const root = process.env.YAP_TEST_DIR;
  if (!root) throw Error('Run via bun run test:nsh to use a private workspace');
  const dir = root + '-sample-' + crypto.randomUUID();
  await copyFixture(root + '-sample', dir + '/ledger');
  return dir;
}

beforeEach(async () => {
  initial = await freshLedger();
});
afterEach(() => {
  destroyStores();
  native.Workspace.reset();
});

export function createMockTypedModules(): TypedNativeModules {
  // Picker paths are only labels. Even the explicit openAt overload is
  // restricted to copies under the test launcher's temporary directory.
  let path = '/tmp/personal-ledger';
  let locked = false;
  function open(name: string, dir: string) {
    native.Workspace.openAt(dir + '/ledger', 'CNY', dir + '/prefs.json');
    path = name;
    locked = name.endsWith('/locked');
  }
  open(path, initial);
  const listeners = new Map<number, (event: native.WorkspaceAppEvent) => void>();
  let nextId = 0;
  function publish(event: native.WorkspaceAppEvent) {
    for (const listener of listeners.values()) listener(event);
  }
  // Store tests need synchronous, ordered notifications. Only publish
  // committed changes. The native watcher is covered separately.
  function observe<M extends object>(module: M): M {
    const methods = Object.entries(module).map(([name, call]) => [
      name,
      (...args: unknown[]) => {
        if (!listeners.size) return call(...args);
        const version = native.Workspace.getSnapshotVersion();
        const result = call(...args);
        const snapshotVersion = native.Workspace.getSnapshotVersion();
        if (version !== snapshotVersion)
          publish({ type: 'snapshotPublished', payload: { snapshotVersion } });
        return result;
      },
    ]);
    return Object.fromEntries(methods);
  }
  function read() {
    const summary = native.Workspace.getSummary();
    if (locked)
      summary.health = { ...summary.health, isValid: false, mutationsLocked: true, usingLkg: true };
    return { ...summary, workspacePath: path };
  }
  function reload() {
    locked = false;
    native.Workspace.reload();
    const summary = read();
    publish({ type: 'validityChanged', payload: summary.health });
    publish({ type: 'snapshotPublished', payload: { snapshotVersion: summary.snapshotVersion } });
    return summary;
  }
  async function switchOutcome(name?: string | null): Promise<native.WorkspaceSwitchOutcome> {
    if (name == null) return 'cancelled';
    if (!name.trim()) throw Error('workspace path cannot be empty');
    if (name === path) return 'same_root';
    open(name, await freshLedger());
    git = buildInitialGitBackup();
    return 'switched';
  }

  // Never contact real remotes, open OS windows or fetch quotes.
  let git = buildInitialGitBackup();
  function update(patch: Partial<native.GitBackupStatus>) {
    git = { ...git, ...patch, statusVersion: git.statusVersion + 1 };
    publish({ type: 'gitBackupStatusChanged', payload: git });
    return git;
  }
  const getStatus = async () => git;
  return {
    Workspace: {
      ...native.Workspace,
      init() {},
      openAt: (name) => open(name, initial),
      reset() {
        listeners.clear();
      },
      takeRestoreWarning: () => null,
      getSummary: read,
      getHealth: () => read().health,
      getWritable: () => !locked && native.Workspace.getWritable(),
      getGitBackupStatus: getStatus,
      reload,
      switchOutcome,
      openInFolder() {},
      openInTerminal() {},
      subscribe(listener) {
        listeners.set(++nextId, listener);
        return nextId;
      },
      unsubscribe(id) {
        listeners.delete(id);
      },
    },
    Register: { ...native.Register },
    Dashboard: { ...native.Dashboard },
    Catalog: observe(native.Catalog),
    Analytics: { ...native.Analytics },
    Transactions: observe(native.Transactions),
    History: observe(native.History),
    Budgets: observe(native.Budgets),
    Projects: observe(native.Projects),
    GitBackup: {
      getStatus,
      init: async () =>
        update({
          repoInitialized: true,
          branch: 'main',
          settings: { ...git.settings, enabled: true },
          phase: 'local-only',
          hasUncommittedChanges: true,
        }),
      updateSettings: async (settings) => update({ settings }),
      syncNow: async () => update({ hasUncommittedChanges: false }),
      resolveConflict: async () =>
        update({ divergence: null, mutationsLocked: false, phase: 'idle' }),
    },
    FX: {
      syncLatestRates: async () => {
        const summary = reload();
        return {
          summary,
          snapshotVersion: summary.snapshotVersion,
          date: '2026-12-20',
          displayCurrency: summary.displayCurrency,
          priceFile: 'prices/2026.toml',
          provider: 'Demo',
          syncedCount: 1,
          missingCurrencies: [],
          rates: [{ currency: 'USD', rate: '7.2450', source: 'Demo' }],
        };
      },
    },
  };
}

export function createMockLedgerApi(
  modules = createMockTypedModules(),
  options: Pick<NativeClientOptions, 'pickFolder' | 'showAlert'> = {},
): LedgerApi {
  return createNativeLedgerClient({ ...options, modules });
}

// App VMs use dotted module keys. Derive the method signatures from the
// native modules so a renamed operation cannot leave a stale mock behind.
type ModuleName = keyof TypedNativeModules;
type FlatModule = {
  [M in ModuleName as `${M}.${keyof TypedNativeModules[M] & string}`]: never;
};
type Methods = {
  [K in keyof FlatModule]: K extends `${infer M extends ModuleName}.${infer F}`
    ? TypedNativeModules[M][F & keyof TypedNativeModules[M]]
    : never;
};

export function mockLedgerModule(modules = createMockTypedModules()) {
  const methods = Object.fromEntries(
    Object.entries(modules).flatMap(([module, members]) =>
      Object.entries(members).map(([key, fn]) => [`${module}.${key}`, fn]),
    ),
  ) as Methods;
  // The NSH test VM cannot forward callbacks. The in-process tests still
  // use the typed event emitter. VM startup hooks are synchronous.
  return {
    ...methods,
    'Workspace.init': null,
    'Workspace.takeRestoreWarning': null,
    'Workspace.subscribe': 1,
    'Workspace.unsubscribe': null,
  };
}
