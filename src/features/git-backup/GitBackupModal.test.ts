import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { GitBackupStatusDto } from '../../api/types';
import { ledger } from '../../state/ledger.svelte';
import TopNav from '../shell/TopNav.svelte';
import GitBackupBadge from './GitBackupBadge.svelte';
import GitBackupModal from './GitBackupModal.svelte';

const mounted: Record<string, unknown>[] = [];
const originalGitBackup = ledger.gitBackup;

function mountTarget(): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

function makeStatus(overrides: Partial<GitBackupStatusDto> = {}): GitBackupStatusDto {
  return {
    statusVersion: 1,
    phase: 'idle',
    mutationsLocked: false,
    settings: {
      enabled: true,
      autoCommitDebounceSeconds: 30,
      autoSyncIntervalMinutes: 10,
    },
    gitAvailable: true,
    gitVersion: 'git version 2.47.0',
    repoInitialized: true,
    nestedInParentRepo: false,
    parentRepoRoot: null,
    branch: 'main',
    remoteName: 'origin',
    remoteUrl: 'git@github.com:demo/ledger.git',
    upstreamRef: 'origin/main',
    identityConfigured: true,
    userName: 'Alice',
    userEmail: 'alice@example.com',
    hasUncommittedChanges: false,
    ahead: 0,
    behind: 0,
    lastCommitAt: '2026-11-29T10:00:00Z',
    lastSyncAt: '2026-11-29T10:01:00Z',
    lastError: null,
    lastBackupBranch: null,
    divergence: null,
    ...overrides,
  };
}

afterEach(async () => {
  for (const inst of mounted.splice(0)) {
    try {
      await unmount(inst);
    } catch {
      // ignore
    }
  }
  ledger.gitBackup = originalGitBackup;
  ledger.gitBackupBusy = false;
  ledger.gitBackupModalOpen = false;
  ledger.gitBackupError = null;
  ledger.toasts = [];
  document.body.innerHTML = '';
});

