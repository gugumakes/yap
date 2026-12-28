// Headless measurement entry only. The test VM owns openAt/reset and the temp files.
import { cleanup, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { Window } from 'nsh/desktop';
import * as native from 'yap-native';
import { createNativeLedgerClient } from '../api/nativeClient';
import { Dashboard } from '../dashboard/Dashboard';
import { buildTransactionInput } from '../../src/lib/ledger/links';
import { until } from './fixture';
import { ledger } from '../ledgerStore';
import { Register } from '../register';
import { Analytics } from '../reports';

const date = '2026-05-20';
const typed: { command: string; request: object }[] = [];
let sync = 0;
// Only the native call is timed. Keep argument encoding outside the measured interval.
function timed<T extends [(object | null)?], R>(command: string, call: (...args: T) => R) {
  return (...args: T) => {
    const start = performance.now();
    const result = call(...args);
    if (command !== 'GitBackup.getStatus') sync += performance.now() - start;
    typed.push({ command, request: args[0] ?? {} });
    return result;
  };
}
const client = createNativeLedgerClient({
  modules: {
    Workspace: {
      ...native.Workspace,
      // The driver already called native.Workspace.openAt with explicit temp paths.
      init() {},
      getSummary: timed('Workspace.getSummary', native.Workspace.getSummary),
    },
    Catalog: { ...native.Catalog, read: timed('Catalog.read', native.Catalog.read) },
    Dashboard: { ...native.Dashboard, read: timed('Dashboard.read', native.Dashboard.read) },
    Analytics: {
      ...native.Analytics,
      readCashflow: timed('Analytics.readCashflow', native.Analytics.readCashflow),
    },
    Transactions: {
      ...native.Transactions,
      upsert: timed('Transactions.upsert', native.Transactions.upsert),
    },
    GitBackup: {
      ...native.GitBackup,
      getStatus: timed('GitBackup.getStatus', native.GitBackup.getStatus),
    },
    Register: {
      queryRegister: timed('Register.queryRegister', native.Register.queryRegister),
      readWindow: timed('Register.readWindow', native.Register.readWindow),
    },
  },
});

// Each opened app gets a new Store in its own VM. Keep the real Rust host warm.
Object.defineProperty(ledger, 'api', { value: client });
ledger.asOfDate = date;
ledger.filter = { ...ledger.filter, dateTo: date };
ledger.registerViewPref = 'days';

// Only encode the comparison keys after the wall clock has stopped.
function counters() {
  const reads = new Set<string>();
  let retries = 0;
  let writes = 0;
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
    sync,
    calls: typed.length,
    retries,
    writes,
  });
}

async function edit() {
  const row = ledger.getRowAt(0)?.transaction;
  if (!row) throw Error('Missing write target');
  const memo = row.memo === 'Edit A' ? 'Edit B' : 'Edit A';
  const input = { ...buildTransactionInput(row), memo };
  const saved = await ledger.saveTransaction(input, ledger.transactionSource(row));
  if (!saved) throw Error(JSON.stringify(ledger.toasts));
  // saveTransaction returns before the store refresh. Wait for the published row.
  await until(
    () => {
      if (ledger.refreshError) throw Error(ledger.refreshError);
      return (
        ledger.registerLoadedVersion === ledger.summary?.snapshotVersion &&
        ledger.getRowAt(0)?.transaction?.memo === memo
      );
    },
    5000,
    1,
  );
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
