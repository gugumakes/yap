import { cleanup, effect, colorScheme, mount, signal, untracked, View } from 'nsh';
import '../assets/fonts/courier-prime-latin-400.woff2';
import '../assets/fonts/courier-prime-latin-700.woff2';
import '../assets/fonts/special-elite-latin-400.woff2';
import { NavPage, NavStack } from 'nsh/base';
import { Window } from 'nsh/desktop';
import { PageScope } from './runtime';
import { initLanguage } from './i18n';
import * as preferences from './lib/preferences';
import { Dashboard } from './dashboard/Dashboard';
import { Register, EntryDialogs } from './register';
import { Analytics, Accounts } from './reports';
import { Budgets, BudgetImpact, createSession, Session } from './budgets';
import { Sidebar, PageTools, filters } from './Navigation';
import { WorkspacePaper } from './WorkspacePaper';
import { initSidebar } from './sidebar';
import { overlay } from './actions';
import { ledger } from './store';
import { Backup } from './Backup';
import { bindCommands, back, Palette, Shortcuts } from './Commands';
import { WorkspaceDialogs, ToastStack } from './Workspace';

function Root() {
  const ready = signal(false);
  const appearance = untracked(colorScheme);
  void preferences.loadPreferences().then(() => {
    initSidebar();
    const theme = preferences.readPreference(preferences.THEME_KEY);
    const view = preferences.readPreference(preferences.REGISTER_VIEW_STORAGE_KEY);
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

function Workspace() {
  filters.set(false);
  bindCommands();
  const budgets = createSession();
  cleanup(budgets.connect());
  const screens = {
    dashboard: Dashboard,
    transactions: Register,
    budgets: () => (
      <Session.Provider value={budgets}>
        <Budgets />
      </Session.Provider>
    ),
    accounts: Accounts,
    analytics: Analytics,
  };
  effect(() => {
    const visible = overlay() === 'rates';
    untracked(() => ledger.setRatesVisible(visible));
  });
  return (
    <View class="flex-1 bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <View class="flex-1 min-h-0 flex-row">
        <Sidebar />
        <WorkspacePaper>
          <PageTools />
          <NavStack state={ledger.pages} class="min-h-0 flex-1">
            {(route) => {
              const Screen = screens[route.page];
              return (
                <NavPage
                  animation="none"
                  contentBackground={false}
                  headerVisible={false}
                  popOnBack={false}
                  onBackPress={back}
                >
                  <If when={ledger.mounted().has(route)}>
                    <PageScope.Provider value={route.page}>
                      <Screen />
                    </PageScope.Provider>
                  </If>
                </NavPage>
              );
            }}
          </NavStack>
        </WorkspacePaper>
      </View>
      <EntryDialogs />
      <BudgetImpact />
      <WorkspaceDialogs />
      <If when={overlay() === 'backup'}>
        <Backup />
      </If>
      <If when={overlay() === 'shortcuts'}>
        <Shortcuts />
      </If>
      <If when={overlay() === 'palette'}>
        <Palette />
      </If>
      <ToastStack />
    </View>
  );
}

mount(() => <Window id="main">{Root}</Window>);
