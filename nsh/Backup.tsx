import { computed, signal, Text, View } from 'nsh';
import type { GitBackupStatusDto, GitResolutionAction } from './api/types';
import { Choices } from './reports/parts';
import { ledger, t } from './store';
import { Button, compact, Field, Modal, Section } from './ui';
import { WorkspaceTools } from './Workspace';

type Decision = GitResolutionAction | 'initialize';
type Status = { status: GitBackupStatusDto };

function decisionTitle(key: Decision) {
  switch (key) {
    case 'initialize':
      return t('Initialize Git Backup');
    case 'merge':
      return t('Merge changes');
    case 'keep-local':
      return t('Keep local');
    case 'use-remote':
      return t('Use remote');
  }
}

function decisionInfo(status: GitBackupStatusDto, key: Decision) {
  switch (key) {
    case 'initialize':
      return status.nestedInParentRepo
        ? t(
            'This folder is inside {0}. Create a separate Git repository here?',
            status.parentRepoRoot,
          )
        : t('Create a Git repository in this workspace?');
    case 'merge':
      return t('Merge the verified remote changes and push the result to the upstream branch?');
    case 'keep-local':
      return t(
        'Replace the upstream ledger with the local copy? YAP will archive the remote version in a backup branch.',
      );
    case 'use-remote':
      return t(
        'Replace the local ledger with the upstream copy? YAP will archive the local version in a backup branch.',
      );
  }
}

function Repository(props: Status & { decide: (action: Decision) => void }) {
  const status = () => props.status;
  const rows = computed(() =>
    [
      [
        t('System Git CLI'),
        status().gitVersion ?? (status().gitAvailable ? 'Git' : t('Requires Git CLI')),
      ],
      [t('Branch'), status().branch],
      [t('Upstream'), status().upstreamRef ?? status().remoteName],
      [
        t('Identity'),
        status().identityConfigured
          ? [status().userName, status().userEmail].filter(Boolean).join(' · ')
          : t('Not configured (set via Git CLI)'),
      ],
      [t('Last commit'), status().lastCommitAt],
      [t('Last sync'), status().lastSyncAt],
      [t('Backup branch'), status().lastBackupBranch],
    ].filter(([, value]) => value),
  );
  return (
    <>
      <View class="rounded-[2px] border border-line p-[10px] gap-[5px] bg-paper">
        <Section title={t('Repository')}>
          <Text
            testID="git-phase-pill"
            class={
              status().mutationsLocked
                ? 'text-negative text-sm font-semibold'
                : 'text-accent text-sm font-semibold'
            }
          >
            {t(status().phase)}
          </Text>
        </Section>
        <Text class="text-muted text-sm select-text">{ledger.summary?.workspacePath}</Text>
        <Each of={rows()}>
          {(row) => (
            <View class="flex-row gap-2">
              <Text class="text-xs text-muted w-24">{row()[0]}</Text>
              <Text class="text-xs text-ink text-right flex-1 select-text">{row()[1]}</Text>
            </View>
          )}
        </Each>
        <If when={status().repoInitialized}>
          <Text class="text-sm text-ink">
            {t('{0} ahead · {1} behind', status().ahead, status().behind)} ·{' '}
            {status().hasUncommittedChanges ? t('Uncommitted changes') : t('Clean')}
          </Text>
        </If>
      </View>
      <View class="flex-row flex-wrap gap-2">
        <If when={!status().repoInitialized && status().gitAvailable}>
          <Button
            label={t('Initialize Git Backup')}
            icon="git-branch"
            testID="git-init-btn"
            disabled={ledger.gitBackupBusy || ledger.busy}
            onPress={() => props.decide('initialize')}
          />
        </If>
        <WorkspaceTools />
      </View>
      <If when={status().lastError || ledger.gitBackupError}>
        <Text
          role="alert"
          class="border-t-2 border-warning bg-warning-soft px-2 py-1 text-warning text-[13px] select-text"
        >
          {ledger.gitBackupError || status().lastError}
        </Text>
      </If>
      <If when={status().divergence}>
        {(conflict) => (
          <View class="gap-[6px] bg-negative-soft border-t-2 border-negative p-[10px]">
            <Text class="text-negative font-bold">{t('Git divergence')}</Text>
            <If when={conflict().conflictKind}>
              <Text class="text-warning text-sm">{conflict().conflictKind}</Text>
            </If>
            <Each of={conflict().conflictedFiles.concat(conflict().validationErrors)}>
              {(message) => <Text class="text-sm text-negative select-text">{message()}</Text>}
            </Each>
            <Each
              of={
                [
                  [t('Local commits'), conflict().localCommits],
                  [t('Remote commits'), conflict().remoteCommits],
                ] as const
              }
            >
              {(side) => (
                <View class="gap-[2px] border-t border-dashed border-strong pt-[5px]">
                  <Text class="text-[11px] uppercase font-bold text-muted">{side()[0]}</Text>
                  <Each of={side()[1]}>
                    {(line) => (
                      <Text class="text-[12px] tabular-nums text-ink select-text">{line()}</Text>
                    )}
                  </Each>
                </View>
              )}
            </Each>
            <View class="flex-row gap-2 flex-wrap">
              <Each of={['merge', 'keep-local', 'use-remote'] as const}>
                {(action) => (
                  <If when={action() !== 'merge' || conflict().canAutoMerge}>
                    <Button
                      label={decisionTitle(action())}
                      disabled={ledger.gitBackupBusy || ledger.busy}
                      tone={action() === 'merge' ? 'primary' : 'default'}
                      onPress={() => props.decide(action())}
                    />
                  </If>
                )}
              </Each>
            </View>
          </View>
        )}
      </If>
    </>
  );
}

