import type * as Ledger from '../../src/api/types';
export * from '../../src/api/types';

export type RegisterWindowRequest = import('yap-native').RegisterWindowRequestInput;
export type WorkspaceSwitchOutcome = import('yap-native').WorkspaceSwitchOutcome;
export type ExchangePreflightRequest = { exchangePreflight: Ledger.PostingDto[] };
export type AutoBalanceOutcome =
  | Ledger.AutoBalanceOutcome
  | { kind: 'exchange-preview'; postings: Ledger.PostingDto[] };

type RequiredCall = 'getBudgetCashFlow' | 'getBudgetCashActivity' | 'switchWorkspace';

export type LedgerApi = Omit<Ledger.LedgerApi, 'mode' | RequiredCall | 'autoBalancePostings'> &
  Required<Pick<Ledger.LedgerApi, RequiredCall>> & {
    autoBalancePostings(
      request: Ledger.AutoBalanceRequest | ExchangePreflightRequest,
    ): Promise<AutoBalanceOutcome>;
  };

export type LedgerStoreApi = LedgerApi & Ledger.VersionedReads<RegisterWindowRequest>;
