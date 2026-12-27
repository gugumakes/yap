import type { LedgerBridgeModule, WorkspaceSwitchOutcome } from 'yap-native';
import type { GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceHealthDto } from './types';

export type { WorkspaceSwitchOutcome };

export type AppEvent =
  | { type: 'snapshotPublished'; payload: SnapshotPublishedEvent }
  | { type: 'validityChanged'; payload: WorkspaceHealthDto }
  | { type: 'gitBackupStatusChanged'; payload: GitBackupStatusDto };

export type NativeBridgeModule = Omit<
  LedgerBridgeModule,
  'openAt' | 'reset' | 'switchWorkspaceOutcome'
> & {
  switchWorkspaceOutcome?: LedgerBridgeModule['switchWorkspaceOutcome'];
};
