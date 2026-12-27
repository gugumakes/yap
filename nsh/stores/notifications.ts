import { batch, setColorScheme } from 'nsh';
import { writePreference, THEME_KEY } from '../lib/preferences';
import { t, systemLabel } from '../i18n';
import type { ToastNotice, StoreContext } from './state';

export class NotificationsStore {
  constructor(private readonly host: StoreContext) {}

  private toastTimers = new Set<ReturnType<typeof setTimeout>>();
  private nextToastId = 1;
  refreshErrGen = 0;

  applyTheme(theme: 'dark' | 'light'): void {
    batch(() => {
      this.host.theme = theme;
      setColorScheme(theme);
    });
  }

  toggleTheme(): void {
    this.applyTheme(this.host.theme === 'dark' ? 'light' : 'dark');
    writePreference(THEME_KEY, this.host.theme);
  }

  pushToast(tone: ToastNotice['tone'], message: string): void {
    const id = this.nextToastId++;
    this.host.toasts = [...this.host.toasts, { id, tone, message }];
    const timer = setTimeout(() => {
      this.toastTimers.delete(timer);
      this.host.toasts = this.host.toasts.filter((t) => t.id !== id);
    }, 4200);
    this.toastTimers.add(timer);
  }

  dismissToast(id: number): void {
    this.host.toasts = this.host.toasts.filter((t) => t.id !== id);
  }

  dismissRefreshError(): void {
    this.refreshErrGen++;
    this.host.refreshError = null;
  }

  setRefreshErrorGuarded(errGen: number, message: string): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.host.refreshError = message;
    }
  }

  clearRefreshErrorGuarded(errGen: number): void {
    if (errGen >= this.refreshErrGen) {
      this.refreshErrGen = errGen;
      this.host.refreshError = null;
    }
  }

  resolveLockToastMessage(lkgFallback: string): string {
    if (this.host.gitBackup?.mutationsLocked && !this.host.workspace.health?.mutationsLocked) {
      return t('Ledger edits are locked until Git divergence is resolved. Open Git Backup & Sync.');
    }
    return lkgFallback;
  }

  errMsg(err: unknown): string {
    if (err instanceof Error) return systemLabel(err.message);
    return systemLabel(String(err));
  }

  dispose() {
    this.refreshErrGen++;
    for (const timer of this.toastTimers) clearTimeout(timer);
    this.toastTimers.clear();
    this.host.toasts = [];
  }
}
