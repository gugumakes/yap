use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::{WorkspaceError, WorkspaceResult};

static NONCE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Generate a 128-bit cryptographically random hex nonce from the OS CSPRNG.
pub fn generate_nonce() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    hex_encode(&bytes)
}

/// Generate a sortable unique transaction ID (`<unix_ms>_<seq>_<csprng_nonce>`).
pub fn generate_tx_id() -> String {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = NONCE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nonce = generate_nonce();
    format!("{now_ms:016}_{seq:06}_{}", &nonce[..12])
}

/// Compute lowercase hex SHA-256 digest of a byte slice.
pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(&hasher.finalize())
}

/// Compute lowercase hex SHA-256 digest of a file on disk.
/// Returns `Ok(None)` if the file does not exist (`ErrorKind::NotFound`).
pub fn sha256_file(path: &Path) -> WorkspaceResult<Option<String>> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(WorkspaceError::io(path, e)),
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| WorkspaceError::io(path, e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(Some(hex_encode(&hasher.finalize())))
}

/// Durable file sync:
/// - macOS: `fcntl(fd, F_FULLFSYNC)` with fallback to `sync_all()` only if filesystem returns
///   `ENOTSUP` / `ENOTTY` / `EINVAL` (e.g. non-local or virtual filesystems).
/// - Linux / other Unix / Windows: `File::sync_all()` (`fsync` / `FlushFileBuffers`).
pub fn sync_file(file: &File, path: &Path) -> WorkspaceResult<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: `file.as_raw_fd()` is a valid open file descriptor owned by `file`.
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) };
        if rc == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        let raw = err.raw_os_error();
        if matches!(raw, Some(libc::ENOTSUP) | Some(libc::ENOTTY) | Some(libc::EINVAL)) {
            file.sync_all().map_err(|e| WorkspaceError::io(path, e))?;
            return Ok(());
        }
        Err(WorkspaceError::io(path, err))
    }

    #[cfg(not(target_os = "macos"))]
    {
        file.sync_all().map_err(|e| WorkspaceError::io(path, e))
    }
}

/// Durable directory sync so file creations/renames/deletions in `dir` are persisted.
pub fn sync_dir(dir: &Path) -> WorkspaceResult<()> {
    #[cfg(unix)]
    {
        let dir_file = File::open(dir).map_err(|e| WorkspaceError::io(dir, e))?;
        sync_file(&dir_file, dir)
    }

    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

/// Create a directory (and any missing ancestors) with private `0o700` permissions on Unix,
/// syncing every newly created directory and its deepest pre-existing ancestor.
pub fn ensure_private_dir_synced(dir: &Path) -> WorkspaceResult<()> {
    ensure_dir_synced_inner(dir, true)
}

/// Create a directory (and any missing ancestors), syncing every newly created directory
/// and its deepest pre-existing ancestor.
pub fn ensure_dir_synced(dir: &Path) -> WorkspaceResult<()> {
    ensure_dir_synced_inner(dir, false)
}

fn ensure_dir_synced_inner(dir: &Path, private_0700: bool) -> WorkspaceResult<()> {
    let mut missing = Vec::new();
    let mut cur: &Path = dir;
    let existing_ancestor: PathBuf = loop {
        match fs::symlink_metadata(cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() && private_0700 {
                    return Err(WorkspaceError::UnsafePath {
                        path: cur.display().to_string(),
                        reason: "symlink is forbidden in workspace directory path".to_string(),
                    });
                }
                break cur.to_path_buf();
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                missing.push(cur.to_path_buf());
                match cur.parent() {
                    Some(p) if !p.as_os_str().is_empty() => cur = p,
                    // Bare relative path like `Path::new("ledger")` has parent `Some("")`:
                    // its real parent directory to sync is `"."`.
                    _ => break PathBuf::from("."),
                }
            }
            Err(e) => return Err(WorkspaceError::io(cur, e)),
        }
    };

    if missing.is_empty() {
        #[cfg(unix)]
        if private_0700 {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::symlink_metadata(dir).map_err(|e| WorkspaceError::io(dir, e))?;
            if meta.file_type().is_symlink() {
                return Err(WorkspaceError::UnsafePath {
                    path: dir.display().to_string(),
                    reason: "symlink is forbidden in private state directory".to_string(),
                });
            }
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| WorkspaceError::io(dir, e))?;
        }
        return Ok(());
    }

    missing.reverse();

    for d in &missing {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            if private_0700 {
                builder.mode(0o700);
            }
            match builder.create(d) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(WorkspaceError::io(d, e)),
            }
        }
        #[cfg(not(unix))]
        {
            match fs::create_dir(d) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(WorkspaceError::io(d, e)),
            }
        }
    }

    // Sync deepest existing ancestor and every created directory in order.
    if existing_ancestor.exists() {
        sync_dir(&existing_ancestor)?;
    }
    for d in &missing {
        sync_dir(d)?;
    }
    Ok(())
}