function BackupPanel(props: Status) {
  const status = () => props.status;
  const draft = signal<{ enabled: boolean; delay: string; interval: string } | null>(null);
  const settings = computed(() => {
    const saved = status().settings;
    return (
      draft() ?? {
        enabled: saved.enabled,
        delay: String(saved.autoCommitDebounceSeconds),
        interval: String(saved.autoSyncIntervalMinutes),
      }
    );
  });
  const dirty = () => draft() !== null;
  const enabled = () => settings().enabled;
  const delay = () => settings().delay;
  const interval = () => settings().interval;
  const decision = signal<{ key: Decision; version: number } | null>(null);
  const busy = () => ledger.gitBackupBusy || ledger.busy;
  const validation = computed(() => {
    if (
      !/^\d+$/.test(delay()) ||
      (Number(delay()) !== 0 && (Number(delay()) < 5 || Number(delay()) > 3600))
    ) {
      return t('Auto-commit debounce must be 0 (Off) or 5–3600 seconds.');
    }
    if (!/^\d+$/.test(interval()) || Number(interval()) > 1440) {
      return t('Auto-sync interval must be 0 (Off) or 1–1440 minutes.');
    }
    return '';
  });
  async function save() {
    if (validation() || busy()) return;
    const saved = await ledger.updateGitBackupSettings({
      enabled: enabled(),
      autoCommitDebounceSeconds: Number(delay()),
      autoSyncIntervalMinutes: Number(interval()),
    });
    if (saved) draft.set(null);
  }
  function decide(action: Decision) {
    decision.set({ key: action, version: status().statusVersion });
  }
  function confirm() {
    const next = decision();
    decision.set(null);
    if (!next || busy() || next.version !== status().statusVersion) return;
    if (next.key === 'initialize') void ledger.initGitBackup(status().nestedInParentRepo);
    else void ledger.resolveGitConflict(next.key);
  }
  return (
    <>
      <Modal
        title={t('Git Backup & Sync')}
        width={640}
        onClose={() => ledger.closeGitBackupModal()}
        footer={
          <>
            <Button
              label={t('Refresh')}
              icon="refresh"
              disabled={busy()}
              onPress={() => ledger.refreshGitBackupStatus()}
            />
            <Button
              label={t('Save Settings')}
              testID="git-save-settings-btn"
              onPress={save}
              disabled={!dirty() || !!validation() || busy()}
            />
            <Button
              label={t('Sync Now')}
              testID="git-sync-now-btn"
              tone="primary"
              disabled={
                busy() ||
                dirty() ||
                !status().settings.enabled ||
                !status().repoInitialized ||
                status().mutationsLocked
              }
              onPress={() => ledger.syncGitBackupNow()}
            />
          </>
        }
      >
        <Repository status={status()} decide={decide} />
        <Section title={t('Enable Git Backup & Sync')}>
          <Choices
            id="git-enabled"
            label={t('Enable Git Backup & Sync')}
            value={enabled() ? 'on' : 'off'}
            options={
              [
                ['off', t('Off')],
                ['on', t('On')],
              ] as const
            }
            onChange={(value) => {
              if (!busy()) {
                draft.set({ ...settings(), enabled: value === 'on' });
              }
            }}
          />
        </Section>
        <View class={compact() ? 'gap-3' : 'flex-row gap-3'}>
          <Field
            label={t('Auto-commit debounce (seconds)')}
            testID="git-debounce"
            value={delay()}
            disabled={busy()}
            class={compact() ? '' : 'flex-1'}
            onChange={(v) => {
              draft.set({ ...settings(), delay: v });
            }}
          />
          <Field
            label={t('Auto-sync interval (minutes)')}
            testID="git-interval"
            value={interval()}
            disabled={busy()}
            class={compact() ? '' : 'flex-1'}
            onChange={(v) => {
              draft.set({ ...settings(), interval: v });
            }}
          />
        </View>
        <Text class={validation() ? 'text-negative text-sm' : 'text-muted text-xs'}>
          {validation() || t('Set either value to 0 to turn it off.')}
        </Text>
      </Modal>
      <If when={decision()}>
        {(d) => (
          <Modal
            title={decisionTitle(d().key)}
            onClose={() => decision.set(null)}
            width={440}
            footer={
              <>
                <Button label={t('Cancel')} onPress={() => decision.set(null)} />
                <Button
                  label={t('Confirm')}
                  tone={d().key === 'keep-local' || d().key === 'use-remote' ? 'danger' : 'primary'}
                  disabled={busy() || d().version !== status().statusVersion}
                  onPress={confirm}
                />
              </>
            }
          >
            <Text class="text-sm text-ink">{decisionInfo(status(), d().key)}</Text>
            <Text class="text-sm text-muted">
              {ledger.summary?.workspacePath} · {status().upstreamRef ?? status().branch}
            </Text>
            <If when={d().version !== status().statusVersion}>
              <Text class="text-warning text-sm">
                {t('Git status changed. Review it before continuing.')}
              </Text>
            </If>
          </Modal>
        )}
      </If>
    </>
  );
}

export function Backup() {
  return (
    <If
      when={ledger.gitBackup}
      else={
        <Modal title={t('Git Backup & Sync')} onClose={() => ledger.closeGitBackupModal()}>
          <Text class="text-sm text-ink">{ledger.gitBackupError || t('Loading…')}</Text>
          <If when={ledger.gitBackupError}>
            <Button label={t('Retry')} onPress={() => ledger.refreshGitBackupStatus()} />
          </If>
        </Modal>
      }
    >
      {(status) => <BackupPanel status={status()} />}
    </If>
  );
}
