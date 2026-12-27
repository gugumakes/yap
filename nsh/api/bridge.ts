import type { GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceHealthDto } from './types';

export type WorkspaceStatus = WorkspaceHealthDto;
export type AppEvent =
  | { type: 'snapshotPublished'; payload: SnapshotPublishedEvent }
  | { type: 'validityChanged'; payload: WorkspaceStatus }
  | { type: 'gitBackupStatusChanged'; payload: GitBackupStatusDto };

/** JSON results are bare DTOs (null for unit). Failures throw or reject. */
export interface NativeBridgeModule {
  init(dataDir?: string | null, configDir?: string | null): void;
  callSync(command: string, argsJson: string): string;
  callAsync(command: string, argsJson: string): Promise<string>;
  switchWorkspace(path: string): Promise<boolean>;
  takeRestoreWarning(): string | null;
  subscribe(listener: (eventJson: string) => void): number;
  unsubscribe(id: number): void;
}

// The test entry installs its bridge before mounting. The mixed app will
// supply LedgerBridge from yap-native here without importing test fixtures.
let defaultBridge: NativeBridgeModule | undefined;

export function setDefaultBridge(bridge: NativeBridgeModule) {
  defaultBridge = bridge;
}

export function getDefaultBridge(): NativeBridgeModule {
  if (!defaultBridge) throw new Error('Native ledger bridge is not installed');
  return defaultBridge;
}