/// Read Unix permission mode (`0o777` bits) of `path` if it exists; returns `Ok(None)` if NotFound.
pub fn read_file_mode_if_exists(path: &Path) -> WorkspaceResult<Option<u32>> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match fs::metadata(path) {
            Ok(meta) => Ok(Some(meta.permissions().mode() & 0o777)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(WorkspaceError::io(path, e)),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(None)
    }
}

/// Preserve file permissions from `existing_target` onto `dest_path` if `existing_target` exists.
pub fn preserve_permissions_if_exists(existing_target: &Path, dest_path: &Path) -> WorkspaceResult<()> {
    match fs::metadata(existing_target) {
        Ok(meta) => {
            fs::set_permissions(dest_path, meta.permissions())
                .map_err(|e| WorkspaceError::io(dest_path, e))?;
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(WorkspaceError::io(existing_target, e)),
    }
}

/// Platform-aware atomic single-file replace:
/// 1. Create a unique temp file `.<name>.<csprng_nonce>.tmp` in the SAME directory (`create_new(true)`),
///    setting permissions at creation time to match the existing target (or `0o600` if new).
/// 2. Write all bytes, flush, and durably sync (`F_FULLFSYNC` on macOS, `sync_all` elsewhere).
/// 3. Atomically `rename` temp file over `target`.
/// 4. Durably sync the parent directory.
///
/// Any error removes the temp file before returning.
pub fn atomic_write_file(target: &Path, bytes: &[u8]) -> WorkspaceResult<()> {
    atomic_write_file_with_check(target, bytes, || Ok(()))
}

/// Same as `atomic_write_file`, invoking `before_rename` after the replacement temp file is
/// written, flushed, and synced on disk, immediately before `fs::rename(&tmp_path, target)`.
/// If `before_rename` returns `Err`, the temp file is removed and `target` is untouched.
pub fn atomic_write_file_with_check<F>(
    target: &Path,
    bytes: &[u8],
    before_rename: F,
) -> WorkspaceResult<()>
where
    F: FnOnce() -> WorkspaceResult<()>,
{
    let parent = atomic_replace_without_dir_sync(target, bytes, before_rename)?;
    sync_dir(&parent)
}

/// Create, write, flush, and durably sync the temp file, run `before_rename`, and atomically
/// `fs::rename` over `target`, returning the parent directory path WITHOUT syncing the parent
/// directory yet. Any error before or during `fs::rename` removes the temp file and leaves
/// `target` untouched.
pub(crate) fn atomic_replace_without_dir_sync<F>(
    target: &Path,
    bytes: &[u8],
    before_rename: F,
) -> WorkspaceResult<PathBuf>
where
    F: FnOnce() -> WorkspaceResult<()>,
{
    let parent = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    ensure_dir_synced(&parent)?;

    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");

    let orig_mode = read_file_mode_if_exists(target)?;
    let (mut tmp_file, tmp_path) = create_unique_temp_file(&parent, file_name, orig_mode)?;

    let rename_res = (|| -> WorkspaceResult<()> {
        preserve_permissions_if_exists(target, &tmp_path)?;
        tmp_file
            .write_all(bytes)
            .map_err(|e| WorkspaceError::io(&tmp_path, e))?;
        tmp_file
            .flush()
            .map_err(|e| WorkspaceError::io(&tmp_path, e))?;
        sync_file(&tmp_file, &tmp_path)?;
        drop(tmp_file);
        before_rename()?;
        fs::rename(&tmp_path, target).map_err(|e| WorkspaceError::io(target, e))?;
        Ok(())
    })();

    if let Err(err) = rename_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    Ok(parent)
}

fn create_unique_temp_file(
    parent: &Path,
    base_name: &str,
    mode: Option<u32>,
) -> WorkspaceResult<(File, PathBuf)> {
    for _ in 0..16 {
        let nonce = generate_nonce();
        let tmp_name = format!(".{base_name}.{nonce}.tmp");
        let tmp_path = parent.join(tmp_name);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(mode.unwrap_or(0o600));
        }
        match opts.open(&tmp_path) {
            Ok(f) => return Ok((f, tmp_path)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(WorkspaceError::io(&tmp_path, e)),
        }
    }
    Err(WorkspaceError::io(
        parent,
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to allocate unique temp file after 16 attempts",
        ),
    ))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_relative_nonexistent_path_resolves_parent_to_dot() {
        let bare = Path::new("__nonexistent_bare_ledger_test_dir__");
        assert_eq!(bare.parent(), Some(Path::new("")));
        let mut cur: &Path = bare;
        let existing_ancestor = loop {
            match fs::symlink_metadata(cur) {
                Ok(_) => break cur.to_path_buf(),
                Err(e) if e.kind() == io::ErrorKind::NotFound => match cur.parent() {
                    Some(p) if !p.as_os_str().is_empty() => cur = p,
                    _ => break PathBuf::from("."),
                },
                Err(e) => panic!("unexpected err: {e}"),
            }
        };
        assert_eq!(existing_ancestor, PathBuf::from("."));
        sync_dir(&existing_ancestor).unwrap();
    }
}