describe('GitBackupBadge & GitBackupModal mounted Svelte 5 UI tests', () => {
  test('GitBackupBadge hides when disabled and renders distinct lock pills on divergence', () => {
    const target = mountTarget();
    ledger.gitBackup = makeStatus({
      phase: 'disabled',
      settings: { enabled: false, autoCommitDebounceSeconds: 30, autoSyncIntervalMinutes: 10 },
    });
    const inst = mount(GitBackupBadge, { target });
    mounted.push(inst);
    flushSync();

    expect(target.querySelector('[data-testid="git-backup-badge"]')).toBeNull();

    ledger.gitBackup = makeStatus({
      phase: 'diverged-mergeable',
      mutationsLocked: true,
    });
    flushSync();
    const mergeBadge = target.querySelector<HTMLButtonElement>('[data-testid="git-backup-badge"]');
    expect(mergeBadge).not.toBeNull();
    expect(mergeBadge!.textContent).toContain('Git Diverged · Mergeable');

    ledger.gitBackup = makeStatus({
      phase: 'diverged-conflict',
      mutationsLocked: true,
    });
    flushSync();
    expect(mergeBadge!.textContent).toContain('Git Conflict · Locked');
  });

  test('diverged-mergeable shows One-Click Merge & Push, commits, and invokes resolveGitConflict("merge")', async () => {
    ledger.gitBackup = makeStatus({
      phase: 'diverged-mergeable',
      mutationsLocked: true,
      ahead: 1,
      behind: 1,
      divergence: {
        localAhead: 1,
        remoteBehind: 1,
        localCommits: ['a111111 Add June groceries'],
        remoteCommits: ['b222222 Add May rent'],
        canAutoMerge: true,
        conflictKind: null,
        conflictedFiles: [],
        validationErrors: [],
      },
    });

    const resolveSpy = spyOn(ledger, 'resolveGitConflict').mockResolvedValue(makeStatus());

    const target = mountTarget();
    const inst = mount(GitBackupModal, { target });
    mounted.push(inst);
    flushSync();

    const banner = target.querySelector('[data-testid="git-lock-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Editing Is Locked Until Resolved');
    expect(banner!.textContent).toContain('Clean merge verified by Git & YAP ledger checks');
    expect(banner!.textContent).toContain('a111111 Add June groceries');
    expect(banner!.textContent).toContain('b222222 Add May rent');

    const mergeBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="git-resolve-merge-btn"]',
    );
    expect(mergeBtn).not.toBeNull();
    mergeBtn!.click();
    await tick();

    expect(resolveSpy).toHaveBeenCalledWith('merge');
    resolveSpy.mockRestore();
  });

  test('diverged-conflict hides One-Click Merge, displays conflict files & validation errors, and exposes external launchers', async () => {
    ledger.gitBackup = makeStatus({
      phase: 'diverged-conflict',
      mutationsLocked: true,
      ahead: 1,
      behind: 1,
      divergence: {
        localAhead: 1,
        remoteBehind: 1,
        localCommits: ['c333333 Edit dinner'],
        remoteCommits: ['d444444 Edit dinner on other laptop'],
        canAutoMerge: false,
        conflictKind: 'ledger-validation',
        conflictedFiles: ['journals/2026-05.toml'],
        validationErrors: ['journals/2026-07.toml: duplicate transaction id 400001'],
      },
    });

    const termSpy = spyOn(ledger, 'openWorkspaceInTerminal').mockResolvedValue();
    const folderSpy = spyOn(ledger, 'openWorkspaceInFolder').mockResolvedValue();

    const target = mountTarget();
    const inst = mount(GitBackupModal, { target });
    mounted.push(inst);
    flushSync();

    // One-Click Merge MUST NOT be rendered in diverged-conflict
    expect(target.querySelector('[data-testid="git-resolve-merge-btn"]')).toBeNull();

    const banner = target.querySelector('[data-testid="git-lock-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Editing Is Locked Until Resolved');

    const conflictFiles = target.querySelector('[data-testid="git-conflicted-files"]');
    expect(conflictFiles?.textContent).toContain('journals/2026-05.toml');

    const valErrors = target.querySelector('[data-testid="git-validation-errors"]');
    expect(valErrors?.textContent).toContain('duplicate transaction id 400001');

    expect(target.querySelector('[data-testid="git-recheck-btn"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="git-resolve-keep-local-btn"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="git-resolve-use-remote-btn"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('[data-testid="git-open-terminal-btn"]')!.click();
    target.querySelector<HTMLButtonElement>('[data-testid="git-open-folder-btn"]')!.click();
    await tick();

    expect(termSpy).toHaveBeenCalledTimes(1);
    expect(folderSpy).toHaveBeenCalledTimes(1);
    termSpy.mockRestore();
    folderSpy.mockRestore();
  });

  test('nested parent repo requires explicit confirmation and adjustable timers validate & save', async () => {
    ledger.gitBackup = makeStatus({
      phase: 'disabled',
      repoInitialized: false,
      nestedInParentRepo: true,
      parentRepoRoot: '/Users/demo/monorepo',
      settings: {
        enabled: false,
        autoCommitDebounceSeconds: 30,
        autoSyncIntervalMinutes: 10,
      },
    });

    const initSpy = spyOn(ledger, 'initGitBackup').mockResolvedValue(makeStatus());
    const updateSpy = spyOn(ledger, 'updateGitBackupSettings').mockImplementation(async (s) =>
      makeStatus({ settings: s }),
    );

    const target = mountTarget();
    const inst = mount(GitBackupModal, { target });
    mounted.push(inst);
    flushSync();

    // Nested repo warning blocks Initialize until checkbox is checked
    expect(target.querySelector('[data-testid="git-nested-repo-warning"]')?.textContent).toContain(
      '/Users/demo/monorepo',
    );
    const initBtn = target.querySelector<HTMLButtonElement>('[data-testid="git-init-btn"]')!;
    expect(initBtn.disabled).toBe(true);

    const nestedCheckbox = target.querySelector<HTMLInputElement>(
      '[data-testid="git-allow-nested-checkbox"]',
    )!;
    nestedCheckbox.click();
    flushSync();
    expect(initBtn.disabled).toBe(false);
    initBtn.click();
    await tick();
    expect(initSpy).toHaveBeenCalledWith(true);

    // Adjustable timers: out-of-range value disables Save, preset/custom valid values save cleanly
    const debounceInput = target.querySelector<HTMLInputElement>(
      '[data-testid="git-debounce-input"]',
    )!;
    const saveBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="git-save-settings-btn"]',
    )!;

    debounceInput.value = '3';
    debounceInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(saveBtn.disabled).toBe(true);

    target.querySelector<HTMLButtonElement>('[data-testid="git-debounce-preset-15"]')!.click();
    target.querySelector<HTMLButtonElement>('[data-testid="git-interval-preset-5"]')!.click();
    const enabledToggle = target.querySelector<HTMLInputElement>(
      '[data-testid="git-enabled-toggle"]',
    )!;
    if (!enabledToggle.checked) {
      enabledToggle.click();
    }
    flushSync();

    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    await tick();

    expect(updateSpy).toHaveBeenCalledWith({
      enabled: true,
      autoCommitDebounceSeconds: 15,
      autoSyncIntervalMinutes: 5,
    });

    initSpy.mockRestore();
    updateSpy.mockRestore();
  });

  test('behind > 0 displays ↓N alongside ↑N in GitBackupBadge and TopNav menu instead of Synced', () => {
    const badgeTarget = mountTarget();
    const navTarget = mountTarget();
    ledger.gitBackup = makeStatus({
      phase: 'idle',
      ahead: 0,
      behind: 3,
      hasUncommittedChanges: false,
    });

    const badgeInst = mount(GitBackupBadge, { target: badgeTarget });
    const navInst = mount(TopNav, { target: navTarget });
    mounted.push(badgeInst, navInst);
    flushSync();

    const badge = badgeTarget.querySelector<HTMLButtonElement>('[data-testid="git-backup-badge"]')!;
    expect(badge.textContent).toContain('Git ↓3');
    expect(badge.textContent).not.toContain('Synced');

    // Open TopNav workspace menu and inspect Git status label
    navTarget.querySelector<HTMLButtonElement>('[data-testid="workspace-menu-trigger"]')!.click();
    flushSync();
    const menuGitBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-menu-git-backup"]',
    )!;
    expect(menuGitBtn.textContent).toContain('↓3');
    expect(menuGitBtn.textContent).not.toContain('Synced');

    // Both ahead > 0 and behind > 0
    ledger.gitBackup = makeStatus({
      statusVersion: 2,
      phase: 'idle',
      ahead: 2,
      behind: 4,
      hasUncommittedChanges: false,
    });
    flushSync();
    expect(badge.textContent).toContain('Git ↑2 ↓4');
    expect(menuGitBtn.textContent).toContain('↑2 ↓4');
  });

  test('GitBackupModal shell-quotes remote & branch names in upstream setup command and handles detached HEAD', () => {
    const target = mountTarget();
    ledger.gitBackup = makeStatus({
      phase: 'needs-upstream',
      remoteName: "team's remote; echo pwn",
      branch: 'feat/my branch $(whoami)',
      upstreamRef: null,
    });

    const inst = mount(GitBackupModal, { target });
    mounted.push(inst);
    flushSync();

    const cmdEl = target.querySelector('[data-testid="git-upstream-hint-cmd"]');
    expect(cmdEl).not.toBeNull();
    expect(cmdEl!.textContent?.trim()).toBe(
      `git push -u 'team'\\''s remote; echo pwn' 'feat/my branch $(whoami)'`,
    );

    // Detached HEAD shows detached warning and branch-creation command instead of broken `HEAD (a1b2c3d)`
    ledger.gitBackup = makeStatus({
      statusVersion: 2,
      phase: 'needs-upstream',
      remoteName: 'origin',
      branch: 'HEAD (a1b2c3d)',
      upstreamRef: null,
    });
    flushSync();

    expect(target.querySelector('[data-testid="git-detached-head-hint"]')?.textContent).toContain(
      'Detached HEAD',
    );
    expect(target.querySelector('[data-testid="git-upstream-hint-cmd"]')!.textContent?.trim()).toBe(
      `git switch -c main && git push -u origin main`,
    );
  });
});
