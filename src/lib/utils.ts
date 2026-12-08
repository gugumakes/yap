import type { AccountRootType } from '../api/types';

export function rootBarClass(rootType: AccountRootType | null): string {
  switch (rootType) {
    case 'expenses':
      return 'bg-warning/85';
    case 'assets':
      return 'bg-accent/85';
    case 'liabilities':
      return 'bg-negative/85';
    case 'income':
      return 'bg-positive/85';
    case 'equity':
      return 'bg-exchange/85';
    default:
      return 'bg-border';
  }
}
