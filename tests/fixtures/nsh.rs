// Both Rust suites copy the same read-only inputs as the QuickJS launcher.
// Open A and reload it once before switching to the empty, lower-version B.
fn baseline_roots(dir: &tempfile::TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
    let a = dir.path().join("ledger");
    let b = dir.path().join("second");
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/nsh");
    for file in [
        "workspace.toml",
        "accounts.toml",
        "metadata/projects.toml",
        "journals/2026-04.toml",
        "journals/2026-05.toml",
        "prices/2026.toml",
        "budgets/envelopes.toml",
        "budgets/allocations/2026.toml",
    ] {
        let target = a.join(file);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::copy(source.join(file), target).unwrap();
    }
    std::fs::create_dir(&b).unwrap();
    (a, b)
}
