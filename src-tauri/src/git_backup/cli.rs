use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use chrono::Local;
use ledger_workspace::{
    atomic_write_file, OpenOptions, WorkspaceManager, ACCOUNTS_TOML, BUDGET_ENVELOPES_TOML,
    PROJECTS_TOML, TAGS_TOML, WORKSPACE_TOML,
};
use thiserror::Error;

pub const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(15);
pub const NETWORK_GIT_TIMEOUT: Duration = Duration::from_secs(45);
pub const MAX_STREAM_CAPTURE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB per stream

#[derive(Debug, Error)]
pub enum GitCliError {
    #[error("System git binary was not found on PATH")]
    GitMissing,
    #[error("git {command} timed out after {seconds}s")]
    Timeout { command: String, seconds: u64 },
    #[error("git {command} was cancelled during shutdown")]
    Cancelled { command: String },
    #[error("Git authentication required: {0}")]
    AuthRequired(String),
    #[error("Remote rejected push (non-fast-forward): {0}")]
    RejectedNonFastForward(String),
    #[error("{0}")]
    UnsafeRepoState(String),
    #[error("git {command} failed: {stderr}")]
    CommandFailed {
        command: String,
        code: Option<i32>,
        stderr: String,
    },
    #[error("{0}")]
    Io(String),
}

#[derive(Debug, Clone)]
pub struct CommandOutput {
    pub status: ExitStatus,
    pub stdout: String,
    pub stdout_raw: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoTopology {
    pub repo_initialized: bool,
    pub nested_in_parent_repo: bool,
    pub parent_repo_root: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RepoInspection {
    pub has_head: bool,
    pub head_oid: Option<String>,
    pub is_detached_head: bool,
    pub branch: Option<String>,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub identity_configured: bool,
    pub tracking_remote: Option<String>,
    pub tracking_merge_ref: Option<String>,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub upstream_ref: Option<String>,
    pub upstream_oid: Option<String>,
    pub upstream_lookup_error: Option<String>,
    pub merge_head_oid: Option<String>,
    pub is_dirty: bool,
    pub in_progress_op: bool,
    pub unmerged_files: Vec<String>,
    pub ahead_behind: Option<(u32, u32)>,
    pub ahead_behind_error: Option<String>,
    pub local_commits: Vec<String>,
    pub remote_commits: Vec<String>,
    pub head_commit_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DryRunMergeOutcome {
    CleanAndValid,
    GitConflict { files: Vec<String> },
    LedgerValidationFailed { errors: Vec<String> },
    UnsupportedGit,
}

/// Locate the user's `git` executable via `PATH` and standard platform install locations.
pub fn resolve_git_binary() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) { "git.exe" } else { "git" };

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(unix)]
    let fallbacks: &[&str] = &[
        "/opt/homebrew/bin/git",
        "/usr/local/bin/git",
        "/usr/bin/git",
    ];

    #[cfg(windows)]
    let fallbacks: &[&str] = &[
        r"C:\Program Files\Git\cmd\git.exe",
        r"C:\Program Files (x86)\Git\cmd\git.exe",
    ];

    for raw in fallbacks {
        let p = PathBuf::from(raw);
        if p.is_file() {
            return Some(p);
        }
    }

    None
}

/// Inspect `.git` existence purely via `std::fs::metadata` without spawning `git` inside `root`
/// (prevents triggering repo-local `core.fsmonitor` or helpers before the user enables Git backup).
pub fn detect_repo_topology_fs(root: &Path) -> RepoTopology {
    let canon_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    if fs::metadata(canon_root.join(".git")).is_ok() {
        return RepoTopology {
            repo_initialized: true,
            nested_in_parent_repo: false,
            parent_repo_root: None,
        };
    }

    let mut cur = canon_root.parent();
    while let Some(dir) = cur {
        if fs::metadata(dir.join(".git")).is_ok() {
            return RepoTopology {
                repo_initialized: false,
                nested_in_parent_repo: true,
                parent_repo_root: Some(dir.display().to_string()),
            };
        }
        cur = dir.parent();
    }

    RepoTopology {
        repo_initialized: false,
        nested_in_parent_repo: false,
        parent_repo_root: None,
    }
}

/// Check whether `git --version` output indicates Git >= 2.38 (required for `git merge-tree --write-tree`).
pub fn supports_merge_tree_write_tree(version_str: &str) -> bool {
    parse_git_major_minor(version_str).is_some_and(|(major, minor)| (major, minor) >= (2, 38))
}

pub fn parse_git_major_minor(version_str: &str) -> Option<(u32, u32)> {
    for token in version_str.split_whitespace() {
        if !token.as_bytes().first().is_some_and(u8::is_ascii_digit) {
            continue;
        }
        let mut parts = token.split('.');
        let major_digits: String = parts
            .next()?
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        let minor_digits: String = parts
            .next()?
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let (Ok(major), Ok(minor)) = (major_digits.parse::<u32>(), minor_digits.parse::<u32>()) {
            return Some((major, minor));
        }
    }
    None
}

fn extract_first_command_program(cmd: &str) -> &str {
    let trimmed = cmd.trim_start();
    if let Some(rest) = trimmed.strip_prefix('"') {
        match rest.find('"') {
            Some(end) => &rest[..end],
            None => rest,
        }
    } else if let Some(rest) = trimmed.strip_prefix('\'') {
        match rest.find('\'') {
            Some(end) => &rest[..end],
            None => rest,
        }
    } else {
        match trimmed.find(char::is_whitespace) {
            Some(end) => &trimmed[..end],
            None => trimmed,
        }
    }
}

fn is_openssh_program(program: &str) -> bool {
    let base = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    base == "ssh" || base == "ssh.exe"
}

/// Validate and normalize `GIT_SSH_COMMAND` for non-interactive Git operations:
/// - Only injects OpenSSH `-o BatchMode=yes -o ConnectTimeout=15` when `GIT_SSH_COMMAND` is unset
///   or explicitly invokes OpenSSH (`ssh`, `ssh.exe`, `*/ssh`, `*\ssh.exe`).
/// - Rejects any `BatchMode=no` (or non-`yes` `BatchMode`) configuration so interactive prompts can
///   never slip through silently.
pub(crate) fn resolve_non_interactive_ssh_command(
    existing_env: Option<&str>,
) -> Result<String, GitCliError> {
    let Some(raw) = existing_env.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("ssh -o BatchMode=yes -o ConnectTimeout=15".to_string());
    };

    let lower = raw.to_ascii_lowercase();
    if lower.contains("batchmode") {
        let explicitly_yes = lower.contains("batchmode=yes") || lower.contains("batchmode yes");
        let has_no = lower.contains("batchmode=no") || lower.contains("batchmode no");
        if has_no || !explicitly_yes {
            return Err(GitCliError::Io(
                "GIT_SSH_COMMAND disables BatchMode (e.g. BatchMode=no); YAP requires non-interactive SSH (BatchMode=yes) for background Git operations."
                    .to_string(),
            ));
        }
    }

    let program = extract_first_command_program(raw);
    let has_shell_chaining = raw.contains([';', '|', '&', '\n']);
    if is_openssh_program(program) && !has_shell_chaining {
        let mut built = raw.to_string();
        if !lower.contains("batchmode") {
            built.push_str(" -o BatchMode=yes");
        }
        if !lower.contains("connecttimeout=") && !lower.contains("connecttimeout ") {
            built.push_str(" -o ConnectTimeout=15");
        }
        Ok(built)
    } else {
        Ok(raw.to_string())
    }
}

