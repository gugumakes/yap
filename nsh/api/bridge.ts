import type { LedgerBridgeModule, RegisterModule } from 'yap-native';
import type { GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceHealthDto } from './types';

export { Register } from 'yap-native';
export type {
  RegisterAccountStats,
  RegisterBalanceAssertion,
  RegisterCurrencyAmount,
  RegisterCurrencyStats,
  RegisterDayStats,
  RegisterFilterInput,
  RegisterModule,
  RegisterMonthNet,
  RegisterPageRequestInput,
  RegisterPageResponse,
  RegisterPayeeStats,
  RegisterPosting,
  RegisterRow,
  RegisterRowKind,
  RegisterSortDirection,
  RegisterTagFilterScope,
  RegisterTransaction,
  RegisterTxKind,
  RegisterTxStatus,
  WorkspaceSwitchOutcome,
} from 'yap-native';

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

export type NativeRegisterModule = RegisterModule;
