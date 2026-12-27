import {
  cleanup,
  computed,
  type JSX,
  colorScheme,
  mount,
  signal,
  Text,
  untracked,
  View,
} from 'nsh';
import '../public/fonts/courier-prime-latin-400.woff2';
import '../public/fonts/courier-prime-latin-700.woff2';
import '../public/fonts/special-elite-latin-400.woff2';
import { Window } from 'nsh/desktop';
import { PageScope } from './runtime';
import type { AppPage } from './ledgerStore';
import { initLanguage } from './i18n';
import {
  loadPreferences,
  readPreference,
  THEME_KEY,
  REGISTER_VIEW_STORAGE_KEY,
} from './lib/preferences';
import { Dashboard } from './dashboard/Dashboard';
import { Register, EntryDialogs } from './register';
import { Analytics, Accounts } from './reports';
import { Budgets, BudgetImpact } from './budgets';
import { Header, overlay, filters } from './Navigation';
import { ledger, t } from './store';
import { Backup } from './Backup';
import { bindCommands, Palette, Shortcuts } from './Commands';
import { WorkspaceDialogs, ToastStack } from './Workspace';
import { Button } from './ui';

function Root() {
  const ready = signal(false);
  const appearance = untracked(colorScheme);
  void loadPreferences().then(() => {
    const theme = readPreference(THEME_KEY);
    const view = readPreference(REGISTER_VIEW_STORAGE_KEY);
    ledger.applyTheme(theme === 'dark' || theme === 'light' ? theme : appearance);
    if (view === 'books' || view === 'days') ledger.registerViewPref = view;
    ready.set(true);
  });
  return (
    <If when={ready()}>
      <App />
    </If>
  );
}

function App() {
  initLanguage();
  void untracked(() => ledger.init());
  cleanup(() => ledger.destroy());

  return <Each of={[ledger.workspaceEpoch]}>{() => <Workspace />}</Each>;
}

// Each workspace owns its visit history and all native page refs.
function Page(props: { id: AppPage; render: () => JSX.Element }) {
  const active = () => ledger.activePage === props.id;
  const visited = computed<boolean>((previous) => previous || active());
  return (
    <If when={visited()}>
      <PageScope.Provider value={props.id}>
        <View class={active() ? 'min-h-0 flex-1' : 'hidden'}>{props.render()}</View>
      </PageScope.Provider>
    </If>
  );
}

function Workspace() {
  overlay.set(null);
  filters.set(false);
  bindCommands();
  return (
    <View class="flex-1 bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <View class="flex-1 min-w-0">
        <Header />
        <If
          when={
            ledger.refreshError || ledger.isMutationsLocked || ledger.health?.diagnostics.length
          }
        >
          <View class="flex-row items-center gap-3 px-4 py-2 bg-subtle">
            <Text role="alert" class="flex-1 text-sm text-negative">
              {ledger.refreshError ||
                (ledger.isMutationsLocked ? t('Workspace locked') : t('Workspace Diagnostics'))}
            </Text>
            <Button
              label={t('Workspace Diagnostics')}
              small
              onPress={() => overlay.set('health')}
            />
          </View>
        </If>
        <Page
          id="dashboard"
          render={() => (
            <Dashboard
              showDate={() => overlay.set('date')}
              showRates={() => overlay.set('rates')}
            />
          )}
        />
        <Page id="transactions" render={() => <Register />} />
        <Page id="budgets" render={() => <Budgets />} />
        <Page id="accounts" render={() => <Accounts />} />
        <Page id="analytics" render={() => <Analytics />} />
      </View>
      <EntryDialogs />
      <BudgetImpact />
      <WorkspaceDialogs />
      <If when={ledger.gitBackupModalOpen}>
        <Backup />
      </If>
      <If when={ledger.shortcutsHelpOpen}>
        <Shortcuts />
      </If>
      <If when={ledger.commandPaletteOpen}>
        <Palette />
      </If>
      <ToastStack />
    </View>
  );
}

mount(() => <Window id="main">{Root}</Window>);
