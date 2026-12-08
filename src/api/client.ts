/**
 * Unified API Client for Ledger Workbench.
 *
 * Automatically detects Tauri v2 (`window.__TAURI_INTERNALS__`) and dispatches typed IPC
 * commands to `src-tauri/`. When running standalone in Vite browser, falls back cleanly
 * to `DemoLedgerBackend`.
 */

import { DemoLedgerBackend, type DemoHealthMode } from './mockBackend';
import type {
  AccountTreeNodeDto,
  AutoBalanceOutcome,
  AutoBalanceRequest,
  AutocompleteCatalogDto,
  BatchMutationResultDto,
  CreateBalanceAssertionInput,
  CreateTransactionsBatchInput,
  EntityId,
  IsoDate,
  LedgerApi,
  MutationResultDto,
  OverviewDto,
  RegisterFilter,
  RegisterFilterOptions,
  RegisterPageRequest,
  RegisterPageResponse,
  SnapshotPublishedEvent,
  SyncFxRatesResultDto,
  UndoRedoResultDto,
  UpsertTransactionInput,
  WorkspaceHealthDto,
  WorkspaceSummaryDto,
} from './types';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

export const TAURI_IPC_COMMANDS = {
  getWorkspaceSummary: 'get_workspace_summary',
  getOverview: 'get_overview',
  getAccountTree: 'get_account_tree',
  queryRegister: 'query_register',
  getRegisterFilterOptions: 'get_register_filter_options',
  getAutocompleteCatalog: 'get_autocomplete_catalog',
  upsertTransaction: 'upsert_transaction',
  createTransactionsBatch: 'create_transactions_batch',
  deleteTransaction: 'delete_transaction',
  createBalanceAssertion: 'create_balance_assertion',
  deleteBalanceAssertion: 'delete_balance_assertion',
  undoLastAction: 'undo_last_action',
  redoLastAction: 'redo_last_action',
  reloadWorkspace: 'reload_workspace',
  switchWorkspace: 'switch_workspace',
  autoBalancePostings: 'auto_balance_postings',
  syncLatestFxRates: 'sync_latest_fx_rates',
} as const;

export const TAURI_IPC_EVENTS = {
  snapshotPublished: 'ledger:snapshot-published',
  validityChanged: 'ledger:validity-changed',
} as const;

export class TauriLedgerClient implements LedgerApi {
  readonly mode = 'tauri' as const;

  private async invokeCmd<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, args);
  }

  getWorkspaceSummary(): Promise<WorkspaceSummaryDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getWorkspaceSummary);
  }

  getOverview(params?: {
    asOfDate?: IsoDate;
    month?: string;
    filter?: RegisterFilter | null;
  }): Promise<OverviewDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getOverview, {
      asOfDate: params?.asOfDate ?? null,
      month: params?.month ?? null,
      filter: params?.filter ?? null,
    });
  }

  getAccountTree(params?: {
    asOfDate?: IsoDate;
    filter?: RegisterFilter | null;
  }): Promise<AccountTreeNodeDto[]> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getAccountTree, {
      asOfDate: params?.asOfDate ?? null,
      filter: params?.filter ?? null,
    });
  }

  queryRegister(request: RegisterPageRequest): Promise<RegisterPageResponse> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.queryRegister, { request });
  }

  getRegisterFilterOptions(
    filter: RegisterFilter,
    asOfDate: IsoDate | null,
  ): Promise<RegisterFilterOptions> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getRegisterFilterOptions, { filter, asOfDate });
  }

  getAutocompleteCatalog(): Promise<AutocompleteCatalogDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.getAutocompleteCatalog);
  }

  upsertTransaction(input: UpsertTransactionInput): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.upsertTransaction, { input });
  }

  createTransactionsBatch(input: CreateTransactionsBatchInput): Promise<BatchMutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.createTransactionsBatch, { input });
  }

  deleteTransaction(id: EntityId): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.deleteTransaction, { id });
  }

  createBalanceAssertion(input: CreateBalanceAssertionInput): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.createBalanceAssertion, { input });
  }

  deleteBalanceAssertion(id: EntityId): Promise<MutationResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.deleteBalanceAssertion, { id });
  }

  undoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.undoLastAction);
  }

  redoLastAction(): Promise<UndoRedoResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.redoLastAction);
  }

  reloadWorkspace(): Promise<WorkspaceSummaryDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.reloadWorkspace);
  }

  switchWorkspace(): Promise<boolean> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.switchWorkspace);
  }

  autoBalancePostings(request: AutoBalanceRequest): Promise<AutoBalanceOutcome> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.autoBalancePostings, { request });
  }

  syncLatestFxRates(): Promise<SyncFxRatesResultDto> {
    return this.invokeCmd(TAURI_IPC_COMMANDS.syncLatestFxRates);
  }

  async subscribeEvents(handlers: {
    onSnapshotPublished?: (evt: SnapshotPublishedEvent) => void;
    onValidityChanged?: (health: WorkspaceHealthDto) => void;
  }): Promise<() => void> {
    const { listen } = await import('@tauri-apps/api/event');
    const unsubs: (() => void)[] = [];

    if (handlers.onSnapshotPublished) {
      const u = await listen<SnapshotPublishedEvent>(TAURI_IPC_EVENTS.snapshotPublished, (ev) => {
        handlers.onSnapshotPublished?.(ev.payload);
      });
      unsubs.push(u);
    }

    if (handlers.onValidityChanged) {
      const u = await listen<WorkspaceHealthDto>(TAURI_IPC_EVENTS.validityChanged, (ev) => {
        handlers.onValidityChanged?.(ev.payload);
      });
      unsubs.push(u);
    }

    return () => {
      for (const u of unsubs) u();
    };
  }
}

let cachedClient: LedgerApi | null = null;
let demoBackendRef: DemoLedgerBackend | null = null;

export function getLedgerClient(): LedgerApi {
  if (!cachedClient) {
    if (isTauriRuntime()) {
      cachedClient = new TauriLedgerClient();
    } else {
      demoBackendRef = new DemoLedgerBackend();
      cachedClient = demoBackendRef;
    }
  }
  return cachedClient;
}

export function setDemoHealthMode(mode: DemoHealthMode): void {
  demoBackendRef?.setDemoHealthMode(mode);
}

export function getDemoHealthMode(): DemoHealthMode | null {
  return demoBackendRef?.getDemoHealthMode() ?? null;
}
