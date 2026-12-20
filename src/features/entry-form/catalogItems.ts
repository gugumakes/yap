import { t } from '../../lib/i18n/index.svelte';
import type { AutocompleteCatalogDto } from '../../api/types';
import type { FuzzyItem } from '../../lib/fuzzy';

export interface CatalogFuzzyItems {
  accounts: FuzzyItem[];
  expenseAccounts: FuzzyItem[];
  payees: FuzzyItem[];
  projects: FuzzyItem[];
  tags: FuzzyItem[];
  currencies: FuzzyItem[];
}

export function buildCatalogFuzzyItems(catalog: AutocompleteCatalogDto): CatalogFuzzyItems {
  const accounts: FuzzyItem[] = catalog.accounts.map((a) => ({
    value: a.name,
    sublabel:
      a.allowedCurrencies.length > 0
        ? a.allowedCurrencies.join('/')
        : (a.autofillCurrency ?? t(a.rootType)),
    usageCount: a.usageCount,
    lastUsedDate: a.lastUsedDate ?? null,
  }));

  const expenseAccounts: FuzzyItem[] = catalog.accounts
    .filter((a) => a.rootType === 'expenses' || a.rootType === 'income')
    .concat(catalog.accounts.filter((a) => a.rootType !== 'expenses' && a.rootType !== 'income'))
    .map((a) => ({
      value: a.name,
      sublabel: a.autofillCurrency ?? t(a.rootType),
      usageCount: a.usageCount,
      lastUsedDate: a.lastUsedDate ?? null,
    }));

  const payees: FuzzyItem[] = catalog.payees.map((p) => ({
    value: p.name,
    sublabel: `${p.usageCount}×`,
    usageCount: p.usageCount,
    lastUsedDate: p.lastUsedDate ?? null,
  }));

  const projects: FuzzyItem[] = catalog.projects.map((p) => ({
    value: p.name,
    label: p.name,
    sublabel: t(p.status),
    usageCount: p.usageCount,
    lastUsedDate: p.lastUsedDate ?? null,
  }));

  const tags: FuzzyItem[] = catalog.tags.map((t) => ({
    value: t.name,
    label: `#${t.name}`,
    sublabel: `${t.usageCount}×`,
    usageCount: t.usageCount,
    lastUsedDate: t.lastUsedDate ?? null,
  }));

  const currencies: FuzzyItem[] = catalog.currencies.map((c) => ({ value: c }));

  return { accounts, expenseAccounts, payees, projects, tags, currencies };
}
