//! Disposable monthly parse results. Only the initial, locked workspace open
//! uses this cache. Saves, undo, watcher reloads and raw/CLI reads never write it.
mod binary;

use crate::atomic::ensure_private_dir_synced;
use crate::conflict::ensure_contained_existing_path;
use crate::schema::{JournalFile, CURRENT_SCHEMA_VERSION};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::{NamedTempFile, TempPath};

// Bump when changing journal parsing semantics or the private binary layout.
const VERSION: &str = "journal-v1-";
const MAX_BYTES: usize = 32 * 1024 * 1024;

pub(crate) struct JournalCache<'a> {
    root: &'a Path,
    dir: PathBuf,
    pending: Mutex<Vec<(String, TempPath)>>,
}

fn filename(hash: &str) -> String {
    format!("{VERSION}{hash}.bin")
}

// Bind the payload to the source bytes, not just to the filename. A swapped,
// truncated or damaged entry must fall back to parsing the TOML.
fn checksum(hash: &str, payload: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(VERSION)
        .chain_update(CURRENT_SCHEMA_VERSION.to_le_bytes())
        .chain_update(hash)
        .chain_update(payload)
        .finalize()
        .into()
}

impl<'a> JournalCache<'a> {
    pub(crate) fn new(root: &'a Path) -> Self {
        Self {
            root,
            dir: root.join(".ledger-state/cache"),
            pending: Mutex::default(),
        }
    }

    pub(super) fn read(&self, hash: &str, source_len: usize) -> Option<JournalFile> {
        let path =
            ensure_contained_existing_path(self.root, &self.dir.join(filename(hash))).ok()?;
        let meta = fs::symlink_metadata(&path).ok()?;
        let limit = MAX_BYTES.min(source_len.saturating_mul(2));
        if !meta.is_file() || meta.len() > limit as u64 {
            return None;
        }
        let mut opts = fs::File::options();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut bytes = vec![0; meta.len() as usize];
        opts.open(path).ok()?.read_exact(&mut bytes).ok()?;
        let (payload, digest) = bytes.split_last_chunk::<32>()?;
        if digest != &checksum(hash, payload) {
            return None;
        }
        binary::decode(payload)
    }

    // Close each temporary file as soon as its month is encoded. Keep only
    // paths during ledger compilation, even on the first open of a large book.
    pub(super) fn stage(&self, hash: &str, source_len: usize, journal: &JournalFile) {
        if let Some(path) = self.write_temp(hash, source_len, journal) {
            self.pending.lock().unwrap().push((filename(hash), path));
        }
    }

    fn write_temp(&self, hash: &str, source_len: usize, journal: &JournalFile) -> Option<TempPath> {
        if source_len > MAX_BYTES {
            return None;
        }
        let dir = ensure_contained_existing_path(self.root, &self.dir).ok()?;
        if !dir.exists() {
            ensure_private_dir_synced(&dir).ok()?;
        }
        if !dir.is_dir() {
            return None;
        }
        let bytes = binary::encode(journal)?;
        if bytes.len() + 32 > MAX_BYTES.min(source_len.saturating_mul(2)) {
            return None;
        }
        let mut tmp = NamedTempFile::new_in(dir).ok()?;
        tmp.write_all(&bytes).ok()?;
        tmp.write_all(&checksum(hash, &bytes)).ok()?;
        Some(tmp.into_temp_path())
    }

    // Publish only after validation and normalization succeeded. In particular,
    // do not cache a shard that was relocated or rewritten during this open.
    pub(crate) fn publish(self, hashes: &BTreeMap<String, String>) {
        let live: HashSet<_> = hashes
            .iter()
            .filter(|(path, _)| path.starts_with("journals/"))
            .map(|(_, hash)| filename(hash))
            .collect();
        let Ok(dir) = ensure_contained_existing_path(self.root, &self.dir) else {
            return;
        };
        for (name, tmp) in self.pending.into_inner().unwrap() {
            if live.contains(&name) {
                if let Ok(path) = ensure_contained_existing_path(self.root, &dir.join(name)) {
                    // Atomic publication is enough. A crash can cost a cache miss.
                    let _ = tmp.persist(path);
                }
            }
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(key) = name
                .strip_prefix(VERSION)
                .and_then(|n| n.strip_suffix(".bin"))
            else {
                continue;
            };
            if key.len() == 64
                && key.bytes().all(|c| c.is_ascii_hexdigit())
                && !live.contains(name)
                && entry.file_type().is_ok_and(|t| t.is_file())
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{sha256_bytes, WorkspaceManager};

    #[test]
    fn valid_month_hits_without_staging_and_bad_entries_are_misses() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        drop(WorkspaceManager::init_empty(root, "USD").unwrap());
        let rel = "journals/2026-03.toml";
        let text = "schema_version = 1\n\n[[balance]]\nid = 1\ndate = 2026-03-01\naccount = \"Assets:Cash\"\namount = \"1.00\"\ncurrency = \"USD\"\n";
        fs::create_dir_all(root.join("journals")).unwrap();
        fs::write(root.join(rel), text).unwrap();
        let load =
            |cache: &JournalCache<'_>| crate::codec::load_workspace(root, Some(cache)).unwrap();
        let cold = JournalCache::new(root);
        let raw = load(&cold);
        assert_eq!(cold.pending.lock().unwrap().len(), 1);
        cold.publish(&raw.file_hashes);

        let warm = JournalCache::new(root);
        assert_eq!(
            load(&warm).data.balance_assertions,
            raw.data.balance_assertions
        );
        assert!(warm.pending.lock().unwrap().is_empty());
        let hash = sha256_bytes(text.as_bytes());
        let file = warm.dir.join(filename(&hash));
        let bytes = fs::read(&file).unwrap();
        let other = sha256_bytes(b"other");
        fs::write(warm.dir.join(filename(&other)), &bytes).unwrap();
        assert!(warm.read(&other, text.len()).is_none());
        fs::write(&file, &bytes[..bytes.len() - 1]).unwrap();
        assert!(warm.read(&hash, text.len()).is_none());
        fs::write(&file, vec![0; text.len() * 2 + 1]).unwrap();
        assert!(warm.read(&hash, text.len()).is_none());
        assert_eq!(
            load(&warm).data.balance_assertions,
            raw.data.balance_assertions
        );
        assert_eq!(warm.pending.lock().unwrap().len(), 1);
    }
}
