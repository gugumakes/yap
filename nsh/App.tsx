import {
  cleanup,
  colorScheme,
  effect,
  mount,
  setColorScheme,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from 'nsh';
import '../public/fonts/courier-prime-latin-400.woff2';
import '../public/fonts/courier-prime-latin-700.woff2';
import '../public/fonts/special-elite-latin-400.woff2';
import { Window } from 'nsh/desktop';
import { appWindow } from './runtime';
import { initLanguage } from '../src/lib/i18n/index.svelte';
import { LANGUAGE_KEY, readPreference, THEME_KEY } from '../src/lib/preferences';
import { REGISTER_VIEW_STORAGE_KEY } from '../src/state/ledger.svelte';
import { Dashboard } from './dashboard/Dashboard';
import { Register, EntryDialogs } from './register';
import { Analytics, Accounts } from './reports';
import { Budgets, BudgetImpact } from './budgets';
import { Header, overlay } from './Navigation';
import { ledger, t } from './store';
import { Backup } from './Backup';
import { bindCommands, Palette, Shortcuts } from './Commands';
import { WorkspaceDialogs, ToastStack } from './Workspace';
import { Button } from './ui';

function Root() {
  const host = appWindow();
  const requested =
    host && ledger.api.mode === 'demo'
      ? new URLSearchParams(host.location.search).get('lang')
      : null;

  // Wait for NSH storage before mounting the register. Keep existing browser
  // and Tauri settings, and let a demo URL override the language for one visit.
  const ready = signal(false);
  let language: string | null = null;
  const appearance = untracked(colorScheme);
  const read = (key: string) => readPreference(key) ?? Storage.getItem(key).catch(() => null);
  void Promise.all([read(LANGUAGE_KEY), read(THEME_KEY), read(REGISTER_VIEW_STORAGE_KEY)]).then(
    ([saved, theme, view]) => {
      language = requested === 'zh-CN' || requested === 'en-US' ? requested : saved;
      ledger.theme = theme === 'dark' || theme === 'light' ? theme : appearance;
      if (view === 'books' || view === 'days') ledger.registerViewPref = view;
      ready.set(true);
    },
  );
  return (
    <If when={ready()}>
      <App language={language} />
    </If>
  );
}

function App(props: { language: string | null }) {
  cleanup(untracked(() => initLanguage(props.language)));
  effect(() => setColorScheme(ledger.theme));
  bindCommands();
  void untracked(() => ledger.init());
  cleanup(() => ledger.destroy());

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
        <If when={ledger.activePage === 'dashboard'}>
          <Dashboard showDate={() => overlay.set('date')} showRates={() => overlay.set('rates')} />
        </If>
        <If when={ledger.activePage === 'transactions'}>
          <Register />
        </If>
        <If when={ledger.activePage === 'budgets'}>
          <Budgets />
        </If>
        <If when={ledger.activePage === 'accounts'}>
          <Accounts />
        </If>
        <If when={ledger.activePage === 'analytics'}>
          <Analytics />
        </If>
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
