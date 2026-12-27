import type { LedgerBridgeModule } from 'yap-native';
import type { GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceHealthDto } from './types';

export type AppEvent =
  | { type: 'snapshotPublished'; payload: SnapshotPublishedEvent }
  | { type: 'validityChanged'; payload: WorkspaceHealthDto }
  | { type: 'gitBackupStatusChanged'; payload: GitBackupStatusDto };

export type NativeBridgeModule = Omit<LedgerBridgeModule, 'openAt' | 'reset'>;
