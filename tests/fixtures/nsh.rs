// A complete one-entry journal for testing external edits during a switch.
pub(crate) fn write_april(root: &std::path::Path) {
    let journals = root.join("journals");
    std::fs::create_dir_all(&journals).unwrap();
    let april = include_str!("nsh/journals/2026-04.toml");
    std::fs::write(journals.join("2026-04.toml"), april).unwrap();
}

// Both Rust suites copy the same read-only inputs as the QuickJS launcher.
// Open A and reload it once before switching to the empty, lower-version B.
pub(crate) fn baseline_roots(dir: &tempfile::TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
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

// Send the same boundary cases through both decoders before the service validates them.
pub(crate) fn invalid_windows() -> Vec<(serde_json::Value, &'static str)> {
    use serde_json::{json, Value};
    let window = |limit: u32, months: Vec<Value>| json!({"filter":{}, "sortDirection":"desc", "limit":limit, "expandedMonths":months});
    let month = |name: &str, limit: u32| json!({"yearMonth":name, "limit":limit});
    let four = (1..=4).map(|m| month(&format!("2026-0{m}"), 10)).collect();
    let mut zero = window(10, vec![]);
    zero["selectedId"] = json!(0);
    let overflow = "combined limit exceeds 600 rows";
    let invalid = "months must be distinct with positive limits";
    vec![
        (window(601, vec![]), overflow),
        (window(400, vec![month("2026-05", 201)]), overflow),
        (window(200, vec![month("2026-05", 401)]), overflow),
        (window(200, vec![month("2026-05", u32::MAX)]), overflow),
        (window(0, four), "at most 3 expanded months"),
        (window(0, vec![month("2026-05", 10); 2]), invalid),
        (window(0, vec![month("2026-05", 0)]), invalid),
        (window(0, vec![month("2026-5", 10)]), "expected YYYY-MM"),
        (window(0, vec![month("2026-13", 1)]), "month out of range"),
        (zero, "selectedId must be positive"),
    ]
}
