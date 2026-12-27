// Headless measurement entry only. The test VM owns openAt/reset and the temp files.
import { cleanup, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { Window } from 'nsh/desktop';
import process from 'process';
import {
  Workspace,
  Catalog,
  Transactions,
  Analytics as NativeAnalytics,
  Dashboard as NativeDashboard,
  GitBackup,
  LedgerBridge,
  Register as NativeRegister,
} from 'yap-native';
import { createNativeLedgerClient } from '../api/nativeClient';
import { Dashboard } from '../dashboard/Dashboard';
import { ledger } from '../ledgerStore';
import { Register } from '../register';
import { Analytics } from '../reports';

const date = '2026-05-20';
const wire: { command: string; input: string; output: string }[] = [];
const legacy = process.env?.YAP_BENCH_PATH === 'legacy';
const typed: { command: string; request: object }[] = [];
let sync = 0;
function timed<T>(command: string, request: object, read: () => T): T {
  const start = performance.now();
  const result = read();
  sync += performance.now() - start;
  typed.push({ command, request });
  return result;
}
const client = createNativeLedgerClient(
  {
    ...LedgerBridge,
    callSync(command, input) {
      const start = performance.now();
      const output = LedgerBridge.callSync(command, input);
      sync += performance.now() - start;
      wire.push({ command, input, output });
      return output;
    },
    async callAsync(command, input) {
      const output = await LedgerBridge.callAsync(command, input);
      wire.push({ command, input, output });
      return output;
    },
  },
  {
    modules: legacy
      ? undefined
      : {
          Workspace: {
            ...Workspace,
            getSummary: () => timed('Workspace.getSummary', {}, () => Workspace.getSummary()),
          },
          Catalog: {
            ...Catalog,
            read: (req) => timed('Catalog.read', req ?? {}, () => Catalog.read(req)),
          },
          Dashboard: {
            ...NativeDashboard,
            read: (req) => timed('Dashboard.read', req ?? {}, () => NativeDashboard.read(req)),
          },
          Analytics: {
            ...NativeAnalytics,
            readCashflow: (req) =>
              timed('Analytics.readCashflow', req ?? {}, () => NativeAnalytics.readCashflow(req)),
          },
          Transactions: {
            ...Transactions,
            upsert: (req) => timed('Transactions.upsert', req, () => Transactions.upsert(req)),
          },
          GitBackup: {
            ...GitBackup,
            getStatus: () => {
              typed.push({ command: 'GitBackup.getStatus', request: {} });
              return GitBackup.getStatus();
            },
          },
        },
    useLegacyRegisterRead: legacy,
    register: {
      queryRegister(req) {
        return timed('Register.queryRegister', req, () => NativeRegister.queryRegister(req));
      },
      readWindow(req) {
        return timed('Register.readWindow', req, () => NativeRegister.readWindow(req));
      },
    },
  },
);
if (legacy)
  for (const key of [
    'readRegisterWindow',
    'readDashboard',
    'readCatalog',
    'readCashflowAnalyticsVersioned',
  ])
    Object.defineProperty(client, key, { value: undefined });

// Each opened app gets a new Store in its own VM. Keep the real Rust host warm.
Object.defineProperty(ledger, 'api', { value: client });
ledger.asOfDate = date;
ledger.filter = { ...ledger.filter, dateTo: date };
ledger.registerViewPref = 'days';

// Account for UTF-8 and repeated reads after the driver stops its wall clock.
function counters() {
  const encoder = new TextEncoder();
  const reads = new Set<string>();
  let bytes = 0;
  let retries = 0;
  let writes = 0;
  for (const { command, input, output } of wire) {
    bytes += encoder.encode(input).length + encoder.encode(output).length;
    if (command === 'upsert_transaction') {
      writes++;
      continue;
    }
    const key = command + input;
    if (reads.has(key)) retries++;
    reads.add(key);
  }
  for (const { command, request } of typed) {
    if (command === 'Transactions.upsert') {
      writes++;
      continue;
    }
    const key = command + JSON.stringify(request);
    if (reads.has(key)) retries++;
    reads.add(key);
  }
  return JSON.stringify({
    legacy,
    sync,
    calls: wire.length + typed.length,
    retries,
    bytes,
    writes,
  });
}

async function edit() {
  const row = ledger.getRowAt(0)?.transaction;
  if (!row) throw Error('Missing write target');
  const memo = row.memo === 'Edit A' ? 'Edit B' : 'Edit A';
  const input = {
    id: row.id,
    date: row.date,
    kind: row.kind,
    status: row.status,
    project: row.project,
    tags: row.tags,
    memo,
    postings: row.postings.map(({ account, currency, amount, payee, tags, memo }) => ({
      account,
      currency,
      amount,
      payee,
      tags,
      memo,
    })),
  };
  const saved = await ledger.saveTransaction(input, ledger.transactionSource(row));
  if (!saved) throw Error(JSON.stringify(ledger.toasts));
  // saveTransaction returns before the store refresh. Wait for the published row.
  const start = performance.now();
  while (
    ledger.registerLoadedVersion !== ledger.summary?.snapshotVersion ||
    ledger.getRowAt(0)?.transaction?.memo !== memo
  ) {
    if (ledger.refreshError || performance.now() - start > 5000)
      throw Error(ledger.refreshError ?? 'Write did not reach the register');
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

const actions = {
  async dashboard() {
    await ledger.init();
    if (!ledger.overview || !ledger.gitBackup)
      throw Error(ledger.refreshError ?? 'Dashboard unavailable');
  },
  async register() {
    await ledger.navigate('transactions');
    if (!ledger.getRowAt(199) || ledger.getRowAt(200)) throw Error('Expected one 200-row page');
  },
  async selection() {
    ledger.moveSelection(199);
    ledger.moveSelection(1);
    await ledger.ensureRangeLoaded(200, 200);
    if (ledger.selectedRowIndex !== 200 || !ledger.getSelectedRow())
      throw Error('Missing next page');
  },
  async books() {
    ledger.registerViewPref = 'books';
    await ledger.syncRegisterForActiveView();
    if (!ledger.archiveIndex) throw Error('Missing month index');
  },
  async archive() {
    await ledger.openArchiveMonthBook('2026-05');
    if (!ledger.archiveMonthRows.size) throw Error('Empty May');
  },
  async filter() {
    const before = ledger.archiveIndex?.totalCount ?? 0;
    await ledger.setFilter({ payee: 'Cafe' });
    const count = ledger.archiveIndex?.totalCount ?? 0;
    if (!count || count >= before) throw Error('Filter did not narrow results');
  },
  async analytics() {
    await ledger.navigate('analytics');
    if (!ledger.cashflowAnalytics) throw Error(ledger.analyticsError ?? 'No cash flow');
  },
  write: edit,
};

function Bench() {
  cleanup(() => ledger.destroy());
  const status = signal('start');
  const result = signal('');
  let step = 0;
  async function run(action: () => Promise<void>) {
    wire.length = 0;
    typed.length = 0;
    sync = 0;
    await action();
    if (ledger.refreshError) throw Error(ledger.refreshError);
    status.set('done-' + ++step);
  }
  return (
    <View class="flex-1 bg-canvas">
      <View class="flex-row gap-2">
        <Each of={Object.entries(actions)}>
          {(item) => (
            <Button testID={item()[0]} onPress={() => void run(item()[1])}>
              <Text>{item()[0]}</Text>
            </Button>
          )}
        </Each>
        <Button testID="collect" onPress={() => result.set(counters())}>
          <Text>collect</Text>
        </Button>
        <Text>{status()}</Text>
      </View>
      <Text testID="result">{result()}</Text>
      <If when={ledger.activePage === 'dashboard'}>
        <Dashboard />
      </If>
      <If when={ledger.activePage === 'transactions'}>
        <Register />
      </If>
      <If when={ledger.activePage === 'analytics'}>
        <Analytics />
      </If>
    </View>
  );
}

mount(() => <Window id="main">{Bench}</Window>);
