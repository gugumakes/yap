use super::*;
use crate::dto::{
    CloseProjectInputDto, PreviewCloseProjectInputDto, ProjectStatusDto, RawProject,
    RawProjectBudgetCap, UpsertProjectWithCapsInputDto,
};
use crate::WorkspaceHost;
use std::sync::Barrier;

fn cap(currency: &str) -> RawProjectBudgetCap {
    RawProjectBudgetCap {
        project: "Trip".into(),
        currency: currency.into(),
        target: dec("100"),
    }
}
fn project(description: &str) -> RawProject {
    RawProject {
        name: "Trip".into(),
        status: ProjectStatusDto::Active,
        start_date: Some(d(2026, 4, 1)),
        end_date: None,
        description: Some(description.into()),
    }
}

fn unchanged(
    host: &WorkspaceHost,
    write: impl FnOnce() -> Result<crate::dto::MutationResultDto, String>,
) {
    let snapshot = || {
        let summary = host.get_workspace_summary().unwrap();
        let root = host.current_root().unwrap();
        let files = [
            "journals/2026-05.toml",
            "metadata/projects.toml",
            "budgets/envelopes.toml",
            "budgets/allocations/2026.toml",
        ]
        .map(|file| std::fs::read(root.join(file)).unwrap());
        (serde_json::to_value(summary).unwrap(), files)
    };
    let before = snapshot();
    let err = write().unwrap_err();
    assert!(err.contains("STALE_SNAPSHOT"), "{err}");
    assert_eq!(snapshot(), before);
}

#[test]
fn assertions_compare_versions_before_allocating_or_deleting() {
    let (_dir, host) = baseline_host();
    let input = RawBalanceAssertion {
        id: EntityId::UNASSIGNED,
        date: d(2026, 5, 20),
        account: "Assets:Cash".into(),
        amount: dec("0"),
        currency: "CNY".into(),
    };
    let initial = host.test_version();
    let created = host
        .create_balance_assertion_checked(input.clone(), Some(initial))
        .unwrap();
    let id = created.entity_id.unwrap();
    unchanged(&host, || {
        host.create_balance_assertion_checked(input, Some(initial))
    });
    unchanged(&host, || {
        host.delete_balance_assertion_checked(id, Some(initial))
    });
    host.delete_balance_assertion_checked(id, Some(created.snapshot_version))
        .unwrap();
}

#[test]
fn stale_project_replacement_preserves_concurrent_metadata_and_other_currency_caps() {
    let (_dir, host) = baseline_host();
    let input = UpsertProjectWithCapsInputDto {
        project: project("original"),
        caps: vec![cap("CNY")],
    };
    let old = Some(
        host.upsert_project_with_caps_checked(input.clone(), Some(host.test_version()))
            .unwrap()
            .snapshot_version,
    );
    let edited = host.upsert_project_checked(project("edited"), old).unwrap();
    host.upsert_project_budget_cap_checked(cap("USD"), Some(edited.snapshot_version))
        .unwrap();
    unchanged(&host, || host.upsert_project_checked(project("stale"), old));
    unchanged(&host, || host.upsert_project_with_caps_checked(input, old));
    unchanged(&host, || {
        host.upsert_project_budget_cap_checked(cap("EUR"), old)
    });
    unchanged(&host, || {
        host.delete_project_budget_cap_checked("Trip".into(), "USD".into(), old)
    });
    let overview = host
        .read_budget_overview(Some("2026-05-20".into()))
        .unwrap();
    assert_eq!(overview.project_caps, vec![cap("CNY"), cap("USD")]);
    host.delete_project_budget_cap_checked(
        "Trip".into(),
        "USD".into(),
        Some(overview.snapshot_version),
    )
    .unwrap();
}

#[test]
fn concurrent_project_writers_have_exactly_one_winner() {
    let (_dir, host) = baseline_host();
    let start = Barrier::new(2);
    let initial = host.test_version();
    let write = |desc| {
        start.wait();
        host.upsert_project_checked(project(desc), Some(initial))
    };
    std::thread::scope(|scope| {
        let other = scope.spawn(|| write("other"));
        let results = [write("first"), other.join().unwrap()];
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert!(results
            .iter()
            .find_map(|r| r.as_ref().err())
            .unwrap()
            .contains("STALE_SNAPSHOT"));
    });
    assert_eq!(host.test_version(), initial + 1);
}

#[test]
fn close_requires_the_version_from_the_exact_preview() {
    let (_dir, host) = baseline_host();
    let preview = PreviewCloseProjectInputDto {
        name: "Trip".into(),
        end_date: None,
        close_date: "2026-05-20".into(),
    };
    let close = CloseProjectInputDto {
        name: preview.name.clone(),
        status: ProjectStatusDto::Completed,
        end_date: None,
        close_date: preview.close_date.clone(),
        sweep_remaining_balances: true,
    };
    let old = host.read_preview_close_project(preview.clone()).unwrap();
    assert_eq!(old.snapshot_version, host.test_version());
    assert_eq!(
        old.data,
        host.preview_close_project(preview.clone()).unwrap()
    );
    host.upsert_project_budget_cap_checked(cap("CNY"), None)
        .unwrap();
    unchanged(&host, || {
        host.close_project(old.snapshot_version, close.clone())
    });
    let fresh = host.read_preview_close_project(preview).unwrap();
    assert!(fresh.snapshot_version > old.snapshot_version);
    host.close_project(fresh.snapshot_version, close).unwrap();
}
