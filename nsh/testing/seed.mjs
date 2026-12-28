import { join } from 'node:path';
import * as seed from '../../src/api/mockSeed.ts';

function persisted(value) {
  if (Array.isArray(value)) return value.map(persisted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v != null)
      .map(([k, v]) => [
        k === 'autoTrading' ? 'auto' : k.replace(/[A-Z]/g, (letter) => '_' + letter.toLowerCase()),
        persisted(v),
      ]),
  );
}

export async function seedDemo(root) {
  function write(name, data) {
    // The ledger codec requires unquoted TOML local dates.
    const toml = Bun.TOML.stringify({ schema_version: 1, ...persisted(data) }).replace(
      /^(date|open|close|start|end|anchor|start_date|end_date|from) = "(\d{4}-\d\d-\d\d)"$/gm,
      '$1 = $2',
    );
    return Bun.write(join(root, name + '.toml'), toml);
  }
  await write('workspace', { displayCurrency: 'CNY' });
  await write('accounts', {
    account: seed.buildInitialAccounts().map((a) => ({
      name: a.name,
      type: a.rootType,
      open: a.openDate,
      close: a.closeDate,
      currencies: a.allowedCurrencies?.length ? a.allowedCurrencies : undefined,
      onBudget: a.onBudget,
    })),
  });
  await write('metadata/projects', {
    project: seed.buildInitialProjects().map(({ id: _id, ...row }) => row),
  });
  await write('metadata/tags', { tag: seed.buildInitialTags() });
  await write('prices/2026', { price: seed.buildInitialFxQuotes() });
  await write('budgets/envelopes', {
    startDate: seed.buildInitialBudgetStartDate(),
    projectCap: seed.buildInitialProjectBudgetCaps(),
    envelope: seed.buildInitialBudgetEnvelopes(),
  });
  await write('budgets/allocations/2026', { allocation: seed.buildInitialBudgetAllocations() });
  const txs = seed.buildInitialTransactions();
  const balances = seed.buildInitialBalanceAssertions();
  const month = (row) => row.date.slice(0, 7);
  for (const key of new Set([...txs, ...balances].map(month))) {
    const inMonth = (row) => month(row) === key;
    await write('journals/' + key, { tx: txs.filter(inMonth), balance: balances.filter(inMonth) });
  }
}
