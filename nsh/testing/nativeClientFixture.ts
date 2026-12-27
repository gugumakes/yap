// Only api/nativeClient.test.ts still exercises the retiring client overload.
// Delete this fixture with those tests. No app VM or benchmark installs it.
import type { TypedNativeModules } from '../api/nativeClient';

export function clientFixture({ Workspace, Register, Dashboard, GitBackup }: TypedNativeModules) {
  return {
    Register,
    init: Workspace.init,
    takeRestoreWarning: Workspace.takeRestoreWarning,
    switchWorkspaceOutcome: Workspace.switchOutcome,
    switchWorkspace: async (path: string) => (await Workspace.switchOutcome(path)) === 'switched',
    subscribe: (listener: (json: string) => void) =>
      Workspace.subscribe((event) => listener(JSON.stringify(event))),
    unsubscribe: Workspace.unsubscribe,
    callSync(command: string, args: string) {
      if (command === 'get_workspace_summary') return JSON.stringify(Workspace.getSummary());
      if (command === 'reload_workspace') return JSON.stringify(Workspace.reload());
      if (command === 'get_overview')
        return JSON.stringify(Dashboard.read(JSON.parse(args)).overview);
      if (command === 'query_register')
        return JSON.stringify(Register.queryRegister(JSON.parse(args).request));
      throw Error('Unexpected client fixture read: ' + command);
    },
    async callAsync(command: string, args: string) {
      if (command === 'get_git_backup_status') return JSON.stringify(await GitBackup.getStatus());
      if (command === 'init_git_backup')
        return JSON.stringify(await GitBackup.init(JSON.parse(args)));
      throw Error('Unexpected client fixture operation: ' + command);
    },
  };
}
