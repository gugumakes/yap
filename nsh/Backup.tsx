import { computed, signal, Text, View } from 'nsh';
import { Body, Caption, ConditionalText, Note, Problem, Warning } from './primitives';
import type { GitBackupStatusDto, GitResolutionAction } from './api/types';
import { Choices } from './reports/parts';
import { choices, ledger, t } from './store';
import { Button, compact, Field, Modal, Section } from './ui';
import { WorkspaceTools } from './Workspace';

type Decision = GitResolutionAction | 'initialize';
type Status = { status: GitBackupStatusDto };

const decisions = {
  initialize: ['Initialize Git Backup', 'Create a Git repository in this workspace?'],
  merge: [
    'Merge changes',
    'Merge the verified remote changes and push the result to the upstream branch?',
  ],
  'keep-local': [
    'Keep local',
    'Replace the upstream ledger with the local copy? YAP will archive the remote version in a backup branch.',
  ],
  'use-remote': [
    'Use remote',
    'Replace the local ledger with the upstream copy? YAP will archive the local version in a backup branch.',
  ],
} as const;

function decisionInfo(status: GitBackupStatusDto, key: Decision) {
  return key === 'initialize' && status.nestedInParentRepo
    ? t('This folder is inside {0}. Create a separate Git repository here?', status.parentRepoRoot)
    : t(decisions[key][1]);
}

const busy = () => ledger.gitBackupBusy || ledger.busy;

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
        <Note class="select-text">{ledger.summary?.workspacePath}</Note>
        <Each of={rows()}>
          {(row) => (
            <View class="flex-row gap-2">
              <Caption class="w-24">{row()[0]}</Caption>
              <Text class="text-xs text-ink text-right flex-1 select-text">{row()[1]}</Text>
            </View>
          )}
        </Each>
        <Body when={status().repoInitialized}>
          {t('{0} ahead · {1} behind', status().ahead, status().behind)} ·{' '}
          {status().hasUncommittedChanges ? t('Uncommitted changes') : t('Clean')}
        </Body>
      </View>
      <View class="flex-row flex-wrap gap-2">
        <Button
          when={!status().repoInitialized && status().gitAvailable}
          label={t(decisions.initialize[0])}
          icon="git-branch"
          testID="git-init-btn"
          disabled={busy()}
          onPress={() => props.decide('initialize')}
        />
        <WorkspaceTools />
      </View>
      <ConditionalText
        when={status().lastError || ledger.gitBackupError}
        role="alert"
        class="border-t-2 border-warning bg-warning-soft px-2 py-1 text-warning text-[13px] select-text"
      >
        {ledger.gitBackupError || status().lastError}
      </ConditionalText>
      <If when={status().divergence}>
        {(conflict) => (
          <View class="gap-[6px] bg-negative-soft border-t-2 border-negative p-[10px]">
            <Text class="text-negative font-bold">{t('Git divergence')}</Text>
            <Warning when={conflict().conflictKind}>{conflict().conflictKind}</Warning>
            <Each of={conflict().conflictedFiles.concat(conflict().validationErrors)}>
              {(message) => <Problem class="select-text">{message()}</Problem>}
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
                  <Button
                    when={action() !== 'merge' || conflict().canAutoMerge}
                    label={t(decisions[action()][0])}
                    disabled={busy()}
                    tone={action() === 'merge' ? 'primary' : 'default'}
                    onPress={() => props.decide(action())}
                  />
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
  const decision = signal<{ key: Decision; version: number } | null>(null);
  function valid(text: string, min: number, max: number) {
    const n = Number(text);
    return /^\d+$/.test(text) && (n === 0 || (min <= n && n <= max));
  }
  const validation = computed(() => {
    if (!valid(settings().delay, 5, 3600))
      return t('Auto-commit debounce must be 0 (Off) or 5–3600 seconds.');
    if (!valid(settings().interval, 1, 1440))
      return t('Auto-sync interval must be 0 (Off) or 1–1440 minutes.');
    return '';
  });
  async function save() {
    if (validation() || busy()) return;
    const saved = await ledger.updateGitBackupSettings({
      enabled: settings().enabled,
      autoCommitDebounceSeconds: Number(settings().delay),
      autoSyncIntervalMinutes: Number(settings().interval),
    });
    if (saved) draft.set(null);
  }
  function NumberField(props: { name: 'delay' | 'interval'; label: string }) {
    return (
      <Field
        label={props.label}
        testID={props.name === 'delay' ? 'git-debounce' : 'git-interval'}
        value={settings()[props.name]}
        disabled={busy()}
        class={compact() ? '' : 'flex-1'}
        onChange={(text) => draft.set({ ...settings(), [props.name]: text })}
      />
    );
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
            value={settings().enabled ? 'on' : 'off'}
            options={choices({ off: 'Off', on: 'On' })}
            onChange={(value) => {
              if (!busy()) draft.set({ ...settings(), enabled: value === 'on' });
            }}
          />
        </Section>
        <View class={compact() ? 'gap-3' : 'flex-row gap-3'}>
          <NumberField name="delay" label={t('Auto-commit debounce (seconds)')} />
          <NumberField name="interval" label={t('Auto-sync interval (minutes)')} />
        </View>
        <Text class={validation() ? 'text-negative text-sm' : 'text-muted text-xs'}>
          {validation() || t('Set either value to 0 to turn it off.')}
        </Text>
      </Modal>
      <If when={decision()}>
        {(d) => (
          <Modal
            title={t(decisions[d().key][0])}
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
            <Body>{decisionInfo(status(), d().key)}</Body>
            <Note>
              {ledger.summary?.workspacePath} · {status().upstreamRef ?? status().branch}
            </Note>
            <Warning when={d().version !== status().statusVersion}>
              {t('Git status changed. Review it before continuing.')}
            </Warning>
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
          <Body>{ledger.gitBackupError || t('Loading…')}</Body>
          <Button
            when={ledger.gitBackupError}
            label={t('Retry')}
            onPress={() => ledger.refreshGitBackupStatus()}
          />
        </Modal>
      }
    >
      {(status) => <BackupPanel status={status()} />}
    </If>
  );
}