fn read_stream_bounded<R: Read>(
    mut reader: R,
    max_bytes: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut captured = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < max_bytes {
                    let take = n.min(max_bytes - captured.len());
                    captured.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
                // Keep draining past `max_bytes` to EOF so verbose git commands never deadlock
                // on a full OS pipe buffer.
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok((captured, truncated))
}

#[cfg(unix)]
fn terminate_process_tree(child: &mut Child) {
    extern "C" {
        fn kill(pid: std::os::raw::c_int, sig: std::os::raw::c_int) -> std::os::raw::c_int;
    }
    const SIGKILL: std::os::raw::c_int = 9;
    if let Ok(pgid) = std::os::raw::c_int::try_from(child.id()) {
        if pgid > 0 {
            // SAFETY: `child` was spawned with `process_group(0)` and has not been reaped yet,
            // so `-pgid` terminates the entire dedicated subprocess group cleanly.
            unsafe {
                let _ = kill(-pgid, SIGKILL);
            }
        }
    }
    let _ = child.kill();
}

#[cfg(windows)]
fn terminate_process_tree(child: &mut Child) {
    let pid = child.id().to_string();
    let _ = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

#[cfg(not(any(unix, windows)))]
fn terminate_process_tree(child: &mut Child) {
    let _ = child.kill();
}

fn is_auth_error_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "permission denied",
        "authentication failed",
        "host key verification failed",
        "terminal prompts disabled",
        "could not read username",
        "could not read password",
        "publickey",
        "bad credentials",
        "access denied",
        "http basic: access denied",
        "the requested url returned error: 401",
        "the requested url returned error: 403",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn is_non_fast_forward_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "[rejected]",
        "non-fast-forward",
        "fetch first",
        "tip of your current branch is behind",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn clean_cli_message(output: &CommandOutput) -> String {
    let err = output.stderr.trim();
    if !err.is_empty() {
        return err.to_string();
    }
    let out = output.stdout.trim();
    if !out.is_empty() {
        return out.to_string();
    }
    format!("exit status {}", output.status)
}

fn normalize_tracking_merge_ref(raw: &str) -> String {
    let t = raw.trim().trim_start_matches('+');
    if t.starts_with("refs/") {
        t.to_string()
    } else {
        format!("refs/heads/{t}")
    }
}

#[derive(Debug, Clone)]
pub struct GitRunner {
    git_bin: PathBuf,
    cancel_token: Option<Arc<AtomicBool>>,
}

impl GitRunner {
    pub fn resolve() -> Result<Self, GitCliError> {
        let git_bin = resolve_git_binary().ok_or(GitCliError::GitMissing)?;
        Ok(Self {
            git_bin,
            cancel_token: None,
        })
    }

    pub fn with_binary(git_bin: PathBuf) -> Self {
        Self {
            git_bin,
            cancel_token: None,
        }
    }

    /// Return a runner clone whose read-only and network commands abort promptly if `cancel` is set.
    /// Local mutating commands (`stage_and_commit`, `merge_*`, `reset_hard`) ignore `cancel` so a
    /// local `.git` write is never killed mid-operation.
    pub fn with_cancel_token(&self, cancel: Arc<AtomicBool>) -> Self {
        Self {
            git_bin: self.git_bin.clone(),
            cancel_token: Some(cancel),
        }
    }

    pub fn without_cancel_token(&self) -> Self {
        Self {
            git_bin: self.git_bin.clone(),
            cancel_token: None,
        }
    }

    pub fn run_raw(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &OsStr)],
        timeout: Duration,
    ) -> Result<CommandOutput, GitCliError> {
        self.run_raw_internal(cwd, args, extra_env, timeout, self.cancel_token.as_deref())
    }

    fn run_raw_uncancellable(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &OsStr)],
        timeout: Duration,
    ) -> Result<CommandOutput, GitCliError> {
        self.run_raw_internal(cwd, args, extra_env, timeout, None)
    }

    fn is_network_git_command(args: &[&str]) -> bool {
        matches!(
            args.first().copied(),
            Some("fetch" | "push" | "pull" | "ls-remote" | "clone")
        )
    }

    fn resolve_ssh_override_for_network(
        &self,
        cwd: &Path,
        extra_env: &[(&str, &OsStr)],
        cancel: Option<&AtomicBool>,
    ) -> Result<Option<String>, GitCliError> {
        let explicit_ssh_cmd = extra_env
            .iter()
            .rev()
            .find(|(k, _)| *k == "GIT_SSH_COMMAND")
            .and_then(|(_, v)| v.to_str())
            .map(str::to_owned)
            .or_else(|| std::env::var("GIT_SSH_COMMAND").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        if let Some(cmd) = explicit_ssh_cmd {
            return resolve_non_interactive_ssh_command(Some(&cmd)).map(Some);
        }

        let explicit_git_ssh: Option<OsString> = extra_env
            .iter()
            .rev()
            .find(|(k, _)| *k == "GIT_SSH")
            .map(|(_, v)| v.to_os_string())
            .or_else(|| std::env::var_os("GIT_SSH"))
            .filter(|v| !v.is_empty());

        if let Some(git_ssh) = explicit_git_ssh {
            // `GIT_SSH` is executed directly by Git (not via a shell). Compare the raw OS string
            // without trimming or UTF-8 loss: only bare `ssh` / `ssh.exe` gets OpenSSH flags;
            // every other configured executable path (including trailing spaces or non-UTF-8
            // bytes) is passed through to Git unchanged.
            if git_ssh == OsStr::new("ssh") || git_ssh == OsStr::new("ssh.exe") {
                let bare = git_ssh.to_str().unwrap_or("ssh");
                return resolve_non_interactive_ssh_command(Some(bare)).map(Some);
            }
            return Ok(None);
        }

        // Respect repo/global `core.sshCommand` if configured (queries `git config`, a non-network command).
        if let Ok(cfg_out) = self.run_raw_internal(
            cwd,
            &["config", "--get", "core.sshCommand"],
            &[],
            LOCAL_GIT_TIMEOUT,
            cancel,
        ) {
            if cfg_out.status.success() {
                if let Some(configured) = non_empty_trimmed(&cfg_out.stdout) {
                    return resolve_non_interactive_ssh_command(Some(&configured)).map(Some);
                }
            }
        }

        resolve_non_interactive_ssh_command(None).map(Some)
    }

    fn run_raw_internal(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &OsStr)],
        timeout: Duration,
        cancel: Option<&AtomicBool>,
    ) -> Result<CommandOutput, GitCliError> {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err(GitCliError::Cancelled {
                command: args.join(" "),
            });
        }

        let ssh_override = if Self::is_network_git_command(args) {
            self.resolve_ssh_override_for_network(cwd, extra_env, cancel)?
        } else {
            None
        };

        let cmd_label = args.first().copied().unwrap_or("git").to_string();
        let mut cmd = Command::new(&self.git_bin);
        cmd.current_dir(cwd)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("LC_ALL", "C");

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        for (k, v) in extra_env {
            if *k != "GIT_SSH_COMMAND" || ssh_override.is_none() {
                cmd.env(k, v);
            }
        }
        if let Some(ssh_cmd) = ssh_override {
            cmd.env("GIT_SSH_COMMAND", ssh_cmd);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| GitCliError::Io(format!("failed to spawn git {cmd_label}: {e}")))?;

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        let (out_tx, out_rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let res = match stdout_pipe {
                Some(p) => read_stream_bounded(p, MAX_STREAM_CAPTURE_BYTES),
                None => Ok((Vec::new(), false)),
            };
            let _ = out_tx.send(res);
        });

        let (err_tx, err_rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let res = match stderr_pipe {
                Some(p) => read_stream_bounded(p, MAX_STREAM_CAPTURE_BYTES),
                None => Ok((Vec::new(), false)),
            };
            let _ = err_tx.send(res);
        });

        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                        terminate_process_tree(&mut child);
                        let _ = child.wait();
                        let _ = out_rx.recv_timeout(Duration::from_millis(50));
                        let _ = err_rx.recv_timeout(Duration::from_millis(50));
                        return Err(GitCliError::Cancelled {
                            command: args.join(" "),
                        });
                    }
                    if Instant::now() >= deadline {
                        terminate_process_tree(&mut child);
                        let _ = child.wait();
                        // Do not block indefinitely if a detached grandchild inherited pipe fds.
                        let _ = out_rx.recv_timeout(Duration::from_millis(50));
                        let _ = err_rx.recv_timeout(Duration::from_millis(50));
                        return Err(GitCliError::Timeout {
                            command: args.join(" "),
                            seconds: timeout.as_secs(),
                        });
                    }
                    thread::sleep(Duration::from_millis(15));
                }
                Err(e) => {
                    terminate_process_tree(&mut child);
                    let _ = child.wait();
                    let _ = out_rx.recv_timeout(Duration::from_millis(50));
                    let _ = err_rx.recv_timeout(Duration::from_millis(50));
                    return Err(GitCliError::Io(format!("failed waiting on git: {e}")));
                }
            }
        };

        let (stdout_bytes, stdout_truncated) = out_rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|e| {
                GitCliError::Io(format!(
                    "failed capturing stdout from git {cmd_label} (pipe reader {e})"
                ))
            })?
            .map_err(|e| {
                GitCliError::Io(format!("failed reading stdout from git {cmd_label}: {e}"))
            })?;
        let stderr_bytes = err_rx
            .recv_timeout(Duration::from_secs(2))
            .ok()
            .and_then(Result::ok)
            .map(|(b, _)| b)
            .unwrap_or_default();

        Ok(CommandOutput {
            status,
            stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
            stdout_raw: stdout_bytes,
            stdout_truncated,
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        })
    }

    fn run_checked(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &OsStr)],
        timeout: Duration,
    ) -> Result<CommandOutput, GitCliError> {
        let out = self.run_raw(cwd, args, extra_env, timeout)?;
        if out.status.success() {
            Ok(out)
        } else {
            Err(GitCliError::CommandFailed {
                command: args.join(" "),
                code: out.status.code(),
                stderr: clean_cli_message(&out),
            })
        }
    }

    fn run_checked_uncancellable(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &OsStr)],
        timeout: Duration,
    ) -> Result<CommandOutput, GitCliError> {
        let out = self.run_raw_uncancellable(cwd, args, extra_env, timeout)?;
        if out.status.success() {
            Ok(out)
        } else {
            Err(GitCliError::CommandFailed {
                command: args.join(" "),
                code: out.status.code(),
                stderr: clean_cli_message(&out),
            })
        }
    }

    pub fn version(&self, cwd: &Path) -> Result<String, GitCliError> {
        let out = self.run_checked(cwd, &["--version"], &[], LOCAL_GIT_TIMEOUT)?;
        Ok(out.stdout.trim().to_string())
    }

    /// Detect whether `root` is itself a Git repo toplevel, nested inside a parent Git repo, or uninitialized.
    pub fn detect_repo_topology(&self, root: &Path) -> Result<RepoTopology, GitCliError> {
        let out = self.run_raw(
            root,
            &["rev-parse", "--show-toplevel"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if !out.status.success() {
            return Ok(RepoTopology {
                repo_initialized: false,
                nested_in_parent_repo: false,
                parent_repo_root: None,
            });
        }
        let raw_top = PathBuf::from(out.stdout.trim());
        let canon_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        let canon_top = raw_top.canonicalize().unwrap_or(raw_top);

        if canon_top == canon_root {
            Ok(RepoTopology {
                repo_initialized: true,
                nested_in_parent_repo: false,
                parent_repo_root: None,
            })
        } else {
            Ok(RepoTopology {
                repo_initialized: false,
                nested_in_parent_repo: true,
                parent_repo_root: Some(canon_top.display().to_string()),
            })
        }
    }

    pub fn init_repo(&self, root: &Path) -> Result<(), GitCliError> {
        self.run_checked_uncancellable(root, &["init"], &[], LOCAL_GIT_TIMEOUT)?;
        ensure_gitignore(root, true)?;
        Ok(())
    }

    pub fn inspect_repo(&self, root: &Path) -> Result<RepoInspection, GitCliError> {
        let head_out = self.run_raw(
            root,
            &["rev-parse", "--verify", "-q", "HEAD"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        let has_head = head_out.status.success();
        let head_oid = if has_head {
            non_empty_trimmed(&head_out.stdout)
        } else {
            None
        };

        let sym_branch = self.run_raw(
            root,
            &["symbolic-ref", "-q", "--short", "HEAD"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        let attached_branch = if sym_branch.status.success() {
            non_empty_trimmed(&sym_branch.stdout)
        } else {
            None
        };
        let is_detached_head = attached_branch.is_none();

        let branch = if let Some(ref b) = attached_branch {
            Some(b.clone())
        } else if has_head {
            let short_sha = self.run_raw(
                root,
                &["rev-parse", "--short", "HEAD"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            non_empty_trimmed(&short_sha.stdout).map(|sha| format!("HEAD ({sha})"))
        } else {
            None
        };

        let user_name = self
            .run_raw(root, &["config", "--get", "user.name"], &[], LOCAL_GIT_TIMEOUT)
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| non_empty_trimmed(&o.stdout));
        let user_email = self
            .run_raw(
                root,
                &["config", "--get", "user.email"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| non_empty_trimmed(&o.stdout));
        let identity_configured = user_name.is_some() && user_email.is_some();

        let (tracking_remote, tracking_merge_ref) = if let Some(ref b) = attached_branch {
            let remote_key = format!("branch.{b}.remote");
            let merge_key = format!("branch.{b}.merge");
            let tr = self
                .run_raw(root, &["config", "--get", &remote_key], &[], LOCAL_GIT_TIMEOUT)
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| non_empty_trimmed(&o.stdout));
            let tm = self
                .run_raw(root, &["config", "--get", &merge_key], &[], LOCAL_GIT_TIMEOUT)
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| non_empty_trimmed(&o.stdout))
                .map(|m| normalize_tracking_merge_ref(&m));
            (tr, tm)
        } else {
            (None, None)
        };

        let remotes_out = self.run_raw(root, &["remote"], &[], LOCAL_GIT_TIMEOUT)?;
        let remote_list: Vec<&str> = if remotes_out.status.success() {
            remotes_out
                .stdout
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect()
        } else {
            Vec::new()
        };

        let remote_name = if let Some(ref tr) = tracking_remote {
            Some(tr.clone())
        } else if remote_list.contains(&"origin") {
            Some("origin".to_string())
        } else {
            remote_list.first().map(|s| (*s).to_string())
        };

        let remote_url = match remote_name.as_deref() {
            Some(r) if r != "." && !r.starts_with('-') => self
                .run_raw(root, &["remote", "get-url", r], &[], LOCAL_GIT_TIMEOUT)
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| non_empty_trimmed(&o.stdout)),
            _ => None,
        };

        let mut upstream_lookup_error: Option<String> = None;
        let has_tracking_config = tracking_remote.is_some() && tracking_merge_ref.is_some();
        let upstream_ref = if attached_branch.is_some() {
            let out = self.run_raw(
                root,
                &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            if out.status.success() {
                non_empty_trimmed(&out.stdout)
            } else {
                let lower = out.stderr.to_ascii_lowercase();
                let is_unconfigured = !has_tracking_config
                    && (lower.contains("no upstream configured")
                        || lower.contains("does not point to a branch")
                        || (!has_head && lower.contains("no such branch")));
                if !is_unconfigured {
                    upstream_lookup_error = Some(format!(
                        "Failed to resolve upstream tracking branch: {}",
                        clean_cli_message(&out)
                    ));
                }
                None
            }
        } else {
            None
        };

        let upstream_oid = if upstream_ref.is_some() {
            let out = self.run_raw(
                root,
                &["rev-parse", "--verify", "-q", "@{u}"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            if out.status.success() {
                non_empty_trimmed(&out.stdout)
            } else {
                upstream_lookup_error = Some(format!(
                    "Failed to resolve upstream commit OID: {}",
                    clean_cli_message(&out)
                ));
                None
            }
        } else {
            None
        };

        let is_dirty = self.is_dirty(root)?;

        let git_dir = self.resolve_git_dir(root)?;
        let merge_head_oid = fs::read_to_string(git_dir.join("MERGE_HEAD"))
            .ok()
            .and_then(|s| non_empty_trimmed(&s));
        let unmerged_out = self.run_raw(
            root,
            &["diff", "-z", "--name-only", "--diff-filter=U"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        let unmerged_files: Vec<String> = if unmerged_out.status.success() {
            unmerged_out
                .stdout
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        } else {
            Vec::new()
        };

        let in_progress_op = !unmerged_files.is_empty()
            || [
                "MERGE_HEAD",
                "REBASE_HEAD",
                "rebase-merge",
                "rebase-apply",
                "CHERRY_PICK_HEAD",
            ]
            .iter()
            .any(|marker| git_dir.join(marker).exists());

        let mut ahead_behind: Option<(u32, u32)> = None;
        let mut ahead_behind_error: Option<String> = None;
        let mut local_commits = Vec::new();
        let mut remote_commits = Vec::new();

        if has_head && upstream_ref.is_some() {
            let counts = self.run_raw(
                root,
                &["rev-list", "--left-right", "--count", "HEAD...@{u}"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            if counts.status.success() {
                let mut nums = counts.stdout.split_whitespace();
                match (
                    nums.next().and_then(|s| s.parse::<u32>().ok()),
                    nums.next().and_then(|s| s.parse::<u32>().ok()),
                ) {
                    (Some(a), Some(b)) => {
                        ahead_behind = Some((a, b));
                        if a > 0 {
                            if let Ok(log_out) = self.run_raw(
                                root,
                                &["log", "--oneline", "-n", "5", "@{u}..HEAD"],
                                &[],
                                LOCAL_GIT_TIMEOUT,
                            ) {
                                if log_out.status.success() {
                                    local_commits = log_out
                                        .stdout
                                        .lines()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned)
                                        .collect();
                                }
                            }
                        }
                        if b > 0 {
                            if let Ok(log_out) = self.run_raw(
                                root,
                                &["log", "--oneline", "-n", "5", "HEAD..@{u}"],
                                &[],
                                LOCAL_GIT_TIMEOUT,
                            ) {
                                if log_out.status.success() {
                                    remote_commits = log_out
                                        .stdout
                                        .lines()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned)
                                        .collect();
                                }
                            }
                        }
                    }
                    _ => {
                        ahead_behind_error = Some(format!(
                            "Failed to parse ahead/behind counts from git rev-list: {:?}",
                            counts.stdout.trim()
                        ));
                    }
                }
            } else {
                ahead_behind_error = Some(format!(
                    "Failed to compare HEAD against upstream: {}",
                    clean_cli_message(&counts)
                ));
            }
        }

        let head_commit_at = if has_head {
            self.run_raw(
                root,
                &["log", "-1", "--format=%cI", "HEAD"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| non_empty_trimmed(&o.stdout))
        } else {
            None
        };

        Ok(RepoInspection {
            has_head,
            head_oid,
            is_detached_head,
            branch,
            user_name,
            user_email,
            identity_configured,
            tracking_remote,
            tracking_merge_ref,
            remote_name,
            remote_url,
            upstream_ref,
            upstream_oid,
            upstream_lookup_error,
            merge_head_oid,
            is_dirty,
            in_progress_op,
            unmerged_files,
            ahead_behind,
            ahead_behind_error,
            local_commits,
            remote_commits,
            head_commit_at,
        })
    }

    pub fn resolve_git_dir(&self, root: &Path) -> Result<PathBuf, GitCliError> {
        let out = self.run_checked(root, &["rev-parse", "--git-dir"], &[], LOCAL_GIT_TIMEOUT)?;
        let raw = PathBuf::from(out.stdout.trim());
        if raw.is_absolute() {
            Ok(raw)
        } else {
            Ok(root.join(raw))
        }
    }

    pub fn is_dirty(&self, root: &Path) -> Result<bool, GitCliError> {
        let out = self.run_checked(
            root,
            &["status", "--porcelain", "--untracked-files=all"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        Ok(!out.stdout.trim().is_empty())
    }

    pub fn rev_parse_head(&self, root: &Path) -> Result<String, GitCliError> {
        let out = self.run_checked(root, &["rev-parse", "HEAD"], &[], LOCAL_GIT_TIMEOUT)?;
        Ok(out.stdout.trim().to_string())
    }

    /// Fail if `.ledger-state/` is tracked in `.git/index` so YAP's active `.ledger-state/app.lock`
    /// is never staged, committed, unlinked, or overwritten.
    pub fn ensure_ledger_state_untracked_in_index(&self, root: &Path) -> Result<(), GitCliError> {
        let out = self.run_checked(
            root,
            &["ls-files", "-z", "--", ".ledger-state"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if out.stdout.split('\0').any(|s| !s.is_empty()) {
            return Err(GitCliError::UnsafeRepoState(
                "'.ledger-state/' is tracked in the Git index, which would clobber YAP's workspace lock (.ledger-state/app.lock). Run `git rm -r --cached .ledger-state` in your terminal before syncing."
                    .to_string(),
            ));
        }
        Ok(())
    }

    /// Fail if `.ledger-state/` is tracked in `git_ref` (e.g. `HEAD` or `@{u}`) before merging or resetting.
    pub fn ensure_ledger_state_untracked_in_ref(
        &self,
        root: &Path,
        git_ref: &str,
    ) -> Result<(), GitCliError> {
        let out = self.run_checked(
            root,
            &["ls-tree", "-r", "-z", "--name-only", git_ref, "--", ".ledger-state"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if out.stdout.split('\0').any(|s| !s.is_empty()) {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Ref '{git_ref}' tracks '.ledger-state/', which would clobber YAP's workspace lock (.ledger-state/app.lock). Run `git rm -r --cached .ledger-state` and commit before syncing or resetting."
            )));
        }
        Ok(())
    }

    /// Verify that existing managed ledger files (`workspace.toml`, `accounts.toml`,
    /// `metadata/*.toml`, `journals/*.toml`, `prices/*.toml`, `budgets/**/*.toml`) are not excluded by `.gitignore`.
    pub fn ensure_managed_files_not_ignored(&self, root: &Path) -> Result<(), GitCliError> {
        let managed = collect_existing_managed_rel_paths(root);
        if managed.is_empty() {
            return Ok(());
        }

        let mut ignored = BTreeSet::new();
        for chunk in managed.chunks(64) {
            let mut args = vec!["check-ignore", "--no-index", "--"];
            for rel in chunk {
                args.push(rel.as_str());
            }
            let out = self.run_raw(root, &args, &[], LOCAL_GIT_TIMEOUT)?;
            match out.status.code() {
                Some(0) => {
                    for p in out.stdout.lines().map(str::trim).filter(|s| !s.is_empty()) {
                        ignored.insert(p.to_owned());
                    }
                }
                Some(1) => {}
                other => {
                    return Err(GitCliError::CommandFailed {
                        command: "check-ignore --no-index".to_string(),
                        code: other,
                        stderr: clean_cli_message(&out),
                    });
                }
            }
        }

        if !ignored.is_empty() {
            let listed: Vec<_> = ignored.into_iter().take(5).collect();
            return Err(GitCliError::UnsafeRepoState(format!(
                "Managed ledger files are excluded by .gitignore or Git ignore rules ({}). Update .gitignore so workspace.toml, accounts.toml, journals/*.toml, prices/*.toml, metadata/*.toml, and budgets/**/*.toml are backed up.",
                listed.join(", ")
            )));
        }
        Ok(())
    }

    /// Reject option-like remotes, local `.` tracking pseudo-remotes, and `remote.<name>.mirror=true`.
    pub fn ensure_not_mirror_remote(&self, root: &Path, remote: &str) -> Result<(), GitCliError> {
        let trimmed = remote.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Invalid Git remote name '{remote}'."
            )));
        }
        if trimmed == "." {
            return Err(GitCliError::UnsafeRepoState(
                "Branch tracks local repository '.' rather than a named remote; configure a named Git remote for sync."
                    .to_string(),
            ));
        }

        let key = format!("remote.{trimmed}.mirror");
        let out = self.run_raw(
            root,
            &["config", "--bool", "--get", &key],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if out.status.success() && out.stdout.trim().eq_ignore_ascii_case("true") {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Remote '{trimmed}' is configured with mirror=true ({key}=true). YAP refuses to sync with mirror remotes to avoid overwriting backup branches or remote refs."
            )));
        }
        Ok(())
    }

    /// Stage all non-ignored workspace changes (explicitly excluding `.ledger-state`) and commit
    /// if there are staged changes. Refuses detached `HEAD`, tracked `.ledger-state/`, and ignored
    /// managed ledger files.
    pub fn stage_and_commit(&self, root: &Path, message: &str) -> Result<bool, GitCliError> {
        let sym = self.run_raw_uncancellable(
            root,
            &["symbolic-ref", "-q", "HEAD"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if !sym.status.success() {
            return Err(GitCliError::UnsafeRepoState(
                "Repository is on a detached HEAD; refusing to create orphaned commits. Check out a branch first."
                    .to_string(),
            ));
        }

        ensure_gitignore(root, false)?;
        self.ensure_ledger_state_untracked_in_index(root)?;
        let has_head = self
            .run_raw_uncancellable(
                root,
                &["rev-parse", "--verify", "-q", "HEAD"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?
            .status
            .success();
        if has_head {
            self.ensure_ledger_state_untracked_in_ref(root, "HEAD")?;
        }
        self.ensure_managed_files_not_ignored(root)?;

        if !self.is_dirty(root)? {
            return Ok(false);
        }
        self.run_checked_uncancellable(
            root,
            &[
                "add",
                "-A",
                "--",
                ".",
                ":(exclude).[l]edger-state",
                ":(exclude).[l]edger-state/**",
            ],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        self.ensure_ledger_state_untracked_in_index(root)?;

        let out = self.run_raw_uncancellable(
            root,
            &["commit", "-m", message],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if out.status.success() {
            return Ok(true);
        }
        let combined = format!("{}\n{}", out.stdout, out.stderr);
        if combined.to_ascii_lowercase().contains("nothing to commit") {
            return Ok(false);
        }
        Err(GitCliError::CommandFailed {
            command: "commit".to_string(),
            code: out.status.code(),
            stderr: clean_cli_message(&out),
        })
    }

    /// Capture a lossless recovery snapshot of the live working tree (excluding `.ledger-state`)
    /// into a verified `yap-backup/{prefix}-{timestamp}` branch using a temporary `GIT_INDEX_FILE`
    /// and `git -c commit.gpgsign=false commit-tree` with fallback author/committer identity.
    ///
    /// Never touches `.git/index`, `HEAD`, `MERGE_HEAD`, or any working-tree files, and works even
    /// when Git identity is unconfigured, signing/pre-commit hooks exist, or an unmerged conflict is active.
    pub fn capture_working_tree_recovery_branch(
        &self,
        root: &Path,
        prefix: &str,
        message: &str,
        incoming_overwrite_ref: Option<&str>,
    ) -> Result<String, GitCliError> {
        let temp_dir = tempfile::tempdir()
            .map_err(|e| GitCliError::Io(format!("failed to create recovery temp dir: {e}")))?;
        let temp_index = temp_dir.path().join("recovery-index");
        let index_env_val = OsString::from(&temp_index);

        let head_out = self.run_raw_uncancellable(
            root,
            &["rev-parse", "--verify", "-q", "HEAD"],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        let head_oid = if head_out.status.success() {
            non_empty_trimmed(&head_out.stdout)
        } else {
            None
        };

        let index_env = [("GIT_INDEX_FILE", index_env_val.as_os_str())];

        if let Some(ref h_oid) = head_oid {
            self.run_checked_uncancellable(
                root,
                &["read-tree", h_oid],
                &index_env,
                LOCAL_GIT_TIMEOUT,
            )?;
            // Ensure `.ledger-state` is stripped from the temporary index even if `HEAD` tracked it.
            let _ = self.run_raw_uncancellable(
                root,
                &[
                    "rm",
                    "-r",
                    "--cached",
                    "--ignore-unmatch",
                    "--",
                    ".ledger-state",
                ],
                &index_env,
                LOCAL_GIT_TIMEOUT,
            )?;
        }

        self.run_checked_uncancellable(
            root,
            &[
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.safecrlf=false",
                "add",
                "-A",
                "--",
                ".",
                ":(exclude).[l]edger-state",
                ":(exclude).[l]edger-state/**",
            ],
            &index_env,
            LOCAL_GIT_TIMEOUT,
        )?;

        // Re-hash live regular files with `--no-filters` so `.gitattributes` / CRLF conversion
        // can NEVER alter recovery bytes.
        let staged_entries = self.run_checked_uncancellable(
            root,
            &["ls-files", "-s", "-z"],
            &index_env,
            LOCAL_GIT_TIMEOUT,
        )?;
        if staged_entries.stdout_truncated || staged_entries.stdout_raw.len() >= MAX_STREAM_CAPTURE_BYTES {
            return Err(GitCliError::UnsafeRepoState(
                "Repository index listing exceeded recovery capture buffer; aborting reset to avoid incomplete snapshot."
                    .to_string(),
            ));
        }
        let staged_stdout = std::str::from_utf8(&staged_entries.stdout_raw).map_err(|_| {
            GitCliError::UnsafeRepoState(
                "Repository index contains a non-UTF-8 path that cannot be verified for recovery; aborting reset."
                    .to_string(),
            )
        })?;
        for entry in staged_stdout.split('\0').filter(|s| !s.is_empty()) {
            let Some((meta, rel_path)) = entry.split_once('\t') else {
                continue;
            };
            let mut parts = meta.split_whitespace();
            let (Some(mode), Some(staged_oid)) = (parts.next(), parts.next()) else {
                continue;
            };
            if mode != "100644" && mode != "100755" {
                continue;
            }
            let abs_path = root.join(rel_path);
            let Ok(fs_meta) = fs::symlink_metadata(&abs_path) else {
                continue;
            };
            if !fs_meta.file_type().is_file() {
                continue;
            }
            let abs_str = abs_path.to_str().ok_or_else(|| {
                GitCliError::Io(format!(
                    "non-UTF-8 path during recovery snapshot: {}",
                    abs_path.display()
                ))
            })?;
            let raw_hash_out = self.run_checked_uncancellable(
                root,
                &["hash-object", "--no-filters", "-w", "--", abs_str],
                &index_env,
                LOCAL_GIT_TIMEOUT,
            )?;
            let raw_oid = raw_hash_out.stdout.trim();
            if raw_oid.is_empty() || !raw_oid.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(GitCliError::Io(format!(
                    "git hash-object returned invalid blob OID for {rel_path}"
                )));
            }
            if raw_oid != staged_oid {
                let cacheinfo = format!("{mode},{raw_oid},{rel_path}");
                self.run_checked_uncancellable(
                    root,
                    &["update-index", "--cacheinfo", &cacheinfo],
                    &index_env,
                    LOCAL_GIT_TIMEOUT,
                )?;
            }
        }

        // Also guarantee every live managed ledger file AND any live entry that `reset --hard`
        // to `incoming_overwrite_ref` would overwrite or displace (ignored files, ignored symlinks,
        // ignored directories displaced by a remote file, or ignored files/symlinks displaced by a
        // remote directory) is captured byte-for-byte with `--no-filters`. Any uncapturable
        // displaced entry aborts cleanly before any destructive operation runs.
        let mut staged_paths: std::collections::HashSet<String> = staged_stdout
            .split('\0')
            .filter_map(|e| e.split_once('\t').map(|(_, p)| p.to_string()))
            .collect();
        let mut extra_must_capture = collect_existing_managed_rel_paths(root);
        if let Some(target_ref) = incoming_overwrite_ref {
            let target_files = self.run_checked_uncancellable(
                root,
                &["ls-tree", "-r", "-z", "--name-only", target_ref],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            if target_files.stdout_truncated || target_files.stdout_raw.len() >= MAX_STREAM_CAPTURE_BYTES {
                return Err(GitCliError::UnsafeRepoState(
                    "Incoming tree listing exceeded recovery capture buffer; aborting reset to avoid incomplete snapshot."
                        .to_string(),
                ));
            }
            let target_stdout = std::str::from_utf8(&target_files.stdout_raw).map_err(|_| {
                GitCliError::UnsafeRepoState(
                    "Incoming Git tree contains a non-UTF-8 path that cannot be safely inspected for displaced local files; aborting reset."
                        .to_string(),
                )
            })?;
            for rel in target_stdout.split('\0').filter(|s| !s.is_empty()) {
                if rel != ".ledger-state" && !rel.starts_with(".ledger-state/") {
                    collect_displaced_live_entries(root, rel, &mut extra_must_capture)?;
                }
            }
        }
        let symlink_payload_path = temp_dir.path().join("symlink-target.bin");
        for rel_path in extra_must_capture {
            if staged_paths.contains(&rel_path) {
                continue;
            }
            let abs_path = root.join(&rel_path);
            let fs_meta = match fs::symlink_metadata(&abs_path) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    return Err(GitCliError::Io(format!(
                        "failed inspecting displaced path '{rel_path}' for recovery: {e}"
                    )));
                }
            };
            let ft = fs_meta.file_type();
            let (mode, raw_oid) = if ft.is_file() {
                let abs_str = abs_path.to_str().ok_or_else(|| {
                    GitCliError::Io(format!(
                        "non-UTF-8 path during recovery snapshot: {}",
                        abs_path.display()
                    ))
                })?;
                let raw_hash_out = self.run_checked_uncancellable(
                    root,
                    &["hash-object", "--no-filters", "-w", "--", abs_str],
                    &index_env,
                    LOCAL_GIT_TIMEOUT,
                )?;
                let oid = raw_hash_out.stdout.trim().to_string();
                let mode = file_git_mode(&fs_meta);
                (mode, oid)
            } else if ft.is_symlink() {
                let target = fs::read_link(&abs_path).map_err(|e| {
                    GitCliError::Io(format!(
                        "failed reading symlink target for recovery '{rel_path}': {e}"
                    ))
                })?;
                let target_bytes = os_str_to_raw_bytes(target.as_os_str())?;
                fs::write(&symlink_payload_path, &target_bytes).map_err(|e| {
                    GitCliError::Io(format!(
                        "failed writing temp symlink payload for '{rel_path}': {e}"
                    ))
                })?;
                let payload_str = symlink_payload_path.to_str().ok_or_else(|| {
                    GitCliError::Io("non-UTF-8 temp symlink payload path".to_string())
                })?;
                let raw_hash_out = self.run_checked_uncancellable(
                    root,
                    &["hash-object", "--no-filters", "-w", "--", payload_str],
                    &index_env,
                    LOCAL_GIT_TIMEOUT,
                )?;
                let oid = raw_hash_out.stdout.trim().to_string();
                ("120000", oid)
            } else {
                return Err(GitCliError::UnsafeRepoState(format!(
                    "Cannot safely archive non-regular displaced path '{rel_path}' into recovery branch; aborting reset."
                )));
            };
            if raw_oid.is_empty() || !raw_oid.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(GitCliError::Io(format!(
                    "git hash-object returned invalid blob OID for '{rel_path}'"
                )));
            }
            let cacheinfo = format!("{mode},{raw_oid},{rel_path}");
            self.run_checked_uncancellable(
                root,
                &["update-index", "--add", "--cacheinfo", &cacheinfo],
                &index_env,
                LOCAL_GIT_TIMEOUT,
            )?;
            staged_paths.insert(rel_path);
        }

        let write_tree_out = self.run_checked_uncancellable(
            root,
            &["write-tree"],
            &index_env,
            LOCAL_GIT_TIMEOUT,
        )?;
        let tree_oid = write_tree_out
            .stdout
            .trim()
            .to_string();
        if tree_oid.is_empty() || !tree_oid.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(GitCliError::Io(format!(
                "git write-tree returned invalid tree OID: {:?}",
                write_tree_out.stdout
            )));
        }

        let fallback_name = self
            .run_raw_uncancellable(root, &["config", "--get", "user.name"], &[], LOCAL_GIT_TIMEOUT)
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| non_empty_trimmed(&o.stdout))
            .unwrap_or_else(|| "YAP Recovery".to_string());
        let fallback_email = self
            .run_raw_uncancellable(
                root,
                &["config", "--get", "user.email"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| non_empty_trimmed(&o.stdout))
            .unwrap_or_else(|| "yap-recovery@localhost".to_string());

        let author_name = OsString::from(
            std::env::var("GIT_AUTHOR_NAME")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_name.clone()),
        );
        let author_email = OsString::from(
            std::env::var("GIT_AUTHOR_EMAIL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_email.clone()),
        );
        let committer_name = OsString::from(
            std::env::var("GIT_COMMITTER_NAME")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(fallback_name),
        );
        let committer_email = OsString::from(
            std::env::var("GIT_COMMITTER_EMAIL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(fallback_email),
        );

        let commit_env = [
            ("GIT_INDEX_FILE", index_env_val.as_os_str()),
            ("GIT_AUTHOR_NAME", author_name.as_os_str()),
            ("GIT_AUTHOR_EMAIL", author_email.as_os_str()),
            ("GIT_COMMITTER_NAME", committer_name.as_os_str()),
            ("GIT_COMMITTER_EMAIL", committer_email.as_os_str()),
        ];

        let mut commit_args = vec!["-c", "commit.gpgsign=false", "commit-tree", &tree_oid];
        if let Some(ref h_oid) = head_oid {
            commit_args.push("-p");
            commit_args.push(h_oid);
        }
        commit_args.push("-m");
        commit_args.push(message);

        let commit_out =
            self.run_checked_uncancellable(root, &commit_args, &commit_env, LOCAL_GIT_TIMEOUT)?;
        let commit_oid = commit_out.stdout.trim().to_string();
        if commit_oid.is_empty() || !commit_oid.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(GitCliError::Io(format!(
                "git commit-tree returned invalid commit OID: {:?}",
                commit_out.stdout
            )));
        }

        let branch_name = self.create_backup_branch(root, prefix, &commit_oid)?;
        let verify_ref = format!("refs/heads/{branch_name}");
        let verified = self.run_checked_uncancellable(
            root,
            &["rev-parse", "--verify", &verify_ref],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if verified.stdout.trim() != commit_oid {
            return Err(GitCliError::Io(format!(
                "recovery branch {branch_name} verification mismatch (expected {commit_oid}, got {})",
                verified.stdout.trim()
            )));
        }
        let verify_tree_ref = format!("{verify_ref}^{{tree}}");
        let verified_tree = self.run_checked_uncancellable(
            root,
            &["rev-parse", "--verify", &verify_tree_ref],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if verified_tree.stdout.trim() != tree_oid {
            return Err(GitCliError::Io(format!(
                "recovery branch {branch_name} tree mismatch (expected {tree_oid}, got {})",
                verified_tree.stdout.trim()
            )));
        }

        Ok(branch_name)
    }

    pub fn fetch(&self, root: &Path, tracking_remote: &str) -> Result<(), GitCliError> {
        self.ensure_not_mirror_remote(root, tracking_remote)?;
        let out = self.run_raw(
            root,
            &["fetch", "--prune", tracking_remote],
            &[],
            NETWORK_GIT_TIMEOUT,
        )?;
        if out.status.success() {
            return Ok(());
        }
        let msg = clean_cli_message(&out);
        if is_auth_error_text(&msg) {
            return Err(GitCliError::AuthRequired(msg));
        }
        Err(GitCliError::CommandFailed {
            command: format!("fetch --prune {tracking_remote}"),
            code: out.status.code(),
            stderr: msg,
        })
    }

    pub fn push(
        &self,
        root: &Path,
        tracking_remote: &str,
        local_oid: &str,
        tracking_merge_ref: &str,
    ) -> Result<(), GitCliError> {
        self.ensure_not_mirror_remote(root, tracking_remote)?;
        let local_oid = local_oid.trim();
        if local_oid.is_empty() || !local_oid.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Invalid local commit OID '{local_oid}' for push."
            )));
        }
        let merge_ref = tracking_merge_ref.trim();
        if merge_ref.is_empty()
            || merge_ref.starts_with('+')
            || merge_ref.starts_with('-')
            || !merge_ref.starts_with("refs/heads/")
            || merge_ref.contains("..")
        {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Invalid or unsafe upstream merge ref '{tracking_merge_ref}'; expected 'refs/heads/<branch>'."
            )));
        }

        let refspec = format!("{local_oid}:{merge_ref}");
        let out = self.run_raw(
            root,
            &["push", tracking_remote, &refspec],
            &[],
            NETWORK_GIT_TIMEOUT,
        )?;
        if out.status.success() {
            return Ok(());
        }
        let msg = clean_cli_message(&out);
        if is_non_fast_forward_text(&msg) {
            return Err(GitCliError::RejectedNonFastForward(msg));
        }
        if is_auth_error_text(&msg) {
            return Err(GitCliError::AuthRequired(msg));
        }
        Err(GitCliError::CommandFailed {
            command: format!("push {tracking_remote} {refspec}"),
            code: out.status.code(),
            stderr: msg,
        })
    }

    /// Materialize any Git `tree_ish` (e.g. a `merge-tree` OID or `@{u}`) into an isolated temp
    /// directory via a temporary `GIT_INDEX_FILE` and validate it with `WorkspaceManager` in
    /// read-only mode without touching `.git/index` or the live working tree.
    pub fn validate_tree_ish_in_temp(
        &self,
        root: &Path,
        tree_ish: &str,
    ) -> Result<Result<(), Vec<String>>, GitCliError> {
        let temp_dir = tempfile::tempdir()
            .map_err(|e| GitCliError::Io(format!("failed to create temp dir: {e}")))?;
        let temp_index = temp_dir.path().join("git-index");
        let temp_tree = temp_dir.path().join("tree");
        fs::create_dir_all(&temp_tree)
            .map_err(|e| GitCliError::Io(format!("failed to create temp tree dir: {e}")))?;

        let index_env_val = OsString::from(&temp_index);
        let extra_env = [("GIT_INDEX_FILE", index_env_val.as_os_str())];

        self.run_checked(root, &["read-tree", tree_ish], &extra_env, LOCAL_GIT_TIMEOUT)?;

        let prefix_arg = format!(
            "--prefix={}{}",
            temp_tree.display(),
            std::path::MAIN_SEPARATOR
        );
        self.run_checked(
            root,
            &["checkout-index", "-a", &prefix_arg],
            &extra_env,
            LOCAL_GIT_TIMEOUT,
        )?;

        match WorkspaceManager::open_with_options(
            &temp_tree,
            OpenOptions {
                acquire_lock: false,
                max_undo_depth: 0,
            },
        ) {
            Ok(mgr) => {
                let status = mgr.status();
                if status.is_valid {
                    Ok(Ok(()))
                } else {
                    let mut errors: Vec<String> = status
                        .errors()
                        .map(|d| match d.file.as_deref() {
                            Some(f) => format!("{f}: {}", d.message),
                            None => d.message.clone(),
                        })
                        .collect();
                    if errors.is_empty() {
                        errors.push("Snapshot failed YAP ledger validation.".to_string());
                    }
                    Ok(Err(errors))
                }
            }
            Err(e) => Ok(Err(vec![e.to_string()])),
        }
    }

    /// Perform a zero-touch dry-run merge (`git merge-tree --write-tree --name-only -z HEAD @{u}`)
    /// without modifying `.git/index` or the live working tree, then validate the resulting
    /// merged tree in a temporary directory using `WorkspaceManager` in read-only mode.
    pub fn dry_run_merge_and_validate(
        &self,
        root: &Path,
        target_ref: &str,
        git_version: Option<&str>,
    ) -> Result<DryRunMergeOutcome, GitCliError> {
        let ver_owned;
        let ver = match git_version {
            Some(v) => v,
            None => {
                ver_owned = self.version(root)?;
                &ver_owned
            }
        };
        if !supports_merge_tree_write_tree(ver) {
            return Ok(DryRunMergeOutcome::UnsupportedGit);
        }

        if let Err(e) = self.ensure_ledger_state_untracked_in_index(root) {
            return Ok(DryRunMergeOutcome::LedgerValidationFailed {
                errors: vec![e.to_string()],
            });
        }
        if let Err(e) = self.ensure_ledger_state_untracked_in_ref(root, "HEAD") {
            return Ok(DryRunMergeOutcome::LedgerValidationFailed {
                errors: vec![e.to_string()],
            });
        }
        if let Err(e) = self.ensure_ledger_state_untracked_in_ref(root, target_ref) {
            return Ok(DryRunMergeOutcome::LedgerValidationFailed {
                errors: vec![e.to_string()],
            });
        }

        let out = self.run_raw(
            root,
            &[
                "merge-tree",
                "--write-tree",
                "--name-only",
                "-z",
                "HEAD",
                target_ref,
            ],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;

        let code = out.status.code();
        let lower_err = out.stderr.to_ascii_lowercase();
        if code == Some(129)
            || lower_err.contains("unknown option")
            || lower_err.contains("usage: git merge-tree")
        {
            return Ok(DryRunMergeOutcome::UnsupportedGit);
        }

        if code == Some(1) {
            let files = parse_merge_tree_conflict_files_nul(&out.stdout);
            return Ok(DryRunMergeOutcome::GitConflict { files });
        }

        if !out.status.success() {
            if lower_err.contains("unrelated histories") {
                return Ok(DryRunMergeOutcome::GitConflict {
                    files: vec!["(unrelated Git histories)".to_string()],
                });
            }
            return Err(GitCliError::CommandFailed {
                command: "merge-tree --write-tree --name-only -z HEAD @{u}".to_string(),
                code,
                stderr: clean_cli_message(&out),
            });
        }

        let tree_oid = out
            .stdout
            .split('\0')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit()))
            .ok_or_else(|| {
                GitCliError::Io(format!(
                    "unexpected git merge-tree output: {:?}",
                    out.stdout
                ))
            })?;

        match self.validate_tree_ish_in_temp(root, tree_oid)? {
            Ok(()) => Ok(DryRunMergeOutcome::CleanAndValid),
            Err(errors) => Ok(DryRunMergeOutcome::LedgerValidationFailed { errors }),
        }
    }

    /// Create a unique backup branch `yap-backup/{prefix}-{YYYYMMDD-HHMMSS}` pointing at `target_ref`
    /// and verify the created ref resolves to the exact target commit OID.
    pub fn create_backup_branch(
        &self,
        root: &Path,
        prefix: &str,
        target_ref: &str,
    ) -> Result<String, GitCliError> {
        let target_oid = self
            .run_checked_uncancellable(
                root,
                &["rev-parse", "--verify", &format!("{target_ref}^{{commit}}")],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?
            .stdout
            .trim()
            .to_string();

        let ts = Local::now().format("%Y%m%d-%H%M%S").to_string();
        let base = format!("yap-backup/{prefix}-{ts}");

        let mut candidate = base.clone();
        for suffix in 2..=1000u32 {
            let ref_name = format!("refs/heads/{candidate}");
            let check = self.run_raw_uncancellable(
                root,
                &["show-ref", "--verify", "--quiet", &ref_name],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
            if !check.status.success() {
                break;
            }
            candidate = format!("{base}-{suffix}");
        }

        self.run_checked_uncancellable(
            root,
            &["branch", &candidate, &target_oid],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;

        let ref_name = format!("refs/heads/{candidate}");
        let verified = self.run_checked_uncancellable(
            root,
            &["rev-parse", "--verify", &ref_name],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        if verified.stdout.trim() != target_oid {
            return Err(GitCliError::Io(format!(
                "failed verifying backup branch {candidate}"
            )));
        }

        Ok(candidate)
    }

    pub fn merge_ff_only(&self, root: &Path, upstream: &str) -> Result<(), GitCliError> {
        self.ensure_ledger_state_untracked_in_index(root)?;
        self.ensure_ledger_state_untracked_in_ref(root, upstream)?;
        self.run_checked_uncancellable(
            root,
            &["merge", "--ff-only", upstream],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        Ok(())
    }

    pub fn merge_no_edit(
        &self,
        root: &Path,
        upstream: &str,
        message: &str,
    ) -> Result<(), GitCliError> {
        self.ensure_ledger_state_untracked_in_index(root)?;
        self.ensure_ledger_state_untracked_in_ref(root, upstream)?;
        self.run_checked_uncancellable(
            root,
            &["merge", "--no-edit", "-m", message, upstream],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        Ok(())
    }

    pub fn merge_ours(
        &self,
        root: &Path,
        upstream: &str,
        message: &str,
    ) -> Result<(), GitCliError> {
        self.ensure_ledger_state_untracked_in_index(root)?;
        self.ensure_ledger_state_untracked_in_ref(root, upstream)?;
        self.run_checked_uncancellable(
            root,
            &["merge", "-s", "ours", "--no-edit", "-m", message, upstream],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        Ok(())
    }

    pub fn abort_in_progress_ops(&self, root: &Path) -> Result<(), GitCliError> {
        let git_dir = self.resolve_git_dir(root)?;
        if git_dir.join("MERGE_HEAD").exists() {
            self.run_checked_uncancellable(root, &["merge", "--abort"], &[], LOCAL_GIT_TIMEOUT)?;
        }
        if git_dir.join("CHERRY_PICK_HEAD").exists() {
            self.run_checked_uncancellable(
                root,
                &["cherry-pick", "--abort"],
                &[],
                LOCAL_GIT_TIMEOUT,
            )?;
        }
        if git_dir.join("REBASE_HEAD").exists()
            || git_dir.join("rebase-merge").exists()
            || git_dir.join("rebase-apply").exists()
        {
            self.run_checked_uncancellable(root, &["rebase", "--abort"], &[], LOCAL_GIT_TIMEOUT)?;
        }
        Ok(())
    }

    pub fn reset_hard(&self, root: &Path, target_ref: &str) -> Result<(), GitCliError> {
        self.run_checked_uncancellable(
            root,
            &["reset", "--hard", target_ref],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        Ok(())
    }

    /// Remove ONLY untracked YAP-managed ledger files that are absent from `target_ref`
    /// (after they have been archived into a verified recovery branch). Never runs a
    /// repository-wide `git clean` so personal/ignored/unrelated user files are always preserved.
    pub fn remove_untracked_managed_files_not_in_ref(
        &self,
        root: &Path,
        target_ref: &str,
    ) -> Result<(), GitCliError> {
        let out = self.run_checked_uncancellable(
            root,
            &["ls-tree", "-r", "-z", "--name-only", target_ref],
            &[],
            LOCAL_GIT_TIMEOUT,
        )?;
        let tracked_in_target: std::collections::HashSet<&str> = out
            .stdout
            .split('\0')
            .filter(|s| !s.is_empty())
            .collect();

        for rel in collect_existing_managed_rel_paths(root) {
            if !tracked_in_target.contains(rel.as_str()) {
                let abs = root.join(&rel);
                if abs.is_file() {
                    fs::remove_file(&abs).map_err(|e| {
                        GitCliError::Io(format!(
                            "failed removing untracked managed file {rel}: {e}"
                        ))
                    })?;
                }
            }
        }
        Ok(())
    }
}

fn file_git_mode(meta: &fs::Metadata) -> &'static str {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            return "100755";
        }
    }
    "100644"
}

fn os_str_to_raw_bytes(s: &OsStr) -> Result<Vec<u8>, GitCliError> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Ok(s.as_bytes().to_vec())
    }
    #[cfg(not(unix))]
    {
        s.to_str()
            .map(|utf8| utf8.as_bytes().to_vec())
            .ok_or_else(|| GitCliError::Io("non-UTF-8 symlink target path".to_string()))
    }
}

fn collect_dir_leaf_entries(
    root: &Path,
    rel_dir: &str,
    out: &mut Vec<String>,
) -> Result<(), GitCliError> {
    let abs_dir = root.join(rel_dir);
    let entries = fs::read_dir(&abs_dir).map_err(|e| {
        GitCliError::Io(format!(
            "failed reading displaced directory '{rel_dir}' for recovery: {e}"
        ))
    })?;
    for entry in entries {
        let entry = entry.map_err(|e| {
            GitCliError::Io(format!(
                "failed iterating displaced directory '{rel_dir}': {e}"
            ))
        })?;
        let name = entry.file_name().into_string().map_err(|bad| {
            GitCliError::Io(format!(
                "non-UTF-8 filename under displaced directory '{rel_dir}': {:?}",
                bad
            ))
        })?;
        if rel_dir.is_empty() && (name == ".git" || name == ".ledger-state") {
            continue;
        }
        if !rel_dir.is_empty() && name == ".git" {
            return Err(GitCliError::UnsafeRepoState(format!(
                "Displaced directory '{rel_dir}' contains a nested '.git' entry that cannot be archived into a regular Git tree; aborting reset."
            )));
        }
        let child_rel = if rel_dir.is_empty() {
            name
        } else {
            format!("{rel_dir}/{name}")
        };
        let meta = fs::symlink_metadata(entry.path()).map_err(|e| {
            GitCliError::Io(format!(
                "failed inspecting displaced entry '{child_rel}' for recovery: {e}"
            ))
        })?;
        if meta.file_type().is_dir() {
            collect_dir_leaf_entries(root, &child_rel, out)?;
        } else {
            out.push(child_rel);
        }
    }
    Ok(())
}

/// Collect every live working-tree entry that `git reset --hard` to an incoming path `rel`
/// could overwrite or displace:
/// - Any ancestor prefix of `rel` that is currently a file/symlink on disk (displaced by remote dir)
/// - `rel` itself if it is currently a file/symlink (overwritten by remote file)
/// - All leaf entries under `rel` if `rel` is currently a directory on disk (displaced by remote file)
fn collect_displaced_live_entries(
    root: &Path,
    rel: &str,
    out: &mut Vec<String>,
) -> Result<(), GitCliError> {
    // 1. Check ancestor prefixes (`a`, `a/b` for `a/b/c`) for file/symlink -> remote-dir collisions
    let mut prefix = String::new();
    let segments: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    for seg in segments.iter().take(segments.len().saturating_sub(1)) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        match fs::symlink_metadata(root.join(&prefix)) {
            Ok(meta) if !meta.file_type().is_dir() => {
                out.push(prefix);
                return Ok(());
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                return Err(GitCliError::Io(format!(
                    "failed inspecting ancestor path '{prefix}' for recovery: {e}"
                )));
            }
        }
    }

    // 2. Check exact target path (`rel`): file, symlink, or directory displaced by remote file
    match fs::symlink_metadata(root.join(rel)) {
        Ok(meta) if meta.file_type().is_dir() => collect_dir_leaf_entries(root, rel, out),
        Ok(_) => {
            out.push(rel.to_string());
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(GitCliError::Io(format!(
            "failed inspecting displaced path '{rel}' for recovery: {e}"
        ))),
    }
}

fn is_canonical_prices_rel_path(rel: &str) -> bool {
    let Some(stem) = rel.strip_prefix("prices/").and_then(|s| s.strip_suffix(".toml")) else {
        return false;
    };
    stem.len() == 4 && stem.bytes().all(|b| b.is_ascii_digit())
}

fn collect_existing_managed_rel_paths(root: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    for fixed in [
        WORKSPACE_TOML,
        ACCOUNTS_TOML,
        PROJECTS_TOML,
        TAGS_TOML,
        BUDGET_ENVELOPES_TOML,
    ] {
        if root.join(fixed).is_file() {
            paths.push(fixed.to_string());
        }
    }
    if let Ok(entries) = fs::read_dir(root.join("journals")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let rel = format!("journals/{name}");
                    if ledger_workspace::parse_canonical_journal_month(&rel).is_some()
                        && !paths.contains(&rel)
                    {
                        paths.push(rel);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(root.join("prices")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let rel = format!("prices/{name}");
                    if is_canonical_prices_rel_path(&rel) && !paths.contains(&rel) {
                        paths.push(rel);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(root.join("budgets").join("allocations")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let rel = format!("budgets/allocations/{name}");
                    if ledger_workspace::parse_canonical_budget_allocations_year(&rel).is_some()
                        && !paths.contains(&rel)
                    {
                        paths.push(rel);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(root.join("budgets").join("settlements")) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_symlink() && path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let rel = format!("budgets/settlements/{name}");
                    if ledger_workspace::parse_canonical_budget_settlements_year(&rel).is_some()
                        && !paths.contains(&rel)
                    {
                        paths.push(rel);
                    }
                }
            }
        }
    }
    paths.sort();
    paths
}

pub fn ensure_gitignore(root: &Path, include_ds_store: bool) -> Result<(), GitCliError> {
    let path = root.join(".gitignore");
    let existing = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(GitCliError::Io(format!("failed reading .gitignore: {e}"))),
    };

    let has_ledger_state = existing.lines().any(|line| {
        let t = line.trim();
        !t.starts_with('#')
            && matches!(
                t,
                ".ledger-state" | ".ledger-state/" | "/.ledger-state" | "/.ledger-state/"
            )
    });
    let has_ds_store = existing.lines().any(|line| {
        let t = line.trim();
        !t.starts_with('#') && matches!(t, ".DS_Store" | "/.DS_Store")
    });

    let need_ledger_state = !has_ledger_state;
    let need_ds_store = include_ds_store && !has_ds_store;
    if !need_ledger_state && !need_ds_store {
        return Ok(());
    }

    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if need_ledger_state {
        next.push_str(".ledger-state/\n");
    }
    if need_ds_store {
        next.push_str(".DS_Store\n");
    }

    atomic_write_file(&path, next.as_bytes())
        .map_err(|e| GitCliError::Io(format!("failed writing .gitignore: {e}")))?;
    Ok(())
}

/// Parse NUL-delimited `git merge-tree --write-tree --name-only -z HEAD @{u}` output:
/// `<tree_oid>\0<path1>\0<path2>\0...\0\0<informational messages>`
/// Preserves exact conflicted paths verbatim without `.trim()` mangling spaces or quotes.
pub(crate) fn parse_merge_tree_conflict_files_nul(stdout: &str) -> Vec<String> {
    let mut tokens = stdout.split('\0');
    // Token 0 is the top-level tree OID.
    let _tree_oid = tokens.next();

    let mut files = BTreeSet::new();
    for token in tokens {
        if token.is_empty() {
            break;
        }
        files.insert(token.to_owned());
    }
    files.into_iter().collect()
}

fn non_empty_trimmed(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_versions_for_merge_tree_support() {
        assert!(supports_merge_tree_write_tree(
            "git version 2.39.5 (Apple Git-154)"
        ));
        assert!(supports_merge_tree_write_tree("git version 2.38.0"));
        assert!(supports_merge_tree_write_tree(
            "git version 2.47.0.windows.2"
        ));
        assert!(supports_merge_tree_write_tree("git version 3.1.0"));
        assert!(!supports_merge_tree_write_tree("git version 2.37.3"));
        assert!(!supports_merge_tree_write_tree("git version 1.9.1"));
    }

    #[test]
    fn parses_nul_delimited_merge_tree_conflicted_filenames_preserving_spaces_and_quotes() {
        let sample = concat!(
            "0123456789abcdef0123456789abcdef01234567\0",
            "journals/2026-05.toml\0",
            "journals/2026-05.toml\0",
            " folder with spaces /\"quoted\".toml \0",
            "accounts.toml\0",
            "\0",
            "1\0journals/2026-05.toml\0CONFLICT (content)\0Merge conflict in journals/2026-05.toml\n\0"
        );
        assert_eq!(
            parse_merge_tree_conflict_files_nul(sample),
            vec![
                " folder with spaces /\"quoted\".toml ".to_string(),
                "accounts.toml".to_string(),
                "journals/2026-05.toml".to_string(),
            ]
        );
    }

    #[test]
    fn ssh_command_injects_openssh_flags_only_for_openssh_and_rejects_batchmode_no() {
        assert_eq!(
            resolve_non_interactive_ssh_command(None).unwrap(),
            "ssh -o BatchMode=yes -o ConnectTimeout=15"
        );
        assert_eq!(
            resolve_non_interactive_ssh_command(Some("   ")).unwrap(),
            "ssh -o BatchMode=yes -o ConnectTimeout=15"
        );
        assert_eq!(
            resolve_non_interactive_ssh_command(Some("ssh -i ~/.ssh/id_ed25519")).unwrap(),
            "ssh -i ~/.ssh/id_ed25519 -o BatchMode=yes -o ConnectTimeout=15"
        );
        assert_eq!(
            resolve_non_interactive_ssh_command(Some("\"/usr/bin/ssh\" -p 2222")).unwrap(),
            "\"/usr/bin/ssh\" -p 2222 -o BatchMode=yes -o ConnectTimeout=15"
        );
        assert_eq!(
            resolve_non_interactive_ssh_command(Some(
                r#""C:\Windows\System32\OpenSSH\ssh.exe" -o ConnectTimeout=5"#
            ))
            .unwrap(),
            r#""C:\Windows\System32\OpenSSH\ssh.exe" -o ConnectTimeout=5 -o BatchMode=yes"#
        );
        // Non-OpenSSH wrappers (e.g. PuTTY plink) must NOT receive OpenSSH `-o` options
        assert_eq!(
            resolve_non_interactive_ssh_command(Some("plink.exe -batch -i key.ppk")).unwrap(),
            "plink.exe -batch -i key.ppk"
        );
        // BatchMode=no must be rejected explicitly
        assert!(resolve_non_interactive_ssh_command(Some("ssh -o BatchMode=no")).is_err());
        assert!(resolve_non_interactive_ssh_command(Some("ssh -oBatchMode=no")).is_err());
    }

    #[test]
    fn bounded_stream_reader_caps_captured_bytes_while_draining_to_eof() {
        let payload = vec![b'x'; 64 * 1024];
        let (captured, truncated) = read_stream_bounded(std::io::Cursor::new(payload), 4096).unwrap();
        assert_eq!(captured.len(), 4096);
        assert!(truncated);

        let small = vec![b'y'; 128];
        let (captured_small, truncated_small) =
            read_stream_bounded(std::io::Cursor::new(small), 4096).unwrap();
        assert_eq!(captured_small.len(), 128);
        assert!(!truncated_small);

        struct FailingReader;
        impl Read for FailingReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "simulated pipe read failure",
                ))
            }
        }
        assert!(read_stream_bounded(FailingReader, 4096).is_err());
    }

    #[test]
    fn git_ssh_env_preserves_trailing_space_and_non_utf8_paths_unchanged() {
        let runner = GitRunner::resolve().unwrap();
        let tmp = tempfile::tempdir().unwrap();

        // Bare `ssh` still gets OpenSSH BatchMode flags
        let bare = runner
            .resolve_ssh_override_for_network(
                tmp.path(),
                &[("GIT_SSH", OsStr::new("ssh"))],
                None,
            )
            .unwrap();
        assert_eq!(
            bare.as_deref(),
            Some("ssh -o BatchMode=yes -o ConnectTimeout=15")
        );

        // Literal trailing space `"ssh "` MUST NOT be trimmed or overridden
        let trailing = runner
            .resolve_ssh_override_for_network(
                tmp.path(),
                &[("GIT_SSH", OsStr::new("ssh "))],
                None,
            )
            .unwrap();
        assert_eq!(trailing, None);

        // Path with spaces MUST NOT be promoted into unquoted GIT_SSH_COMMAND
        let spaced = runner
            .resolve_ssh_override_for_network(
                tmp.path(),
                &[("GIT_SSH", OsStr::new("/opt/My Tools/ssh"))],
                None,
            )
            .unwrap();
        assert_eq!(spaced, None);

        // Non-UTF-8 Unix executable path MUST NOT be discarded or overridden
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let raw = OsStr::from_bytes(b"/tmp/my-\xff-ssh");
            let non_utf8 = runner
                .resolve_ssh_override_for_network(tmp.path(), &[("GIT_SSH", raw)], None)
                .unwrap();
            assert_eq!(non_utf8, None);
        }
    }

    #[test]
    fn collect_existing_managed_rel_paths_includes_canonical_budgets_and_ignores_non_canonical() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("budgets/settlements")).unwrap();
        for name in ["2026", "0000", "notes", "2026-extra", "10000"] {
            fs::write(
                root.join(format!("budgets/settlements/{name}.toml")),
                "schema_version = 1\n",
            )
            .unwrap();
        }
        fs::create_dir_all(root.join("budgets/allocations")).unwrap();
        fs::create_dir_all(root.join("journals")).unwrap();
        fs::create_dir_all(root.join("prices")).unwrap();
        fs::create_dir_all(root.join("metadata")).unwrap();

        fs::write(root.join("workspace.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("accounts.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("metadata/projects.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("journals/2026-05.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("prices/2026.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("budgets/envelopes.toml"), "schema_version = 1\n").unwrap();
        fs::write(root.join("budgets/allocations/2026.toml"), "schema_version = 1\n").unwrap();

        // Non-canonical files must be ignored
        fs::write(root.join("budgets/allocations/notes.toml"), "ignored\n").unwrap();
        fs::write(root.join("budgets/allocations/2026-extra.toml"), "ignored\n").unwrap();
        fs::write(root.join("budgets/allocations/10000.toml"), "ignored\n").unwrap();
        fs::write(root.join("budgets/scratch.toml"), "ignored\n").unwrap();

        let paths = collect_existing_managed_rel_paths(root);
        assert_eq!(
            paths,
            vec![
                "accounts.toml".to_string(),
                "budgets/allocations/2026.toml".to_string(),
                "budgets/envelopes.toml".to_string(),
                "budgets/settlements/2026.toml".to_string(),
                "journals/2026-05.toml".to_string(),
                "metadata/projects.toml".to_string(),
                "prices/2026.toml".to_string(),
                "workspace.toml".to_string(),
            ]
        );
    }
}
