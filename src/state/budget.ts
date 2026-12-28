import type {
  BudgetAllocationDto,
  BudgetEnvelopeEvaluationDto as Envelope,
  BudgetOverviewDto as Snapshot,
  ProjectBudgetSummaryDto as Project,
} from '../api/types';

// Keep the overview that supplied the fields, even while the page refreshes.
export interface BudgetSource {
  readonly workspaceEpoch: number;
  readonly sourceVersion: number;
  readonly snapshot: Snapshot;
}

export type OpenBudgetDialog = BudgetDialog & { source: BudgetSource };

export type BudgetDialog =
  | { kind: 'project'; project?: Project }
  | { kind: 'close'; project: Project }
  | {
      kind: 'envelope';
      initial?: Envelope;
      preset?: Partial<Pick<Envelope, 'currency' | 'name' | 'categories' | 'matchAllOutflows'>>;
    }
  | {
      kind: 'allocation';
      initial?: BudgetAllocationDto;
      to?: number;
      currency: string;
      amount?: string;
    }
  | { kind: 'settings' }
  | { kind: 'accounts' }
  | { kind: 'payment'; id: number }
  | { kind: 'confirm'; title: string; message: string; submit: () => Promise<boolean> };
