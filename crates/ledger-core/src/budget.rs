//! Zero-based multi-currency envelope budgeting domain types, validation rules,
//! cadence period stepping, and pure evaluation engine (`evaluate_budgets`).
//!
//! Architectural invariants:
//! - Strict zero-based conservation per currency (no cross-currency FX pooling):
//!   `ReadyToAssign[CCY] = CashPool[CCY] - sum(Available(e) for e in CCY)`
//!   `OverspentTotal[CCY] = sum(max(0, -Available(e)) for e in CCY)`
//!   `SafeToAssign[CCY] = ReadyToAssign[CCY] - OverspentTotal[CCY]`
//! - Only `Assets` and `Liabilities` accounts may be marked `on_budget = true`.
//! - Accounting journals remain 100% isolated from budget envelopes and allocations.
//! - Zero silent rounding: all monetary arithmetic uses `ExactDecimal` checked operations.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::{Datelike, Duration, NaiveDate};
use serde::{Deserialize, Serialize};

use crate::decimal::{DecimalError, ExactDecimal};
#[cfg(feature = "specta")]
use crate::decimal::WireDecimal;
use crate::id::{deserialize_entity_id_or_unassigned, AccountId, CurrencyId, EntityId};
use crate::ledger::{Diagnostic, DiagnosticCode, Ledger};
use crate::model::{
    is_reserved_trading_account_name, is_valid_currency_code, Account, AccountType, Project,
    ProjectStatus,
};

pub const MIN_PERSISTED_YEAR: i32 = 1;
pub const MAX_PERSISTED_YEAR: i32 = 9999;
pub const MAX_CADENCE_DAYS: u32 = 36_600;
pub const MAX_CADENCE_WEEKS: u32 = 5_200;
pub const MAX_CADENCE_MONTHS: u32 = 1_200;
pub const MAX_CADENCE_YEARS: u32 = 100;

/// Check whether `date` lies within the persisted 4-digit calendar range `0001-01-01..=9999-12-31`.
#[inline]
pub fn is_valid_persisted_date(date: NaiveDate) -> bool {
    (MIN_PERSISTED_YEAR..=MAX_PERSISTED_YEAR).contains(&date.year())
}

#[inline]
fn min_persisted_date() -> NaiveDate {
    NaiveDate::from_ymd_opt(MIN_PERSISTED_YEAR, 1, 1).expect("0001-01-01 is valid")
}

#[inline]
fn max_persisted_date() -> NaiveDate {
    NaiveDate::from_ymd_opt(MAX_PERSISTED_YEAR, 12, 31).expect("9999-12-31 is valid")
}

fn default_true() -> bool {
    true
}

/// Target evaluation cadence for a budget envelope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum BudgetCadence {
    Total {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "specta", specta(type = Option<String>))]
        start: Option<NaiveDate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "specta", specta(type = Option<String>))]
        end: Option<NaiveDate>,
    },
    Days {
        count: u32,
        #[cfg_attr(feature = "specta", specta(type = String))]
        anchor: NaiveDate,
    },
    Weeks {
        count: u32,
        #[cfg_attr(feature = "specta", specta(type = String))]
        anchor: NaiveDate,
    },
    Months {
        count: u32,
        #[cfg_attr(feature = "specta", specta(type = String))]
        anchor: NaiveDate,
    },
    Years {
        count: u32,
        #[cfg_attr(feature = "specta", specta(type = String))]
        anchor: NaiveDate,
    },
}

/// Per-currency overall budget target cap for a registered `Project` (`budgets/envelopes.toml`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawProjectBudgetCap {
    pub project: String,
    pub currency: String,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub target: ExactDecimal,
}

/// Persistent budget envelope definition (`budgets/envelopes.toml`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawBudgetEnvelope {
    #[serde(default, deserialize_with = "deserialize_entity_id_or_unassigned")]
    pub id: EntityId,
    pub name: String,
    #[serde(default)]
    pub project: Option<String>,
    pub currency: String,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub match_all_outflows: bool,
    pub cadence: BudgetCadence,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub target: ExactDecimal,
    #[serde(default = "default_true")]
    pub rollover: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub archived_at: Option<NaiveDate>,
}

/// Dated budget allocation / inter-envelope move (`budgets/allocations/YYYY.toml`).
///
/// - `from_envelope == None`: allocate from the currency's Ready-to-Assign pool.
/// - `to_envelope == None`: return funds back to the currency's Ready-to-Assign pool.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawBudgetAllocation {
    #[serde(default, deserialize_with = "deserialize_entity_id_or_unassigned")]
    pub id: EntityId,
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub date: NaiveDate,
    pub currency: String,
    #[serde(default)]
    pub from_envelope: Option<EntityId>,
    #[serde(default)]
    pub to_envelope: Option<EntityId>,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub amount: ExactDecimal,
    #[serde(default)]
    pub memo: Option<String>,
}

/// Breakdown entry for budget-crossing outflows/inflows (`date <= as_of`) that matched no envelope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnbudgetedOutflowItem {
    pub project: Option<String>,
    pub account: String,
    pub amount: ExactDecimal,
    pub tx_count: u32,
    pub tx_ids: Vec<EntityId>,
}

/// Zero-based pool evaluation for a single currency at `as_of`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrencyBudgetPool {
    pub currency: String,
    pub cash_pool: ExactDecimal,
    pub assigned_available_total: ExactDecimal,
    pub ready_to_assign: ExactDecimal,
    pub overspent_total: ExactDecimal,
    pub safe_to_assign: ExactDecimal,
    pub swept_back_total: ExactDecimal,
    pub unbudgeted_outflow_total: ExactDecimal,
    pub unbudgeted_items: Vec<UnbudgetedOutflowItem>,
}

/// Real-time evaluation of a single `RawBudgetEnvelope` at `as_of`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeEvaluation {
    pub envelope: RawBudgetEnvelope,
    pub period_start: Option<NaiveDate>,
    pub period_end: Option<NaiveDate>,
    pub carryover_in: ExactDecimal,
    pub period_assigned: ExactDecimal,
    pub period_activity: ExactDecimal,
    pub period_activity_tx_ids: Vec<EntityId>,
    pub cumulative_assigned: ExactDecimal,
    pub cumulative_activity: ExactDecimal,
    pub swept_back: ExactDecimal,
    pub scheduled_in_period: ExactDecimal,
    pub available: ExactDecimal,
    pub underfunded: ExactDecimal,
}

/// Per-currency budget summary for a registered `Project` at `as_of`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBudgetCurrencySummary {
    pub currency: String,
    pub cap_target: Option<ExactDecimal>,
    pub envelopes_target_total: ExactDecimal,
    pub assigned_total: ExactDecimal,
    pub activity_total: ExactDecimal,
    pub scheduled_total: ExactDecimal,
    pub available_total: ExactDecimal,
    pub unbudgeted_outflow_total: ExactDecimal,
}

/// Full metadata and per-currency budget rollup for a registered `Project`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBudgetEvaluation {
    pub name: String,
    pub status: ProjectStatus,
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
    pub description: Option<String>,
    pub currencies: Vec<ProjectBudgetCurrencySummary>,
}

/// Complete pure evaluation result of workspace budgets at `as_of_date`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSnapshot {
    pub as_of_date: NaiveDate,
    pub budget_start_date: Option<NaiveDate>,
    pub on_budget_accounts: Vec<String>,
    pub pools: BTreeMap<String, CurrencyBudgetPool>,
    pub projects: Vec<ProjectBudgetEvaluation>,
    pub envelopes: Vec<EnvelopeEvaluation>,
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn validate_budget_currency(code: &str) -> Result<(), Diagnostic> {
    if code.is_empty() {
        return Err(Diagnostic::error(
            DiagnosticCode::EmptyCurrency,
            "budget currency code must not be empty",
        ));
    }
    if !is_valid_currency_code(code) {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidCurrencyCode,
            format!("invalid budget currency code '{code}'"),
        ));
    }
    Ok(())
}

fn validate_category_prefix(
    prefix: &str,
    on_budget_account_names: &HashSet<&str>,
    envelope_id: EntityId,
    envelope_name: &str,
) -> Result<(), Diagnostic> {
    if prefix.is_empty()
        || prefix.trim() != prefix
        || prefix.split(':').any(|seg| seg.trim().is_empty())
    {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidBudgetEnvelope,
            format!(
                "budget envelope '{}' ({envelope_id}) has invalid category prefix '{prefix}'",
                envelope_name
            ),
        )
        .with_entity(envelope_id));
    }

    match AccountType::from_account_name(prefix) {
        Some(AccountType::Expenses | AccountType::Assets | AccountType::Liabilities) => {}
        Some(AccountType::Income | AccountType::Equity) => {
            return Err(Diagnostic::error(
                DiagnosticCode::InvalidBudgetEnvelope,
                format!(
                    "budget envelope '{}' ({envelope_id}) category '{prefix}' cannot target Income or Equity accounts",
                    envelope_name
                ),
            )
            .with_entity(envelope_id)
            .with_account(prefix));
        }
        None => {
            return Err(Diagnostic::error(
                DiagnosticCode::InvalidBudgetEnvelope,
                format!(
                    "budget envelope '{}' ({envelope_id}) category '{prefix}' must start with Expenses, Assets, or Liabilities",
                    envelope_name
                ),
            )
            .with_entity(envelope_id)
            .with_account(prefix));
        }
    }

    if on_budget_account_names.contains(prefix) {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidBudgetEnvelope,
            format!(
                "budget envelope '{}' ({envelope_id}) category '{prefix}' cannot point to an on-budget account",
                envelope_name
            ),
        )
        .with_entity(envelope_id)
        .with_account(prefix));
    }

    Ok(())
}

/// Resolve effective `[start, end]` window bounds for a `Total` cadence envelope,
/// falling back to the attached project's `start_date`/`end_date` when explicit bounds are `None`.
#[inline]
pub fn resolve_total_cadence_bounds(
    start: Option<NaiveDate>,
    end: Option<NaiveDate>,
    project: Option<&Project>,
) -> (Option<NaiveDate>, Option<NaiveDate>) {
    resolve_total_cadence_bounds_dates(
        start,
        end,
        project.and_then(|p| p.start_date),
        project.and_then(|p| p.end_date),
    )
}

#[inline]
pub(crate) fn resolve_total_cadence_bounds_dates(
    start: Option<NaiveDate>,
    end: Option<NaiveDate>,
    proj_start: Option<NaiveDate>,
    proj_end: Option<NaiveDate>,
) -> (Option<NaiveDate>, Option<NaiveDate>) {
    (start.or(proj_start), end.or(proj_end))
}

/// Validate that updating `project_name` to `(proj_start, proj_end)` does not invert any attached
/// `Total` cadence envelope's effective `[start, end]` window.
pub(crate) fn validate_project_total_envelopes(
    project_name: &str,
    proj_start: Option<NaiveDate>,
    proj_end: Option<NaiveDate>,
    envelopes: &[RawBudgetEnvelope],
) -> Result<(), Diagnostic> {
    for env in envelopes {
        if env.project.as_deref() == Some(project_name) {
            if let BudgetCadence::Total { start, end } = &env.cadence {
                let (eff_start, eff_end) =
                    resolve_total_cadence_bounds_dates(*start, *end, proj_start, proj_end);
                if let (Some(es), Some(ee)) = (eff_start, eff_end) {
                    if es > ee {
                        return Err(Diagnostic::error(
                            DiagnosticCode::InvalidBudgetEnvelope,
                            format!(
                                "budget envelope '{}' ({}) effective Total cadence start ({es}) must not be after end ({ee})",
                                env.name, env.id
                            ),
                        )
                        .with_entity(env.id));
                    }
                }
            }
        }
    }
    Ok(())
}

fn validate_cadence(
    cadence: &BudgetCadence,
    project: Option<&Project>,
    envelope_id: EntityId,
    envelope_name: &str,
) -> Result<(), Diagnostic> {
    match cadence {
        BudgetCadence::Total { start, end } => {
            if let Some(s) = start {
                if !is_valid_persisted_date(*s) {
                    return Err(Diagnostic::error(
                        DiagnosticCode::InvalidBudgetEnvelope,
                        format!(
                            "budget envelope '{}' ({envelope_id}) Total cadence start ({s}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                            envelope_name
                        ),
                    )
                    .with_entity(envelope_id));
                }
            }
            if let Some(e) = end {
                if !is_valid_persisted_date(*e) {
                    return Err(Diagnostic::error(
                        DiagnosticCode::InvalidBudgetEnvelope,
                        format!(
                            "budget envelope '{}' ({envelope_id}) Total cadence end ({e}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                            envelope_name
                        ),
                    )
                    .with_entity(envelope_id));
                }
            }
            let (eff_start, eff_end) = resolve_total_cadence_bounds(*start, *end, project);
            if let (Some(es), Some(ee)) = (eff_start, eff_end) {
                if es > ee {
                    return Err(Diagnostic::error(
                        DiagnosticCode::InvalidBudgetEnvelope,
                        format!(
                            "budget envelope '{}' ({envelope_id}) effective Total cadence start ({es}) must not be after end ({ee})",
                            envelope_name
                        ),
                    )
                    .with_entity(envelope_id));
                }
            }
            Ok(())
        }
        BudgetCadence::Days { count, anchor } => {
            validate_periodic_cadence_bounds("Days", *count, MAX_CADENCE_DAYS, *anchor, envelope_id, envelope_name)
        }
        BudgetCadence::Weeks { count, anchor } => {
            validate_periodic_cadence_bounds("Weeks", *count, MAX_CADENCE_WEEKS, *anchor, envelope_id, envelope_name)
        }
        BudgetCadence::Months { count, anchor } => {
            validate_periodic_cadence_bounds("Months", *count, MAX_CADENCE_MONTHS, *anchor, envelope_id, envelope_name)
        }
        BudgetCadence::Years { count, anchor } => {
            validate_periodic_cadence_bounds("Years", *count, MAX_CADENCE_YEARS, *anchor, envelope_id, envelope_name)
        }
    }
}

fn validate_periodic_cadence_bounds(
    label: &str,
    count: u32,
    max_count: u32,
    anchor: NaiveDate,
    envelope_id: EntityId,
    envelope_name: &str,
) -> Result<(), Diagnostic> {
    if !(1..=max_count).contains(&count) {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidBudgetEnvelope,
            format!(
                "budget envelope '{}' ({envelope_id}) {label} cadence count must be in 1..={max_count}, got {count}",
                envelope_name
            ),
        )
        .with_entity(envelope_id));
    }
    if !is_valid_persisted_date(anchor) {
        return Err(Diagnostic::error(
            DiagnosticCode::InvalidBudgetEnvelope,
            format!(
                "budget envelope '{}' ({envelope_id}) {label} cadence anchor ({anchor}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                envelope_name
            ),
        )
        .with_entity(envelope_id));
    }
    Ok(())
}

/// Validate all budget project caps, envelopes, and allocations against declared accounts & projects.
pub(crate) fn validate_budget_state(
    accounts: &[Account],
    projects: &[Project],
    budget_start_date: Option<NaiveDate>,
    caps: &[RawProjectBudgetCap],
    envelopes: &[RawBudgetEnvelope],
    allocations: &[RawBudgetAllocation],
) -> Result<(), Vec<Diagnostic>> {
    let mut errors: Vec<Diagnostic> = Vec::new();

    if let Some(sd) = budget_start_date {
        if !is_valid_persisted_date(sd) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "budget start_date ({sd}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}"
                    ),
                )
                .with_date(sd),
            );
        }
    }

    let on_budget_names: HashSet<&str> = accounts
        .iter()
        .filter(|a| !a.is_system_trading && a.on_budget)
        .map(|a| a.name.as_str())
        .collect();
    let project_by_name: HashMap<&str, &Project> =
        projects.iter().map(|p| (p.name.as_str(), p)).collect();
    for proj in projects {
        if let Some(sd) = proj.start_date {
            if !is_valid_persisted_date(sd) {
                errors.push(Diagnostic::error(
                    DiagnosticCode::InvalidProjectDates,
                    format!(
                        "project '{}' start_date ({sd}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                        proj.name
                    ),
                ));
            }
        }
        if let Some(ed) = proj.end_date {
            if !is_valid_persisted_date(ed) {
                errors.push(Diagnostic::error(
                    DiagnosticCode::InvalidProjectDates,
                    format!(
                        "project '{}' end_date ({ed}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                        proj.name
                    ),
                ));
            }
        }
        if let (Some(sd), Some(ed)) = (proj.start_date, proj.end_date) {
            if ed < sd {
                errors.push(Diagnostic::error(
                    DiagnosticCode::InvalidProjectDates,
                    format!(
                        "project '{}' end_date ({ed}) must not be before start_date ({sd})",
                        proj.name
                    ),
                ));
            }
        }
    }

    // 1. Validate project caps
    let mut seen_caps: HashSet<(&str, &str)> = HashSet::with_capacity(caps.len());
    for cap in caps {
        if cap.project.is_empty() || cap.project.trim() != cap.project {
            errors.push(Diagnostic::error(
                DiagnosticCode::InvalidBudgetProjectCap,
                format!("project budget cap has invalid project name '{}'", cap.project),
            ));
            continue;
        }
        if !project_by_name.contains_key(cap.project.as_str()) {
            errors.push(Diagnostic::error(
                DiagnosticCode::UnknownProject,
                format!(
                    "project budget cap references unregistered project '{}'",
                    cap.project
                ),
            ));
        }
        if let Err(d) = validate_budget_currency(&cap.currency) {
            errors.push(d);
            continue;
        }
        if cap.target.is_negative() {
            errors.push(Diagnostic::error(
                DiagnosticCode::InvalidBudgetProjectCap,
                format!(
                    "project budget cap for '{}' ({}) must have target >= 0, got {}",
                    cap.project, cap.currency, cap.target
                ),
            ));
        }
        if !seen_caps.insert((cap.project.as_str(), cap.currency.as_str())) {
            errors.push(Diagnostic::error(
                DiagnosticCode::InvalidBudgetProjectCap,
                format!(
                    "duplicate project budget cap for project '{}' and currency '{}'",
                    cap.project, cap.currency
                ),
            ));
        }
    }

    // 2. Validate envelopes
    let mut envelope_ccy_by_id: HashMap<EntityId, &str> = HashMap::with_capacity(envelopes.len());
    let mut seen_names_in_scope: HashSet<(Option<&str>, &str, &str)> =
        HashSet::with_capacity(envelopes.len());
    let mut active_prefixes_in_scope: HashMap<(Option<&str>, &str), HashSet<&str>> = HashMap::new();
    let mut active_catch_all_in_scope: HashSet<(Option<&str>, &str)> = HashSet::new();

    for env in envelopes {
        if env.id.is_unassigned() {
            errors.push(Diagnostic::error(
                DiagnosticCode::InvalidBudgetEnvelope,
                format!("budget envelope '{}' must have a positive id (got 0)", env.name),
            ));
            continue;
        }
        if envelope_ccy_by_id.contains_key(&env.id) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::DuplicateId,
                    format!("duplicate budget envelope id {}", env.id),
                )
                .with_entity(env.id),
            );
            continue;
        }

        if env.name.is_empty() || env.name.trim() != env.name {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "budget envelope {} name '{}' must be non-empty and trimmed",
                        env.id, env.name
                    ),
                )
                .with_entity(env.id),
            );
        }

        let mut attached_project: Option<&Project> = None;
        if let Some(proj) = env.project.as_deref() {
            if proj.is_empty() || proj.trim() != proj {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::UnknownProject,
                        format!(
                            "budget envelope '{}' ({}) has an empty or untrimmed project name",
                            env.name, env.id
                        ),
                    )
                    .with_entity(env.id),
                );
            } else if let Some(&found) = project_by_name.get(proj) {
                attached_project = Some(found);
            } else {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::UnknownProject,
                        format!(
                            "budget envelope '{}' ({}) references unregistered project '{}'",
                            env.name, env.id, proj
                        ),
                    )
                    .with_entity(env.id),
                );
            }
        }

        if let Err(d) = validate_budget_currency(&env.currency) {
            errors.push(d.with_entity(env.id));
            continue;
        }

        envelope_ccy_by_id.insert(env.id, env.currency.as_str());

        let scope = (env.project.as_deref(), env.currency.as_str());
        if !env.name.trim().is_empty()
            && !seen_names_in_scope.insert((scope.0, scope.1, env.name.as_str()))
        {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "duplicate budget envelope name '{}' within scope ({}, {})",
                        env.name,
                        scope.0.unwrap_or("General"),
                        scope.1
                    ),
                )
                .with_entity(env.id),
            );
        }

        if env.target.is_negative() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "budget envelope '{}' ({}) target must be >= 0, got {}",
                        env.name, env.id, env.target
                    ),
                )
                .with_entity(env.id),
            );
        }

        if let Err(d) = validate_cadence(&env.cadence, attached_project, env.id, &env.name) {
            errors.push(d);
        }

        if !env.archived && env.archived_at.is_some() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "budget envelope '{}' ({}) cannot have archived_at set when archived=false",
                        env.name, env.id
                    ),
                )
                .with_entity(env.id),
            );
        }
        if let Some(ad) = env.archived_at {
            if !is_valid_persisted_date(ad) {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::InvalidBudgetEnvelope,
                        format!(
                            "budget envelope '{}' ({}) archived_at ({ad}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                            env.name, env.id
                        ),
                    )
                    .with_entity(env.id),
                );
            }
        }

        if env.match_all_outflows && !env.categories.is_empty() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "budget envelope '{}' ({}) with match_all_outflows=true must have empty categories",
                        env.name, env.id
                    ),
                )
                .with_entity(env.id),
            );
        }

        let mut seen_own_cats: HashSet<&str> = HashSet::with_capacity(env.categories.len());
        for cat in &env.categories {
            if let Err(d) = validate_category_prefix(cat, &on_budget_names, env.id, &env.name) {
                errors.push(d);
                continue;
            }
            if !seen_own_cats.insert(cat.as_str()) {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::InvalidBudgetEnvelope,
                        format!(
                            "budget envelope '{}' ({}) lists duplicate category prefix '{cat}'",
                            env.name, env.id
                        ),
                    )
                    .with_entity(env.id),
                );
                continue;
            }
            if !env.archived {
                let scope_prefixes = active_prefixes_in_scope.entry(scope).or_default();
                if !scope_prefixes.insert(cat.as_str()) {
                    errors.push(
                        Diagnostic::error(
                            DiagnosticCode::InvalidBudgetEnvelope,
                            format!(
                                "duplicate active category prefix '{cat}' in scope ({}, {})",
                                scope.0.unwrap_or("General"),
                                scope.1
                            ),
                        )
                        .with_entity(env.id)
                        .with_account(cat),
                    );
                }
            }
        }

        if !env.archived && env.match_all_outflows && !active_catch_all_in_scope.insert(scope) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetEnvelope,
                    format!(
                        "at most one active envelope may set match_all_outflows=true in scope ({}, {})",
                        scope.0.unwrap_or("General"),
                        scope.1
                    ),
                )
                .with_entity(env.id),
            );
        }
    }

    // 3. Validate allocations
    let mut seen_alloc_ids: HashSet<EntityId> = HashSet::with_capacity(allocations.len());
    for alloc in allocations {
        if alloc.id.is_unassigned() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetAllocation,
                    format!("budget allocation on {} must have a positive id (got 0)", alloc.date),
                )
                .with_date(alloc.date),
            );
            continue;
        }
        if !seen_alloc_ids.insert(alloc.id) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::DuplicateId,
                    format!("duplicate budget allocation id {}", alloc.id),
                )
                .with_entity(alloc.id)
                .with_date(alloc.date),
            );
            continue;
        }

        if !is_valid_persisted_date(alloc.date) {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetAllocation,
                    format!(
                        "budget allocation {} date ({}) must have year in {MIN_PERSISTED_YEAR:04}..={MAX_PERSISTED_YEAR:04}",
                        alloc.id, alloc.date
                    ),
                )
                .with_entity(alloc.id)
                .with_date(alloc.date),
            );
        }

        if let Err(d) = validate_budget_currency(&alloc.currency) {
            errors.push(d.with_entity(alloc.id).with_date(alloc.date));
            continue;
        }

        if !alloc.amount.is_positive() {
            errors.push(
                Diagnostic::error(
                    DiagnosticCode::InvalidBudgetAllocation,
                    format!(
                        "budget allocation {} amount must be strictly positive, got {}",
                        alloc.id, alloc.amount
                    ),
                )
                .with_entity(alloc.id)
                .with_date(alloc.date),
            );
        }

        match (alloc.from_envelope, alloc.to_envelope) {
            (None, None) => {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::InvalidBudgetAllocation,
                        format!(
                            "budget allocation {} cannot have both from_envelope and to_envelope as None",
                            alloc.id
                        ),
                    )
                    .with_entity(alloc.id)
                    .with_date(alloc.date),
                );
            }
            (Some(from_id), Some(to_id)) if from_id == to_id => {
                errors.push(
                    Diagnostic::error(
                        DiagnosticCode::InvalidBudgetAllocation,
                        format!(
                            "budget allocation {} cannot transfer from envelope {} to itself",
                            alloc.id, from_id
                        ),
                    )
                    .with_entity(alloc.id)
                    .with_date(alloc.date),
                );
            }
            _ => {}
        }

        for (role, opt_id) in [
            ("from_envelope", alloc.from_envelope),
            ("to_envelope", alloc.to_envelope),
        ] {
            if let Some(env_id) = opt_id {
                match envelope_ccy_by_id.get(&env_id) {
                    None => {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidBudgetAllocation,
                                format!(
                                    "budget allocation {} {role} references unknown envelope id {env_id}",
                                    alloc.id
                                ),
                            )
                            .with_entity(alloc.id)
                            .with_date(alloc.date),
                        );
                    }
                    Some(&env_ccy) if env_ccy != alloc.currency => {
                        errors.push(
                            Diagnostic::error(
                                DiagnosticCode::InvalidBudgetAllocation,
                                format!(
                                    "budget allocation {} currency '{}' does not match {role} {env_id} currency '{env_ccy}'",
                                    alloc.id, alloc.currency
                                ),
                            )
                            .with_entity(alloc.id)
                            .with_date(alloc.date),
                        );
                    }
                    Some(_) => {}
                }
            }
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

// ---------------------------------------------------------------------------
// Cadence Period Arithmetic
// ---------------------------------------------------------------------------

fn checked_month_end_day(year: i32, month: u32) -> Option<u32> {
    if !(MIN_PERSISTED_YEAR..=MAX_PERSISTED_YEAR).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    if month == 12 {
        Some(31)
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1)?
            .pred_opt()
            .map(|d| d.day())
    }
}

fn month_step_start(anchor: NaiveDate, step_months: i64, k: i64) -> Option<NaiveDate> {
    if !is_valid_persisted_date(anchor) || step_months <= 0 {
        return None;
    }
    let anchor_ym = (anchor.year() as i64)
        .checked_mul(12)?
        .checked_add(anchor.month() as i64 - 1)?;
    let offset = k.checked_mul(step_months)?;
    let target_ym = anchor_ym.checked_add(offset)?;
    let year = i32::try_from(target_ym.div_euclid(12)).ok()?;
    let month = (target_ym.rem_euclid(12) + 1) as u32;
    let last_day = checked_month_end_day(year, month)?;
    let day = anchor.day().min(last_day);
    NaiveDate::from_ymd_opt(year, month, day).filter(|d| is_valid_persisted_date(*d))
}

fn periodic_start_for_index(cadence: &BudgetCadence, k: i64) -> Option<NaiveDate> {
    match cadence {
        BudgetCadence::Total { .. } => None,
        BudgetCadence::Days { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = (*count).max(1) as i64;
            let days = k.checked_mul(step)?;
            let delta = Duration::try_days(days)?;
            anchor
                .checked_add_signed(delta)
                .filter(|d| is_valid_persisted_date(*d))
        }
        BudgetCadence::Weeks { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = ((*count).max(1) as i64).checked_mul(7)?;
            let days = k.checked_mul(step)?;
            let delta = Duration::try_days(days)?;
            anchor
                .checked_add_signed(delta)
                .filter(|d| is_valid_persisted_date(*d))
        }
        BudgetCadence::Months { count, anchor } => {
            month_step_start(*anchor, (*count).max(1) as i64, k)
        }
        BudgetCadence::Years { count, anchor } => {
            let step_months = ((*count).max(1) as i64).checked_mul(12)?;
            month_step_start(*anchor, step_months, k)
        }
    }
}

/// For periodic cadences (`Days`, `Weeks`, `Months`, `Years`), returns `(period_index, period_start, period_end)`
/// containing `date` (`period_start <= date <= period_end`) within `0001-01-01..=9999-12-31`.
/// Returns `None` for `Total` or dates outside the persisted 4-digit year domain.
pub fn periodic_index_and_bounds(
    cadence: &BudgetCadence,
    date: NaiveDate,
) -> Option<(i64, NaiveDate, NaiveDate)> {
    if !is_valid_persisted_date(date) {
        return None;
    }
    match cadence {
        BudgetCadence::Total { .. } => None,
        BudgetCadence::Days { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = (*count).max(1) as i64;
            let delta = (date - *anchor).num_days();
            let k = delta.div_euclid(step);
            let start = periodic_start_for_index(cadence, k).unwrap_or_else(min_persisted_date);
            let end = k
                .checked_add(1)
                .and_then(|next_k| periodic_start_for_index(cadence, next_k))
                .and_then(|d| d.pred_opt())
                .filter(|d| is_valid_persisted_date(*d))
                .unwrap_or_else(max_persisted_date);
            Some((k, start, end))
        }
        BudgetCadence::Weeks { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = ((*count).max(1) as i64).checked_mul(7)?;
            let delta = (date - *anchor).num_days();
            let k = delta.div_euclid(step);
            let start = periodic_start_for_index(cadence, k).unwrap_or_else(min_persisted_date);
            let end = k
                .checked_add(1)
                .and_then(|next_k| periodic_start_for_index(cadence, next_k))
                .and_then(|d| d.pred_opt())
                .filter(|d| is_valid_persisted_date(*d))
                .unwrap_or_else(max_persisted_date);
            Some((k, start, end))
        }
        BudgetCadence::Months { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = (*count).max(1) as i64;
            month_based_index_and_bounds(cadence, *anchor, step, date)
        }
        BudgetCadence::Years { count, anchor } => {
            if !is_valid_persisted_date(*anchor) {
                return None;
            }
            let step = ((*count).max(1) as i64).checked_mul(12)?;
            month_based_index_and_bounds(cadence, *anchor, step, date)
        }
    }
}

fn month_based_index_and_bounds(
    cadence: &BudgetCadence,
    anchor: NaiveDate,
    step_months: i64,
    date: NaiveDate,
) -> Option<(i64, NaiveDate, NaiveDate)> {
    if step_months <= 0 {
        return None;
    }
    let anchor_ym = (anchor.year() as i64) * 12 + (anchor.month() as i64 - 1);
    let date_ym = (date.year() as i64) * 12 + (date.month() as i64 - 1);
    let mut k = (date_ym - anchor_ym).div_euclid(step_months);

    let mut back_steps = 0u8;
    while back_steps < 4 && periodic_start_for_index(cadence, k).is_some_and(|s| s > date) {
        k = k.checked_sub(1)?;
        back_steps += 1;
    }

    let mut fwd_steps = 0u8;
    while fwd_steps < 4 {
        let Some(next_k) = k.checked_add(1) else {
            break;
        };
        let Some(next_s) = periodic_start_for_index(cadence, next_k) else {
            break;
        };
        if next_s <= date {
            k = next_k;
            fwd_steps += 1;
        } else {
            break;
        }
    }

    let start = periodic_start_for_index(cadence, k).unwrap_or_else(min_persisted_date);
    let end = k
        .checked_add(1)
        .and_then(|next_k| periodic_start_for_index(cadence, next_k))
        .and_then(|d| d.pred_opt())
        .filter(|d| is_valid_persisted_date(*d))
        .unwrap_or_else(max_persisted_date);
    Some((k, start, end))
}

/// Resolve `[period_start, period_end]` for any `BudgetCadence` at `as_of`.
/// For `Total`, uses explicit `start`/`end` if provided, falling back to the project's
/// `start_date`/`end_date` when attached to a project, or unbounded (`None`).
/// For periodic cadences, if the next period start overflows `9999-12-31`, `period_end` is `9999-12-31`.
pub fn cadence_period_at(
    cadence: &BudgetCadence,
    project: Option<&Project>,
    as_of: NaiveDate,
) -> (Option<NaiveDate>, Option<NaiveDate>) {
    match cadence {
        BudgetCadence::Total { start, end } => resolve_total_cadence_bounds(*start, *end, project),
        _ => match periodic_index_and_bounds(cadence, as_of) {
            Some((_, s, e)) => (Some(s), Some(e)),
            None => (None, None),
        },
    }
}

// ---------------------------------------------------------------------------
// Pure Budget Evaluation Engine
// ---------------------------------------------------------------------------

fn account_matches_prefix(account: &str, prefix: &str) -> bool {
    account == prefix
        || account
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with(':'))
}

/// Match `(project, account, currency, posting_date)` against candidate envelopes in that `(project, currency)` scope:
/// 1. Strict `envelope.project == project` and `envelope.currency == currency`.
/// 2. Prefer non-archived envelopes (`tier = 0`) over archived envelopes (`tier = 1`).
///    Archived envelopes are only eligible if `archived_at.is_none_or(|ad| posting_date <= ad)`.
/// 3. Within each archive tier, prefer longest explicit category prefix match over `match_all_outflows`.
/// 4. Among eligible archived envelopes, prefer most recent `archived_at` (`None` last), then largest `envelope.id`.
fn match_envelope_index(
    envelopes: &[RawBudgetEnvelope],
    scope_indices: &[usize],
    account_name: &str,
    posting_date: NaiveDate,
) -> Option<usize> {
    type MatchKey = (
        u8,
        bool,
        Reverse<usize>,
        (u8, Reverse<NaiveDate>),
        (u8, Reverse<EntityId>, EntityId),
    );
    let mut best: Option<(MatchKey, usize)> = None;

    for &idx in scope_indices {
        let env = &envelopes[idx];
        if env.archived && env.archived_at.is_some_and(|ad| posting_date > ad) {
            continue;
        }

        let mut best_prefix_len: Option<usize> = None;
        for prefix in &env.categories {
            if account_matches_prefix(account_name, prefix) {
                best_prefix_len =
                    Some(best_prefix_len.map_or(prefix.len(), |cur| cur.max(prefix.len())));
            }
        }

        let tier = u8::from(env.archived);
        let archive_order = if !env.archived {
            (0u8, Reverse(NaiveDate::MIN))
        } else if let Some(ad) = env.archived_at {
            (0u8, Reverse(ad))
        } else {
            (1u8, Reverse(NaiveDate::MIN))
        };
        let id_order = if env.archived {
            (1u8, Reverse(env.id), EntityId::UNASSIGNED)
        } else {
            (0u8, Reverse(EntityId::UNASSIGNED), env.id)
        };

        let candidate_key: Option<MatchKey> = if let Some(len) = best_prefix_len {
            Some((tier, false, Reverse(len), archive_order, id_order))
        } else if env.match_all_outflows {
            Some((tier, true, Reverse(0), archive_order, id_order))
        } else {
            None
        };

        if let Some(key) = candidate_key {
            if best.is_none_or(|(best_key, _)| key < best_key) {
                best = Some((key, idx));
            }
        }
    }

    best.map(|(_, idx)| idx)
}

#[derive(Default)]
struct EnvelopeDatedEvents {
    allocs: Vec<(NaiveDate, ExactDecimal)>,
    activities: Vec<(NaiveDate, ExactDecimal, EntityId)>,
    scheduled_in_period: ExactDecimal,
}

/// Evaluate all currency pools, projects, and envelopes at `as_of` as a pure function of `Ledger`.
pub fn evaluate_budgets(ledger: &Ledger, as_of: NaiveDate) -> Result<BudgetSnapshot, DecimalError> {
    evaluate_budgets_with_overrides(ledger, as_of, None, None, None, None)
}

/// Evaluate budgets against a borrowed `&Ledger` with optional candidate overrides for
/// projects, caps, envelopes, or allocations — avoiding any `Ledger::clone()`.
pub fn evaluate_budgets_with_overrides(
    ledger: &Ledger,
    as_of: NaiveDate,
    projects_override: Option<&[Project]>,
    caps_override: Option<&[RawProjectBudgetCap]>,
    envelopes_override: Option<&[RawBudgetEnvelope]>,
    allocations_override: Option<&[RawBudgetAllocation]>,
) -> Result<BudgetSnapshot, DecimalError> {
    let projects = projects_override.unwrap_or_else(|| ledger.projects());
    let envelopes = envelopes_override.unwrap_or_else(|| ledger.budget_envelopes());
    let allocations = allocations_override.unwrap_or_else(|| ledger.budget_allocations());
    let caps = caps_override.unwrap_or_else(|| ledger.budget_project_caps());
    let budget_start_date = ledger.budget_start_date();

    // 1. Identify on-budget accounts B and relevant currencies.
    let mut on_budget_ids: HashSet<AccountId> = HashSet::new();
    let mut on_budget_accounts: Vec<String> = Vec::new();
    let mut relevant_currencies: BTreeSet<String> = BTreeSet::new();

    for acc in ledger.accounts() {
        if !acc.is_system_trading && acc.on_budget {
            on_budget_ids.insert(acc.id);
            on_budget_accounts.push(acc.name.clone());
            if let Some(ref allowed) = acc.allowed_currencies {
                for &cid in allowed {
                    if let Some(code) = ledger.symbols.currency_code(cid) {
                        relevant_currencies.insert(code.to_owned());
                    }
                }
            }
        }
    }
    on_budget_accounts.sort();

    for env in envelopes {
        relevant_currencies.insert(env.currency.clone());
    }
    for alloc in allocations {
        relevant_currencies.insert(alloc.currency.clone());
    }
    for cap in caps {
        relevant_currencies.insert(cap.currency.clone());
    }

    // Compute cash_pool[ccy] = sum(raw_balance(a, ccy, <= as_of) for a in B).
    let all_balances = ledger.all_balances_at(as_of)?;
    let mut cash_pool_by_ccy: BTreeMap<String, ExactDecimal> = BTreeMap::new();
    for &acc_id in &on_budget_ids {
        if let Some(bal) = all_balances.get(&acc_id) {
            for (cid, amt) in bal.iter() {
                if let Some(code) = ledger.symbols.currency_code(cid) {
                    relevant_currencies.insert(code.to_owned());
                    let entry = cash_pool_by_ccy
                        .entry(code.to_owned())
                        .or_insert(ExactDecimal::ZERO);
                    *entry = entry.checked_add(amt)?;
                }
            }
        }
    }

    // Map projects by name and precompute active current period `[period_start, period_end]` per envelope.
    let project_by_name: HashMap<&str, &Project> = projects
        .iter()
        .map(|p| (p.name.as_str(), p))
        .collect();

    let envelope_periods: Vec<(Option<NaiveDate>, Option<NaiveDate>)> = envelopes
        .iter()
        .map(|env| {
            let proj = env
                .project
                .as_deref()
                .and_then(|name| project_by_name.get(name).copied());
            cadence_period_at(&env.cadence, proj, as_of)
        })
        .collect();

    // Index envelopes by `(project, currency)` for O(scope) matching.
    let mut envelopes_by_scope: HashMap<(Option<&str>, &str), Vec<usize>> = HashMap::new();
    let mut env_idx_by_id: HashMap<EntityId, usize> = HashMap::with_capacity(envelopes.len());
    for (idx, env) in envelopes.iter().enumerate() {
        envelopes_by_scope
            .entry((env.project.as_deref(), env.currency.as_str()))
            .or_default()
            .push(idx);
        env_idx_by_id.insert(env.id, idx);
    }

    let mut env_events: Vec<EnvelopeDatedEvents> = (0..envelopes.len())
        .map(|_| EnvelopeDatedEvents::default())
        .collect();

    // Bucket allocations `<= as_of` (and `>= budget_start_date` when configured) into referenced envelopes.
    for alloc in allocations {
        if alloc.date > as_of || budget_start_date.is_some_and(|sd| alloc.date < sd) {
            continue;
        }
        if let Some(from_id) = alloc.from_envelope {
            if let Some(&idx) = env_idx_by_id.get(&from_id) {
                env_events[idx]
                    .allocs
                    .push((alloc.date, alloc.amount.checked_neg()?));
            }
        }
        if let Some(to_id) = alloc.to_envelope {
            if let Some(&idx) = env_idx_by_id.get(&to_id) {
                env_events[idx].allocs.push((alloc.date, alloc.amount));
            }
        }
    }

    // Track unbudgeted outflows by `(currency, project, account) -> (net_amount, matched_tx_ids)`.
    let mut unbudgeted_map: BTreeMap<
        (String, Option<String>, String),
        (ExactDecimal, BTreeSet<EntityId>),
    > = BTreeMap::new();

    // 2. Scan live transactions for budget-crossing postings (<= as_of for actuals, > as_of for scheduled).
    if !on_budget_ids.is_empty() {
        struct TxCcyBoundary {
            currency_id: CurrencyId,
            has_on: bool,
            has_off: bool,
            has_expenses: bool,
            on_budget_net: ExactDecimal,
            non_trading_equity_net: ExactDecimal,
        }

        fn is_equity_funded_off_budget_al(b: &TxCcyBoundary, amt: ExactDecimal) -> bool {
            if b.non_trading_equity_net.is_zero() {
                return false;
            }
            let same_sign = |x: ExactDecimal, y: ExactDecimal| {
                (x.is_positive() && y.is_positive()) || (x.is_negative() && y.is_negative())
            };
            let opp_sign = |x: ExactDecimal, y: ExactDecimal| {
                (x.is_positive() && y.is_negative()) || (x.is_negative() && y.is_positive())
            };
            let abs_ge = |x: ExactDecimal, y: ExactDecimal| {
                let ax = if x.is_negative() {
                    x.checked_neg().unwrap_or(x)
                } else {
                    x
                };
                let ay = if y.is_negative() {
                    y.checked_neg().unwrap_or(y)
                } else {
                    y
                };
                ax >= ay
            };

            // A: Equity stands directly opposite `amt` with enough magnitude to cover it.
            if opp_sign(amt, b.non_trading_equity_net) && abs_ge(b.non_trading_equity_net, amt) {
                return true;
            }
            if !b.has_expenses {
                // B: On-budget cash moved in the same direction as `amt` (cash did not fund it).
                if !b.on_budget_net.is_zero() && same_sign(amt, b.on_budget_net) {
                    return true;
                }
                // C: Equity fully offsets the on-budget cash change (multi-account opening balance).
                if !b.on_budget_net.is_zero()
                    && opp_sign(b.non_trading_equity_net, b.on_budget_net)
                    && abs_ge(b.non_trading_equity_net, b.on_budget_net)
                {
                    return true;
                }
            }
            false
        }

        // Reusable per-tx currency boundary classification over NON-ZERO postings.
        let mut ccy_flags: Vec<TxCcyBoundary> = Vec::with_capacity(4);

        for tx in ledger.live_transactions() {
            if budget_start_date.is_some_and(|sd| tx.date < sd) {
                continue;
            }
            ccy_flags.clear();
            let mut any_on = false;
            let mut any_off = false;

            for p in &tx.postings {
                let amt = p.amount.sum();
                if amt.is_zero() {
                    continue;
                }
                let is_on = on_budget_ids.contains(&p.account_id);
                let acc_opt = ledger.account(p.account_id);
                let is_expense = !is_on
                    && acc_opt.is_some_and(|a| a.root_type == AccountType::Expenses);
                let is_non_trading_equity = !is_on
                    && acc_opt.is_some_and(|a| {
                        a.root_type == AccountType::Equity
                            && !a.is_system_trading
                            && !is_reserved_trading_account_name(&a.name)
                    });
                if is_on {
                    any_on = true;
                } else {
                    any_off = true;
                }
                if let Some(entry) = ccy_flags
                    .iter_mut()
                    .find(|entry| entry.currency_id == p.currency_id)
                {
                    if is_on {
                        entry.has_on = true;
                        entry.on_budget_net = entry.on_budget_net.checked_add(amt)?;
                    } else {
                        entry.has_off = true;
                        if is_expense {
                            entry.has_expenses = true;
                        }
                        if is_non_trading_equity {
                            entry.non_trading_equity_net =
                                entry.non_trading_equity_net.checked_add(amt)?;
                        }
                    }
                } else {
                    ccy_flags.push(TxCcyBoundary {
                        currency_id: p.currency_id,
                        has_on: is_on,
                        has_off: !is_on,
                        has_expenses: is_expense,
                        on_budget_net: if is_on { amt } else { ExactDecimal::ZERO },
                        non_trading_equity_net: if is_non_trading_equity {
                            amt
                        } else {
                            ExactDecimal::ZERO
                        },
                    });
                }
            }

            // Fast skip: pure off-budget tx or pure on-budget transfer!
            if !any_on {
                continue;
            }
            if !any_off {
                if tx.date <= as_of {
                    for entry in &ccy_flags {
                        if let Some(code) = ledger.symbols.currency_code(entry.currency_id) {
                            relevant_currencies.insert(code.to_owned());
                        }
                    }
                }
                continue;
            }

            let tx_project = tx
                .project_id
                .and_then(|pid| ledger.symbols.project_name(pid));

            for p in &tx.postings {
                let amt = p.amount.sum();
                if amt.is_zero() {
                    continue;
                }

                if on_budget_ids.contains(&p.account_id) {
                    if tx.date <= as_of {
                        if let Some(code) = ledger.symbols.currency_code(p.currency_id) {
                            relevant_currencies.insert(code.to_owned());
                        }
                    }
                    continue;
                }

                // Enforce per-currency budget-crossing check so pure off-budget currency legs in a
                // multi-currency transaction never fabricate envelope activity without touching CashPool[ccy].
                let Some(boundary) = ccy_flags
                    .iter()
                    .find(|entry| entry.currency_id == p.currency_id)
                else {
                    continue;
                };
                if !(boundary.has_on && boundary.has_off) {
                    continue;
                }

                let Some(acc) = ledger.account(p.account_id) else {
                    continue;
                };
                if !matches!(
                    acc.root_type,
                    AccountType::Expenses | AccountType::Assets | AccountType::Liabilities
                ) {
                    continue;
                }
                // Skip equity-funded opening balances / equity adjustments while still counting
                // genuine cash-funded transfers that happen to carry a small Equity adjustment leg.
                if matches!(acc.root_type, AccountType::Assets | AccountType::Liabilities)
                    && is_equity_funded_off_budget_al(boundary, amt)
                {
                    continue;
                }

                let Some(ccy_code) = ledger.symbols.currency_code(p.currency_id) else {
                    continue;
                };
                if tx.date <= as_of {
                    relevant_currencies.insert(ccy_code.to_owned());
                }

                let matched_idx = envelopes_by_scope
                    .get(&(tx_project, ccy_code))
                    .and_then(|indices| {
                        match_envelope_index(envelopes, indices, &acc.name, tx.date)
                    });

                if tx.date <= as_of {
                    if let Some(env_idx) = matched_idx {
                        env_events[env_idx].activities.push((tx.date, amt, tx.id));
                    } else {
                        let key = (
                            ccy_code.to_owned(),
                            tx_project.map(str::to_owned),
                            acc.name.clone(),
                        );
                        let entry = unbudgeted_map
                            .entry(key)
                            .or_insert_with(|| (ExactDecimal::ZERO, BTreeSet::new()));
                        entry.0 = entry.0.checked_add(amt)?;
                        entry.1.insert(tx.id);
                    }
                } else if let Some(env_idx) = matched_idx {
                    // Future transaction (`tx.date > as_of`): accumulate into `scheduled_in_period`
                    // iff within the matched envelope's active period `[period_start, period_end]`.
                    let (period_start, period_end) = envelope_periods[env_idx];
                    if period_start.is_none_or(|start| tx.date >= start)
                        && period_end.is_none_or(|end| tx.date <= end)
                    {
                        let cur = env_events[env_idx].scheduled_in_period;
                        env_events[env_idx].scheduled_in_period = cur.checked_add(amt)?;
                    }
                }
            }
        }
    }

    // 3. Evaluate each envelope at `as_of`.
    let mut evaluated_envelopes: Vec<EnvelopeEvaluation> = Vec::with_capacity(envelopes.len());
    let mut available_sum_by_ccy: BTreeMap<String, ExactDecimal> = BTreeMap::new();
    let mut overspent_sum_by_ccy: BTreeMap<String, ExactDecimal> = BTreeMap::new();
    let mut swept_sum_by_ccy: BTreeMap<String, ExactDecimal> = BTreeMap::new();

    for (idx, env) in envelopes.iter().enumerate() {
        let (period_start, period_end) = envelope_periods[idx];
        let events = &env_events[idx];

        let mut cumulative_assigned = ExactDecimal::ZERO;
        for &(_, amt) in &events.allocs {
            cumulative_assigned = cumulative_assigned.checked_add(amt)?;
        }
        let mut cumulative_activity = ExactDecimal::ZERO;
        for &(_, amt, _) in &events.activities {
            cumulative_activity = cumulative_activity.checked_add(amt)?;
        }

        let mut period_activity_tx_set: BTreeSet<EntityId> = BTreeSet::new();
        let (carryover_in, period_assigned, period_activity, swept_back, available) =
            match &env.cadence {
                BudgetCadence::Total { .. } => {
                    let mut pre_alloc = ExactDecimal::ZERO;
                    let mut cur_alloc = ExactDecimal::ZERO;
                    for &(d, amt) in &events.allocs {
                        if period_start.is_some_and(|ps| d < ps) {
                            pre_alloc = pre_alloc.checked_add(amt)?;
                        } else if period_end.is_none_or(|pe| d <= pe) {
                            cur_alloc = cur_alloc.checked_add(amt)?;
                        }
                    }
                    let mut pre_act = ExactDecimal::ZERO;
                    let mut cur_act = ExactDecimal::ZERO;
                    for &(d, amt, tx_id) in &events.activities {
                        if period_start.is_some_and(|ps| d < ps) {
                            pre_act = pre_act.checked_add(amt)?;
                        } else if period_end.is_none_or(|pe| d <= pe) {
                            cur_act = cur_act.checked_add(amt)?;
                            period_activity_tx_set.insert(tx_id);
                        }
                    }
                    let carry = pre_alloc.checked_sub(pre_act)?;
                    let avail = cumulative_assigned.checked_sub(cumulative_activity)?;
                    (carry, cur_alloc, cur_act, ExactDecimal::ZERO, avail)
                }
                periodic_cadence => {
                    if let Some((cur_k, ps, _)) = periodic_index_and_bounds(periodic_cadence, as_of)
                    {
                        if env.rollover {
                            let mut pre_alloc = ExactDecimal::ZERO;
                            let mut cur_alloc = ExactDecimal::ZERO;
                            for &(d, amt) in &events.allocs {
                                if d < ps {
                                    pre_alloc = pre_alloc.checked_add(amt)?;
                                } else {
                                    cur_alloc = cur_alloc.checked_add(amt)?;
                                }
                            }
                            let mut pre_act = ExactDecimal::ZERO;
                            let mut cur_act = ExactDecimal::ZERO;
                            for &(d, amt, tx_id) in &events.activities {
                                if d < ps {
                                    pre_act = pre_act.checked_add(amt)?;
                                } else {
                                    cur_act = cur_act.checked_add(amt)?;
                                    period_activity_tx_set.insert(tx_id);
                                }
                            }
                            let carry = pre_alloc.checked_sub(pre_act)?;
                            let avail = carry.checked_add(cur_alloc)?.checked_sub(cur_act)?;
                            (carry, cur_alloc, cur_act, ExactDecimal::ZERO, avail)
                        } else {
                            // Non-rollover periodic cadence: bucket events by period index `k <= cur_k`.
                            // Empty periods are algebraically idempotent after end-of-period sweep (`carry <= 0`),
                            // so stepping over sorted non-empty completed periods `k < cur_k` is exact in O(E log E).
                            let mut prior_deltas: BTreeMap<i64, ExactDecimal> = BTreeMap::new();
                            let mut cur_alloc = ExactDecimal::ZERO;
                            let mut cur_act = ExactDecimal::ZERO;

                            for &(d, amt) in &events.allocs {
                                if let Some((k, _, _)) =
                                    periodic_index_and_bounds(periodic_cadence, d)
                                {
                                    if k < cur_k {
                                        let entry =
                                            prior_deltas.entry(k).or_insert(ExactDecimal::ZERO);
                                        *entry = entry.checked_add(amt)?;
                                    } else {
                                        cur_alloc = cur_alloc.checked_add(amt)?;
                                    }
                                } else {
                                    cur_alloc = cur_alloc.checked_add(amt)?;
                                }
                            }
                            for &(d, amt, tx_id) in &events.activities {
                                if let Some((k, _, _)) =
                                    periodic_index_and_bounds(periodic_cadence, d)
                                {
                                    if k < cur_k {
                                        let entry =
                                            prior_deltas.entry(k).or_insert(ExactDecimal::ZERO);
                                        *entry = entry.checked_sub(amt)?;
                                    } else {
                                        cur_act = cur_act.checked_add(amt)?;
                                        period_activity_tx_set.insert(tx_id);
                                    }
                                } else {
                                    cur_act = cur_act.checked_add(amt)?;
                                    period_activity_tx_set.insert(tx_id);
                                }
                            }

                            let mut carry = ExactDecimal::ZERO;
                            let mut swept = ExactDecimal::ZERO;
                            for (_, delta) in prior_deltas {
                                let end_bal = carry.checked_add(delta)?;
                                if end_bal.is_positive() {
                                    swept = swept.checked_add(end_bal)?;
                                    carry = ExactDecimal::ZERO;
                                } else {
                                    carry = end_bal;
                                }
                            }
                            let avail = carry.checked_add(cur_alloc)?.checked_sub(cur_act)?;
                            (carry, cur_alloc, cur_act, swept, avail)
                        }
                    } else {
                        let avail = cumulative_assigned.checked_sub(cumulative_activity)?;
                        for &(_, _, tx_id) in &events.activities {
                            period_activity_tx_set.insert(tx_id);
                        }
                        (
                            ExactDecimal::ZERO,
                            cumulative_assigned,
                            cumulative_activity,
                            ExactDecimal::ZERO,
                            avail,
                        )
                    }
                }
            };

        let funded_basis = match env.cadence {
            BudgetCadence::Total { .. } => cumulative_assigned,
            _ => period_assigned,
        };
        let raw_shortfall = env.target.checked_sub(funded_basis)?;
        let underfunded = if raw_shortfall.is_positive() {
            raw_shortfall
        } else {
            ExactDecimal::ZERO
        };

        let avail_entry = available_sum_by_ccy
            .entry(env.currency.clone())
            .or_insert(ExactDecimal::ZERO);
        *avail_entry = avail_entry.checked_add(available)?;

        if available.is_negative() {
            let deficit = available.checked_neg()?;
            let over_entry = overspent_sum_by_ccy
                .entry(env.currency.clone())
                .or_insert(ExactDecimal::ZERO);
            *over_entry = over_entry.checked_add(deficit)?;
        }

        if !swept_back.is_zero() {
            let swept_entry = swept_sum_by_ccy
                .entry(env.currency.clone())
                .or_insert(ExactDecimal::ZERO);
            *swept_entry = swept_entry.checked_add(swept_back)?;
        }

        evaluated_envelopes.push(EnvelopeEvaluation {
            envelope: env.clone(),
            period_start,
            period_end,
            carryover_in,
            period_assigned,
            period_activity,
            period_activity_tx_ids: period_activity_tx_set.into_iter().collect(),
            cumulative_assigned,
            cumulative_activity,
            swept_back,
            scheduled_in_period: events.scheduled_in_period,
            available,
            underfunded,
        });
    }

    // 4. Assemble currency pools enforcing conservation identities.
    let mut unbudgeted_by_ccy: BTreeMap<String, (ExactDecimal, Vec<UnbudgetedOutflowItem>)> =
        BTreeMap::new();
    let mut unbudgeted_by_proj_ccy: HashMap<(String, String), ExactDecimal> = HashMap::new();

    for ((ccy, project, account), (amount, tx_set)) in unbudgeted_map {
        if amount.is_zero() {
            continue;
        }
        if let Some(ref proj) = project {
            let p_entry = unbudgeted_by_proj_ccy
                .entry((proj.clone(), ccy.clone()))
                .or_insert(ExactDecimal::ZERO);
            *p_entry = p_entry.checked_add(amount)?;
        }
        let tx_ids: Vec<EntityId> = tx_set.into_iter().collect();
        let tx_count = tx_ids.len() as u32;
        let entry = unbudgeted_by_ccy
            .entry(ccy)
            .or_insert_with(|| (ExactDecimal::ZERO, Vec::new()));
        entry.0 = entry.0.checked_add(amount)?;
        entry.1.push(UnbudgetedOutflowItem {
            project,
            account,
            amount,
            tx_count,
            tx_ids,
        });
    }

    let mut pools: BTreeMap<String, CurrencyBudgetPool> = BTreeMap::new();
    for ccy in relevant_currencies {
        let cash_pool = cash_pool_by_ccy
            .get(&ccy)
            .copied()
            .unwrap_or(ExactDecimal::ZERO);
        let assigned_available_total = available_sum_by_ccy
            .get(&ccy)
            .copied()
            .unwrap_or(ExactDecimal::ZERO);
        let ready_to_assign = cash_pool.checked_sub(assigned_available_total)?;
        let overspent_total = overspent_sum_by_ccy
            .get(&ccy)
            .copied()
            .unwrap_or(ExactDecimal::ZERO);
        let safe_to_assign = ready_to_assign.checked_sub(overspent_total)?;
        let swept_back_total = swept_sum_by_ccy
            .get(&ccy)
            .copied()
            .unwrap_or(ExactDecimal::ZERO);
        let (unbudgeted_outflow_total, unbudgeted_items) = unbudgeted_by_ccy
            .remove(&ccy)
            .unwrap_or_else(|| (ExactDecimal::ZERO, Vec::new()));

        pools.insert(
            ccy.clone(),
            CurrencyBudgetPool {
                currency: ccy,
                cash_pool,
                assigned_available_total,
                ready_to_assign,
                overspent_total,
                safe_to_assign,
                swept_back_total,
                unbudgeted_outflow_total,
                unbudgeted_items,
            },
        );
    }

    // 5. Assemble Project budget evaluations in O(C + E + U + P) time (sorted by project name).
    #[derive(Default)]
    struct ProjectCurrencyAcc {
        cap_target: Option<ExactDecimal>,
        envelopes_target_total: ExactDecimal,
        assigned_total: ExactDecimal,
        activity_total: ExactDecimal,
        scheduled_total: ExactDecimal,
        available_total: ExactDecimal,
        unbudgeted_outflow_total: ExactDecimal,
    }

    let mut acc_by_proj: HashMap<&str, BTreeMap<&str, ProjectCurrencyAcc>> = HashMap::new();
    for cap in caps {
        let entry = acc_by_proj
            .entry(cap.project.as_str())
            .or_default()
            .entry(cap.currency.as_str())
            .or_default();
        entry.cap_target = Some(cap.target);
    }

    for eval in &evaluated_envelopes {
        if let Some(proj_name) = eval.envelope.project.as_deref() {
            let entry = acc_by_proj
                .entry(proj_name)
                .or_default()
                .entry(eval.envelope.currency.as_str())
                .or_default();
            if !eval.envelope.archived {
                entry.envelopes_target_total =
                    entry.envelopes_target_total.checked_add(eval.envelope.target)?;
            }
            entry.assigned_total = entry.assigned_total.checked_add(eval.cumulative_assigned)?;
            entry.activity_total = entry.activity_total.checked_add(eval.cumulative_activity)?;
            entry.scheduled_total = entry.scheduled_total.checked_add(eval.scheduled_in_period)?;
            entry.available_total = entry.available_total.checked_add(eval.available)?;
        }
    }

    for ((proj_name, ccy), amt) in &unbudgeted_by_proj_ccy {
        let entry = acc_by_proj
            .entry(proj_name.as_str())
            .or_default()
            .entry(ccy.as_str())
            .or_default();
        entry.unbudgeted_outflow_total = entry.unbudgeted_outflow_total.checked_add(*amt)?;
    }

    let mut sorted_projects: Vec<&Project> = projects.iter().collect();
    sorted_projects.sort_by(|a, b| a.name.cmp(&b.name));

    let mut project_evals: Vec<ProjectBudgetEvaluation> = Vec::with_capacity(sorted_projects.len());
    for proj in sorted_projects {
        let currencies = match acc_by_proj.remove(proj.name.as_str()) {
            Some(ccy_map) => ccy_map
                .into_iter()
                .map(|(ccy, acc)| ProjectBudgetCurrencySummary {
                    currency: ccy.to_owned(),
                    cap_target: acc.cap_target,
                    envelopes_target_total: acc.envelopes_target_total,
                    assigned_total: acc.assigned_total,
                    activity_total: acc.activity_total,
                    scheduled_total: acc.scheduled_total,
                    available_total: acc.available_total,
                    unbudgeted_outflow_total: acc.unbudgeted_outflow_total,
                })
                .collect(),
            None => Vec::new(),
        };

        project_evals.push(ProjectBudgetEvaluation {
            name: proj.name.clone(),
            status: proj.status,
            start_date: proj.start_date,
            end_date: proj.end_date,
            description: proj.description.clone(),
            currencies,
        });
    }

    Ok(BudgetSnapshot {
        as_of_date: as_of,
        budget_start_date,
        on_budget_accounts,
        pools,
        projects: project_evals,
        envelopes: evaluated_envelopes,
    })
}

/// Evaluate the archived candidate budget snapshot used by `close_project` when sweeping balances
/// against a borrowed `&Ledger` (zero `Ledger::clone()`).
/// Shared by both close preview IPC and commit so previewed per-envelope sweeps match committed
/// allocations identically.
pub fn evaluate_project_close_sweep_snapshot(
    ledger: &Ledger,
    project_name: &str,
    close_date: NaiveDate,
    end_date: Option<NaiveDate>,
) -> Result<(Vec<RawBudgetEnvelope>, bool, BudgetSnapshot), String> {
    let mut candidate_projects: Vec<Project> = ledger.projects().to_vec();
    let proj_idx = candidate_projects
        .iter()
        .position(|p| p.name == project_name)
        .ok_or_else(|| format!("project {project_name} not found"))?;
    if let (Some(sd), Some(ed)) = (candidate_projects[proj_idx].start_date, end_date) {
        if ed < sd {
            return Err(format!(
                "project `{project_name}` end_date ({ed}) cannot precede start_date ({sd})"
            ));
        }
    }
    if let Some(ed) = end_date {
        candidate_projects[proj_idx].end_date = Some(ed);
    }

    let mut after_envelopes = ledger.raw_budget_envelopes();
    let mut envelopes_changed = false;
    for env in &mut after_envelopes {
        if env.project.as_deref() == Some(project_name) && !env.archived {
            env.archived = true;
            env.archived_at = Some(close_date);
            envelopes_changed = true;
        }
    }

    validate_budget_state(
        ledger.accounts(),
        &candidate_projects,
        ledger.budget_start_date(),
        ledger.budget_project_caps(),
        &after_envelopes,
        ledger.budget_allocations(),
    )
    .map_err(|diags| {
        diags
            .into_iter()
            .map(|d| d.message)
            .collect::<Vec<_>>()
            .join("; ")
    })?;

    let snap = evaluate_budgets_with_overrides(
        ledger,
        close_date,
        Some(&candidate_projects),
        None,
        Some(&after_envelopes),
        None,
    )
    .map_err(|e| e.to_string())?;
    Ok((after_envelopes, envelopes_changed, snap))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decimal::PostingAmount;
    use crate::model::{
        LedgerData, RawAccount, RawPosting, RawProject, RawTransaction, TransactionKind,
        TransactionStatus,
    };

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    fn dec(s: &str) -> ExactDecimal {
        ExactDecimal::parse(s).unwrap()
    }

    fn eid(n: u64) -> EntityId {
        EntityId::new(n).unwrap()
    }

    fn acc(name: &str, root_type: AccountType, on_budget: bool) -> RawAccount {
        RawAccount {
            name: name.into(),
            root_type,
            open_date: d(2020, 1, 1),
            close_date: None,
            allowed_currencies: None,
            on_budget,
        }
    }

    fn post(account: &str, amount: &str, currency: &str) -> RawPosting {
        RawPosting {
            account: account.into(),
            amount: PostingAmount::parse(amount).unwrap(),
            currency: currency.into(),
            payee: None,
            tags: vec![],
            links: vec![],
            memo: None,
            auto_trading: false,
        }
    }

    fn std_tx(
        id: u64,
        date: NaiveDate,
        project: Option<&str>,
        postings: Vec<RawPosting>,
    ) -> RawTransaction {
        RawTransaction {
            id: eid(id),
            date,
            kind: TransactionKind::Standard,
            status: TransactionStatus::Cleared,
            seq: None,
            project: project.map(str::to_owned),
            tags: vec![],
            memo: String::new(),
            postings,
        }
    }

    #[test]
    fn single_and_multi_currency_conservation_and_fx_exchange() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank:CNY", AccountType::Assets, true),
                acc("Assets:Bank:AUD", AccountType::Assets, true),
                acc("Income:Salary", AccountType::Income, false),
                acc("Expenses:Food", AccountType::Expenses, false),
                acc("Expenses:Rent", AccountType::Expenses, false),
            ],
            transactions: vec![
                // +10,000 CNY salary
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Bank:CNY", "10000", "CNY"),
                        post("Income:Salary", "-10000", "CNY"),
                    ],
                ),
                // +2,000 AUD consulting
                std_tx(
                    2,
                    d(2026, 5, 2),
                    None,
                    vec![
                        post("Assets:Bank:AUD", "2000", "AUD"),
                        post("Income:Salary", "-2000", "AUD"),
                    ],
                ),
                // Spend 2,500 CNY on Food (overspends 2,000 assignment by 500)
                std_tx(
                    3,
                    d(2026, 5, 5),
                    None,
                    vec![
                        post("Assets:Bank:CNY", "-2500", "CNY"),
                        post("Expenses:Food", "2500", "CNY"),
                    ],
                ),
                // Exchange 4,700 CNY -> 1,000 AUD across on-budget accounts
                RawTransaction {
                    id: eid(4),
                    date: d(2026, 5, 10),
                    kind: TransactionKind::Exchange,
                    status: TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "Exchange CNY to AUD".into(),
                    postings: vec![
                        post("Assets:Bank:CNY", "-4700", "CNY"),
                        post("Assets:Bank:AUD", "1000", "AUD"),
                    ],
                },
            ],
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(101),
                    name: "Food".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("2000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(102),
                    name: "Rent".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Rent".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("4000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(103),
                    name: "AUD Living".into(),
                    project: None,
                    currency: "AUD".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("800"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(201),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(101)),
                    amount: dec("2000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(202),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(102)),
                    amount: dec("4000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(203),
                    date: d(2026, 5, 2),
                    currency: "AUD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(103)),
                    amount: dec("500"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).expect("valid ledger");
        let snap = evaluate_budgets(&ledger, d(2026, 5, 15)).unwrap();

        // CNY pool:
        // CashPool = 10000 - 2500 - 4700 = 2800
        // Food available = 2000 - 2500 = -500; Rent available = 4000 -> sum(Available) = 3500
        // ReadyToAssign = 2800 - 3500 = -700 (FX exchange drained already-assigned CNY!)
        // OverspentTotal = 500
        // SafeToAssign = -700 - 500 = -1200
        let cny = &snap.pools["CNY"];
        assert_eq!(cny.cash_pool, dec("2800"));
        assert_eq!(cny.assigned_available_total, dec("3500"));
        assert_eq!(cny.ready_to_assign, dec("-700"));
        assert_eq!(cny.overspent_total, dec("500"));
        assert_eq!(cny.safe_to_assign, dec("-1200"));
        assert_eq!(cny.unbudgeted_outflow_total, ExactDecimal::ZERO);

        // AUD pool:
        // CashPool = 2000 + 1000 = 3000
        // AUD Living available = 500 -> ReadyToAssign = 2500, OverspentTotal = 0, SafeToAssign = 2500
        let aud = &snap.pools["AUD"];
        assert_eq!(aud.cash_pool, dec("3000"));
        assert_eq!(aud.ready_to_assign, dec("2500"));
        assert_eq!(aud.overspent_total, ExactDecimal::ZERO);
        assert_eq!(aud.safe_to_assign, dec("2500"));
    }

    #[test]
    fn credit_card_on_budget_spending_repayment_and_refund() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Liabilities:CreditCard", AccountType::Liabilities, true),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Shopping", AccountType::Expenses, false),
            ],
            transactions: vec![
                // Opening cash: +5000 USD
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Checking", "5000", "USD"),
                        post("Equity:Opening", "-5000", "USD"),
                    ],
                ),
                // Swipe credit card for $300
                std_tx(
                    2,
                    d(2026, 5, 3),
                    None,
                    vec![
                        post("Liabilities:CreditCard", "-300", "USD"),
                        post("Expenses:Shopping", "300", "USD"),
                    ],
                ),
                // Repay credit card in full ($300 from Checking -> CreditCard)
                std_tx(
                    3,
                    d(2026, 5, 10),
                    None,
                    vec![
                        post("Assets:Checking", "-300", "USD"),
                        post("Liabilities:CreditCard", "300", "USD"),
                    ],
                ),
                // Merchant refunds $80 back to credit card
                std_tx(
                    4,
                    d(2026, 5, 12),
                    None,
                    vec![
                        post("Liabilities:CreditCard", "80", "USD"),
                        post("Expenses:Shopping", "-80", "USD"),
                    ],
                ),
            ],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(1),
                name: "Shopping".into(),
                project: None,
                currency: "USD".into(),
                categories: vec!["Expenses:Shopping".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Months {
                    count: 1,
                    anchor: d(2026, 5, 1),
                },
                target: dec("500"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![RawBudgetAllocation {
                id: eid(10),
                date: d(2026, 5, 1),
                currency: "USD".into(),
                from_envelope: None,
                to_envelope: Some(eid(1)),
                amount: dec("500"),
                memo: None,
            }],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();

        // After card swipe (May 4), before repayment:
        let s1 = evaluate_budgets(&ledger, d(2026, 5, 4)).unwrap();
        assert_eq!(s1.pools["USD"].cash_pool, dec("4700"));
        assert_eq!(s1.envelopes[0].period_activity, dec("300"));
        assert_eq!(s1.envelopes[0].available, dec("200"));
        assert_eq!(s1.pools["USD"].ready_to_assign, dec("4500"));

        // After full repayment (May 10): zero change to envelope or ReadyToAssign!
        let s2 = evaluate_budgets(&ledger, d(2026, 5, 10)).unwrap();
        assert_eq!(s2.pools["USD"].cash_pool, dec("4700"));
        assert_eq!(s2.envelopes[0].period_activity, dec("300"));
        assert_eq!(s2.envelopes[0].available, dec("200"));
        assert_eq!(s2.pools["USD"].ready_to_assign, dec("4500"));

        // After $80 refund (May 12): activity becomes 220, available restored to 280, ReadyToAssign stays 4500!
        let s3 = evaluate_budgets(&ledger, d(2026, 5, 12)).unwrap();
        assert_eq!(s3.pools["USD"].cash_pool, dec("4780"));
        assert_eq!(s3.envelopes[0].period_activity, dec("220"));
        assert_eq!(s3.envelopes[0].available, dec("280"));
        assert_eq!(s3.pools["USD"].ready_to_assign, dec("4500"));
    }

    #[test]
    fn pure_savings_off_budget_investment_off_budget_mortgage_and_mixed_salary() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Assets:Investment:ETF", AccountType::Assets, false),
                acc("Liabilities:Mortgage", AccountType::Liabilities, false),
                acc("Income:Salary", AccountType::Income, false),
                acc("Expenses:Tax", AccountType::Expenses, false),
            ],
            transactions: vec![
                // Mixed salary: 10,000 gross, 1,500 tax withheld, 8,500 net deposited
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Income:Salary", "-10000", "CNY"),
                        post("Expenses:Tax", "1500", "CNY"),
                        post("Assets:Checking", "8500", "CNY"),
                    ],
                ),
                // Transfer 2,000 to off-budget ETF account
                std_tx(
                    2,
                    d(2026, 5, 5),
                    None,
                    vec![
                        post("Assets:Checking", "-2000", "CNY"),
                        post("Assets:Investment:ETF", "2000", "CNY"),
                    ],
                ),
                // Repay 3,000 principal on off-budget Mortgage
                std_tx(
                    3,
                    d(2026, 5, 10),
                    None,
                    vec![
                        post("Assets:Checking", "-3000", "CNY"),
                        post("Liabilities:Mortgage", "3000", "CNY"),
                    ],
                ),
                // Pure off-budget ETF rebalance / mortgage opening (must be completely ignored!)
                std_tx(
                    4,
                    d(2026, 1, 1),
                    None,
                    vec![
                        post("Assets:Investment:ETF", "50000", "CNY"),
                        post("Liabilities:Mortgage", "-50000", "CNY"),
                    ],
                ),
            ],
            budget_envelopes: vec![
                // Pure savings envelope (empty categories, match_all_outflows = false)
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Emergency Fund".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec![],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: dec("5000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                // Off-budget investment envelope
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "ETF DCA".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Assets:Investment".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("2000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                // Off-budget debt repayment envelope
                RawBudgetEnvelope {
                    id: eid(3),
                    name: "Mortgage".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Liabilities:Mortgage".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("3000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                // Tax envelope
                RawBudgetEnvelope {
                    id: eid(4),
                    name: "Income Tax".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Tax".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("1500"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("1000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(2)),
                    amount: dec("2000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(12),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(3)),
                    amount: dec("3000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(13),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(4)),
                    amount: dec("1500"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();
        let snap = evaluate_budgets(&ledger, d(2026, 5, 31)).unwrap();

        // CashPool = 8500 - 2000 - 3000 = 3500
        // Emergency Fund: assigned 1000, spent 0, available 1000, underfunded 4000
        // ETF DCA: assigned 2000, spent 2000, available 0
        // Mortgage: assigned 3000, spent 3000, available 0
        // Income Tax: assigned 1500, spent 1500, available 0
        // Total assigned out of gross 10000 = 7500 -> ReadyToAssign = 3500 - 1000 = 2500!
        assert_eq!(snap.envelopes[0].available, dec("1000"));
        assert_eq!(snap.envelopes[0].underfunded, dec("4000"));
        assert_eq!(snap.envelopes[1].available, ExactDecimal::ZERO);
        assert_eq!(snap.envelopes[2].available, ExactDecimal::ZERO);
        assert_eq!(snap.envelopes[3].available, ExactDecimal::ZERO);

        let pool = &snap.pools["CNY"];
        assert_eq!(pool.cash_pool, dec("3500"));
        assert_eq!(pool.ready_to_assign, dec("2500"));
        assert_eq!(pool.overspent_total, ExactDecimal::ZERO);
        assert_eq!(pool.safe_to_assign, dec("2500"));
    }

    #[test]
    fn project_isolation_longest_prefix_catch_all_unbudgeted_and_scheduled() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Food", AccountType::Expenses, false),
                acc("Expenses:Food:Coffee", AccountType::Expenses, false),
                acc("Expenses:Travel:Hotel", AccountType::Expenses, false),
                acc("Expenses:Travel:Souvenir", AccountType::Expenses, false),
                acc("Expenses:Misc", AccountType::Expenses, false),
            ],
            projects: vec![RawProject {
                name: "Tokyo Trip".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2026, 5, 1)),
                end_date: Some(d(2026, 5, 20)),
                description: Some("Spring trip".into()),
            }],
            transactions: vec![
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Checking", "10000", "CNY"),
                        post("Equity:Opening", "-10000", "CNY"),
                    ],
                ),
                // General coffee -> matches longest prefix Expenses:Food:Coffee (not Expenses:Food)
                std_tx(
                    2,
                    d(2026, 5, 2),
                    None,
                    vec![
                        post("Assets:Checking", "-35", "CNY"),
                        post("Expenses:Food:Coffee", "35", "CNY"),
                    ],
                ),
                // General food -> matches Expenses:Food
                std_tx(
                    3,
                    d(2026, 5, 3),
                    None,
                    vec![
                        post("Assets:Checking", "-120", "CNY"),
                        post("Expenses:Food", "120", "CNY"),
                    ],
                ),
                // General misc -> unmatched! Goes to unbudgeted_outflows
                std_tx(
                    4,
                    d(2026, 5, 4),
                    None,
                    vec![
                        post("Assets:Checking", "-88", "CNY"),
                        post("Expenses:Misc", "88", "CNY"),
                    ],
                ),
                // Tokyo Trip Hotel -> matches Tokyo Hotel explicit prefix
                std_tx(
                    5,
                    d(2026, 5, 5),
                    Some("Tokyo Trip"),
                    vec![
                        post("Assets:Checking", "-2000", "CNY"),
                        post("Expenses:Travel:Hotel", "2000", "CNY"),
                    ],
                ),
                // Tokyo Trip Coffee -> isolated from General Coffee! Matches Tokyo catch-all
                std_tx(
                    6,
                    d(2026, 5, 6),
                    Some("Tokyo Trip"),
                    vec![
                        post("Assets:Checking", "-50", "CNY"),
                        post("Expenses:Food:Coffee", "50", "CNY"),
                    ],
                ),
                // Future scheduled hotel installment inside period (May 18 <= May 20)
                std_tx(
                    7,
                    d(2026, 5, 18),
                    Some("Tokyo Trip"),
                    vec![
                        post("Assets:Checking", "-1500", "CNY"),
                        post("Expenses:Travel:Hotel", "1500", "CNY"),
                    ],
                ),
                // Future transaction AFTER Tokyo Trip period_end (May 25 > May 20) -> NOT in scheduled_in_period
                std_tx(
                    8,
                    d(2026, 5, 25),
                    Some("Tokyo Trip"),
                    vec![
                        post("Assets:Checking", "-400", "CNY"),
                        post("Expenses:Travel:Hotel", "400", "CNY"),
                    ],
                ),
            ],
            budget_project_caps: vec![RawProjectBudgetCap {
                project: "Tokyo Trip".into(),
                currency: "CNY".into(),
                target: dec("6000"),
            }],
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Food".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("1000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "Coffee".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food:Coffee".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("200"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(3),
                    name: "Tokyo Hotel".into(),
                    project: Some("Tokyo Trip".into()),
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Travel:Hotel".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: dec("4000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(4),
                    name: "Tokyo Catch-All".into(),
                    project: Some("Tokyo Trip".into()),
                    currency: "CNY".into(),
                    categories: vec![],
                    match_all_outflows: true,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: dec("1500"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("1000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(2)),
                    amount: dec("200"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(12),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(3)),
                    amount: dec("4000"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(13),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(4)),
                    amount: dec("1500"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();
        let snap = evaluate_budgets(&ledger, d(2026, 5, 10)).unwrap();

        // Food (id 1): spent 120, Coffee (id 2): spent 35
        assert_eq!(snap.envelopes[0].period_activity, dec("120"));
        assert_eq!(snap.envelopes[0].available, dec("880"));
        assert_eq!(snap.envelopes[1].period_activity, dec("35"));
        assert_eq!(snap.envelopes[1].available, dec("165"));

        // Tokyo Hotel (id 3): inherits project [2026-05-01, 2026-05-20], spent 2000, available 2000, scheduled 1500
        assert_eq!(snap.envelopes[2].period_start, Some(d(2026, 5, 1)));
        assert_eq!(snap.envelopes[2].period_end, Some(d(2026, 5, 20)));
        assert_eq!(snap.envelopes[2].period_activity, dec("2000"));
        assert_eq!(snap.envelopes[2].available, dec("2000"));
        assert_eq!(snap.envelopes[2].scheduled_in_period, dec("1500"));

        // Tokyo Catch-All (id 4): caught Tokyo Coffee (50)
        assert_eq!(snap.envelopes[3].period_activity, dec("50"));
        assert_eq!(snap.envelopes[3].available, dec("1450"));

        // Unbudgeted outflow: General Expenses:Misc = 88
        let pool = &snap.pools["CNY"];
        assert_eq!(pool.unbudgeted_outflow_total, dec("88"));
        assert_eq!(pool.unbudgeted_items.len(), 1);
        assert_eq!(pool.unbudgeted_items[0].account, "Expenses:Misc");
        assert_eq!(pool.unbudgeted_items[0].project, None);
        assert_eq!(pool.unbudgeted_items[0].amount, dec("88"));

        // Project summary: cap 6000, envelopes target 5500, assigned 5500, activity 2050, scheduled 1500
        assert_eq!(snap.projects.len(), 1);
        let p_sum = &snap.projects[0].currencies[0];
        assert_eq!(p_sum.cap_target, Some(dec("6000")));
        assert_eq!(p_sum.envelopes_target_total, dec("5500"));
        assert_eq!(p_sum.assigned_total, dec("5500"));
        assert_eq!(p_sum.activity_total, dec("2050"));
        assert_eq!(p_sum.scheduled_total, dec("1500"));
        assert_eq!(p_sum.available_total, dec("3450"));
    }

    #[test]
    fn all_cadences_clamping_and_rollover_false_sweep_vs_deficit_preservation() {
        // 1. Month-end clamping (Jan 31 anchor, count = 1)
        let monthly_jan31 = BudgetCadence::Months {
            count: 1,
            anchor: d(2026, 1, 31),
        };
        assert_eq!(
            periodic_index_and_bounds(&monthly_jan31, d(2026, 2, 15)),
            Some((0, d(2026, 1, 31), d(2026, 2, 27)))
        );
        assert_eq!(
            periodic_index_and_bounds(&monthly_jan31, d(2026, 2, 28)),
            Some((1, d(2026, 2, 28), d(2026, 3, 30)))
        );
        assert_eq!(
            periodic_index_and_bounds(&monthly_jan31, d(2026, 3, 31)),
            Some((2, d(2026, 3, 31), d(2026, 4, 29)))
        );

        // 2. Leap-day clamping (2024-02-29 anchor, count = 1 year)
        let yearly_leap = BudgetCadence::Years {
            count: 1,
            anchor: d(2024, 2, 29),
        };
        assert_eq!(
            periodic_index_and_bounds(&yearly_leap, d(2025, 2, 27)),
            Some((0, d(2024, 2, 29), d(2025, 2, 27)))
        );
        assert_eq!(
            periodic_index_and_bounds(&yearly_leap, d(2025, 2, 28)),
            Some((1, d(2025, 2, 28), d(2026, 2, 27)))
        );
        assert_eq!(
            periodic_index_and_bounds(&yearly_leap, d(2028, 2, 29)),
            Some((4, d(2028, 2, 29), d(2029, 2, 27)))
        );

        // 3. Days & Weeks cadences
        let biweekly = BudgetCadence::Weeks {
            count: 2,
            anchor: d(2026, 5, 4),
        };
        assert_eq!(
            periodic_index_and_bounds(&biweekly, d(2026, 5, 17)),
            Some((0, d(2026, 5, 4), d(2026, 5, 17)))
        );
        assert_eq!(
            periodic_index_and_bounds(&biweekly, d(2026, 5, 18)),
            Some((1, d(2026, 5, 18), d(2026, 5, 31)))
        );

        // 4. rollover = false: positive balance sweeps back to ReadyToAssign, negative deficit carries forward!
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Dining", AccountType::Expenses, false),
            ],
            transactions: vec![
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Checking", "1000", "USD"),
                        post("Equity:Opening", "-1000", "USD"),
                    ],
                ),
                // Period 0 [May 1..May 14]: assigned 200, spent 130 -> +70 positive ending balance (SWEPT!)
                std_tx(
                    2,
                    d(2026, 5, 5),
                    None,
                    vec![
                        post("Assets:Checking", "-130", "USD"),
                        post("Expenses:Dining", "130", "USD"),
                    ],
                ),
                // Period 1 [May 15..May 28]: assigned 100, spent 160 -> -60 deficit (CARRIED FORWARD!)
                std_tx(
                    3,
                    d(2026, 5, 20),
                    None,
                    vec![
                        post("Assets:Checking", "-160", "USD"),
                        post("Expenses:Dining", "160", "USD"),
                    ],
                ),
            ],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(1),
                name: "Biweekly Dining".into(),
                project: None,
                currency: "USD".into(),
                categories: vec!["Expenses:Dining".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Days {
                    count: 14,
                    anchor: d(2026, 5, 1),
                },
                target: dec("200"),
                rollover: false,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2026, 5, 1),
                    currency: "USD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("200"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 5, 15),
                    currency: "USD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("100"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();

        // Check in Period 1 (May 16, before May 20 overspend): Period 0's +70 was swept back to pool!
        // CashPool = 1000 - 130 = 870; Period 1 available = 0 + 100 = 100;
        // ReadyToAssign = 870 - 100 = 770 (= 1000 - 200 - 100 + 70 swept)!
        let s_p1 = evaluate_budgets(&ledger, d(2026, 5, 16)).unwrap();
        assert_eq!(s_p1.envelopes[0].carryover_in, ExactDecimal::ZERO);
        assert_eq!(s_p1.envelopes[0].swept_back, dec("70"));
        assert_eq!(s_p1.envelopes[0].available, dec("100"));
        assert_eq!(s_p1.pools["USD"].ready_to_assign, dec("770"));

        // Check in Period 2 (May 30, [May 29..Jun 11]): Period 1's -60 deficit was NOT erased!
        // CashPool = 1000 - 130 - 160 = 710; Envelope carryover_in = -60, available = -60;
        // ReadyToAssign = 710 - (-60) = 770; OverspentTotal = 60; SafeToAssign = 710!
        let s_p2 = evaluate_budgets(&ledger, d(2026, 5, 30)).unwrap();
        assert_eq!(s_p2.envelopes[0].carryover_in, dec("-60"));
        assert_eq!(s_p2.envelopes[0].swept_back, dec("70"));
        assert_eq!(s_p2.envelopes[0].available, dec("-60"));
        assert_eq!(s_p2.pools["USD"].cash_pool, dec("710"));
        assert_eq!(s_p2.pools["USD"].ready_to_assign, dec("770"));
        assert_eq!(s_p2.pools["USD"].overspent_total, dec("60"));
        assert_eq!(s_p2.pools["USD"].safe_to_assign, dec("710"));
    }

    #[test]
    fn budget_validation_rejects_all_illegal_configurations() {
        let base_accounts = vec![
            acc("Assets:Checking", AccountType::Assets, true),
            acc("Expenses:Food", AccountType::Expenses, false),
            acc("Income:Salary", AccountType::Income, false),
        ];

        // 1. Income/Expenses/Equity cannot have on_budget = true
        let bad_on_budget = Ledger::build(LedgerData {
            accounts: vec![acc("Expenses:Food", AccountType::Expenses, true)],
            ..Default::default()
        })
        .unwrap_err();
        assert!(bad_on_budget
            .iter()
            .any(|d| d.code == DiagnosticCode::InvalidOnBudgetAccount));

        // 2. Category pointing to on_budget account or Income/Equity, or match_all_outflows with non-empty categories
        let bad_env = Ledger::build(LedgerData {
            accounts: base_accounts.clone(),
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "OnBudgetCat".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Assets:Checking".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "IncomeCat".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Income:Salary".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(3),
                    name: "CatchAllWithCats".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: true,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(bad_env.len(), 3);

        // 3. Duplicate category prefix in active envelopes vs allowed when one is archived
        let dup_prefix = Ledger::build(LedgerData {
            accounts: base_accounts.clone(),
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Food A".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "Food B".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            ..Default::default()
        });
        assert!(dup_prefix.is_err());

        // Archiving Food A allows Food B to take over Expenses:Food!
        let archived_ok = Ledger::build(LedgerData {
            accounts: base_accounts.clone(),
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Food Legacy".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: true,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "Food Active".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            ..Default::default()
        });
        assert!(archived_ok.is_ok());

        // 4. Allocation invariants: both None, equal endpoints, non-positive amount, currency mismatch
        let bad_allocs = Ledger::build(LedgerData {
            accounts: base_accounts,
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(1),
                name: "Food".into(),
                project: None,
                currency: "CNY".into(),
                categories: vec!["Expenses:Food".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: ExactDecimal::ZERO,
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: None,
                    amount: dec("100"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: Some(eid(1)),
                    to_envelope: Some(eid(1)),
                    amount: dec("100"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(12),
                    date: d(2026, 5, 1),
                    currency: "USD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("0"),
                    memo: None,
                },
            ],
            ..Default::default()
        })
        .unwrap_err();
        assert!(bad_allocs.len() >= 3);
    }

    #[test]
    fn inter_envelope_moves_archived_fallback_and_set_accounts_on_budget_roundtrip() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, false),
                acc("Assets:Savings", AccountType::Assets, false),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Hobby", AccountType::Expenses, false),
                acc("Expenses:Food", AccountType::Expenses, false),
            ],
            transactions: vec![
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Checking", "2000", "CNY"),
                        post("Equity:Opening", "-2000", "CNY"),
                    ],
                ),
                std_tx(
                    2,
                    d(2026, 5, 5),
                    None,
                    vec![
                        post("Assets:Checking", "-150", "CNY"),
                        post("Expenses:Hobby", "150", "CNY"),
                    ],
                ),
            ],
            budget_envelopes: vec![
                // Archived hobby envelope (no active hobby envelope exists -> historical match stays stable!)
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Old Hobby".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Hobby".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 5, 1),
                    },
                    target: dec("0"),
                    rollover: true,
                    archived: true,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "Savings Transfer".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Assets:Savings".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: None,
                        end: None,
                    },
                    target: dec("500"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            budget_allocations: vec![
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(2)),
                    amount: dec("500"),
                    memo: None,
                },
                // Move 150 from Savings Transfer -> Old Hobby to cover hobby spend
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 5, 5),
                    currency: "CNY".into(),
                    from_envelope: Some(eid(2)),
                    to_envelope: Some(eid(1)),
                    amount: dec("150"),
                    memo: Some("Cover hobby".into()),
                },
            ],
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();
        // Enforce on_budget constraints on upsert_account & set_accounts_on_budget
        assert!(ledger
            .upsert_account(acc("Expenses:Food", AccountType::Expenses, true))
            .is_err());
        // Cannot mark Assets:Savings on_budget=true because envelope 2 targets Assets:Savings!
        assert!(ledger
            .set_accounts_on_budget(&[("Assets:Savings".into(), true)])
            .is_err());
        // Can mark Assets:Checking on_budget=true!
        ledger
            .set_accounts_on_budget(&[("Assets:Checking".into(), true)])
            .unwrap();

        let snap = evaluate_budgets(&ledger, d(2026, 5, 10)).unwrap();
        // Old Hobby: +150 assigned via move, -150 spent = 0 available
        assert_eq!(snap.envelopes[0].period_activity, dec("150"));
        assert_eq!(snap.envelopes[0].available, ExactDecimal::ZERO);
        // Savings Transfer: 500 - 150 = 350 available
        assert_eq!(snap.envelopes[1].available, dec("350"));
        // CashPool = 2000 - 150 = 1850; ReadyToAssign = 1850 - 350 = 1500
        assert_eq!(snap.pools["CNY"].cash_pool, dec("1850"));
        assert_eq!(snap.pools["CNY"].ready_to_assign, dec("1500"));

        // Verify to_raw_data() round-trips on_budget, envelopes, allocations, and caps
        let raw = ledger.to_raw_data();
        let rebuilt = Ledger::build(raw).unwrap();
        assert_eq!(
            evaluate_budgets(&rebuilt, d(2026, 5, 10)).unwrap(),
            snap
        );
    }

    #[test]
    fn mixed_opening_balances_and_zero_amount_on_budget_legs_do_not_fabricate_spending() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank", AccountType::Assets, true),
                acc("Assets:Broker", AccountType::Assets, false),
                acc("Assets:OffCash", AccountType::Assets, false),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Food", AccountType::Expenses, false),
                acc("Expenses:Fee", AccountType::Expenses, false),
            ],
            transactions: vec![
                // 1. Mixed opening balance: +50,000 on-budget Bank, +200,000 off-budget Broker, -250,000 Equity:Opening
                std_tx(
                    1,
                    d(2026, 1, 1),
                    None,
                    vec![
                        post("Assets:Bank", "50000", "CNY"),
                        post("Assets:Broker", "200000", "CNY"),
                        post("Equity:Opening", "-250000", "CNY"),
                    ],
                ),
                // 2. Zero-value on-budget leg on an otherwise pure off-budget expense tx
                std_tx(
                    2,
                    d(2026, 1, 2),
                    None,
                    vec![
                        post("Assets:Bank", "0", "CNY"),
                        post("Assets:OffCash", "-100", "CNY"),
                        post("Expenses:Food", "100", "CNY"),
                    ],
                ),
            ],
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "Broker Investments".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Assets:Broker".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 1, 1),
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "Food".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 1, 1),
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
            ],
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();
        let s1 = evaluate_budgets(&ledger, d(2026, 1, 5)).unwrap();
        let pool1 = &s1.pools["CNY"];
        assert_eq!(pool1.cash_pool, dec("50000"));
        assert_eq!(pool1.ready_to_assign, dec("50000"));
        assert_eq!(pool1.unbudgeted_outflow_total, ExactDecimal::ZERO);
        assert!(pool1.unbudgeted_items.is_empty());
        assert_eq!(s1.envelopes[0].period_activity, ExactDecimal::ZERO);
        assert_eq!(s1.envelopes[0].available, ExactDecimal::ZERO);
        assert!(s1.envelopes[0].period_activity_tx_ids.is_empty());
        assert_eq!(s1.envelopes[1].period_activity, ExactDecimal::ZERO);
        assert!(s1.envelopes[1].period_activity_tx_ids.is_empty());

        // 3. Normal off-budget investment transfer (-5,000 Bank -> +5,000 Broker) and refund (+1,200 Bank <- -1,200 Broker)
        ledger
            .apply_delta(crate::ledger::LedgerDelta::InsertTransaction(std_tx(
                3,
                d(2026, 1, 10),
                None,
                vec![
                    post("Assets:Bank", "-5000", "CNY"),
                    post("Assets:Broker", "5000", "CNY"),
                ],
            )))
            .unwrap();
        ledger
            .apply_delta(crate::ledger::LedgerDelta::InsertTransaction(std_tx(
                4,
                d(2026, 1, 12),
                None,
                vec![
                    post("Assets:Bank", "1200", "CNY"),
                    post("Assets:Broker", "-1200", "CNY"),
                ],
            )))
            .unwrap();

        let s2 = evaluate_budgets(&ledger, d(2026, 1, 15)).unwrap();
        assert_eq!(s2.pools["CNY"].cash_pool, dec("46200"));
        assert_eq!(s2.envelopes[0].period_activity, dec("3800"));
        assert_eq!(s2.envelopes[0].available, dec("-3800"));
        assert_eq!(s2.envelopes[0].period_activity_tx_ids, vec![eid(3), eid(4)]);
        assert_eq!(s2.pools["CNY"].ready_to_assign, dec("50000"));
        assert_eq!(s2.pools["CNY"].safe_to_assign, dec("46200"));
    }

    #[test]
    fn archived_envelope_cutoff_recency_tiebreak_and_sweep_stability() {
        // Reproduces Astra P0 #2: archived envelope 1 + active envelope 2 sharing prefix Expenses:Food;
        // assign 100 to envelope 2, spend 30, archive envelope 2 with sweep -70 -> final balances 0 and 0,
        // and subsequent post-archive spending goes to unbudgeted instead of the archived envelopes.
        let mut envelopes = vec![
            RawBudgetEnvelope {
                id: eid(1),
                name: "Old Trip Food".into(),
                project: Some("Trip".into()),
                currency: "CNY".into(),
                categories: vec!["Expenses:Food".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: ExactDecimal::ZERO,
                rollover: true,
                archived: true,
                archived_at: Some(d(2026, 5, 1)),
            },
            RawBudgetEnvelope {
                id: eid(2),
                name: "Current Trip Food".into(),
                project: Some("Trip".into()),
                currency: "CNY".into(),
                categories: vec!["Expenses:Food".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: dec("100"),
                rollover: true,
                archived: false,
                archived_at: None,
            },
        ];
        let mut allocations = vec![RawBudgetAllocation {
            id: eid(10),
            date: d(2026, 5, 2),
            currency: "CNY".into(),
            from_envelope: None,
            to_envelope: Some(eid(2)),
            amount: dec("100"),
            memo: None,
        }];

        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Food", AccountType::Expenses, false),
            ],
            projects: vec![RawProject {
                name: "Trip".into(),
                status: ProjectStatus::Active,
                start_date: None,
                end_date: None,
                description: None,
            }],
            transactions: vec![
                std_tx(
                    1,
                    d(2026, 5, 1),
                    None,
                    vec![
                        post("Assets:Checking", "500", "CNY"),
                        post("Equity:Opening", "-500", "CNY"),
                    ],
                ),
                // Spend 30 during active period of envelope 2 (May 10)
                std_tx(
                    2,
                    d(2026, 5, 10),
                    Some("Trip"),
                    vec![
                        post("Assets:Checking", "-30", "CNY"),
                        post("Expenses:Food", "30", "CNY"),
                    ],
                ),
                // Post-close spend 25 AFTER May 15 close date (May 20)
                std_tx(
                    3,
                    d(2026, 5, 20),
                    Some("Trip"),
                    vec![
                        post("Assets:Checking", "-25", "CNY"),
                        post("Expenses:Food", "25", "CNY"),
                    ],
                ),
            ],
            budget_envelopes: envelopes.clone(),
            budget_allocations: allocations.clone(),
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();
        // Close on May 15: archive envelope 2 with archived_at = 2026-05-15 and sweep +70
        envelopes[1].archived = true;
        envelopes[1].archived_at = Some(d(2026, 5, 15));
        allocations.push(RawBudgetAllocation {
            id: eid(11),
            date: d(2026, 5, 15),
            currency: "CNY".into(),
            from_envelope: Some(eid(2)),
            to_envelope: None,
            amount: dec("70"),
            memo: Some("Sweep".into()),
        });
        ledger
            .replace_budget_state(vec![], envelopes.clone(), allocations.clone())
            .unwrap();

        let at_close = evaluate_budgets(&ledger, d(2026, 5, 15)).unwrap();
        assert_eq!(at_close.envelopes[0].available, ExactDecimal::ZERO);
        assert_eq!(at_close.envelopes[1].available, ExactDecimal::ZERO);
        assert_eq!(at_close.pools["CNY"].overspent_total, ExactDecimal::ZERO);

        // Even if envelope 1 had archived_at = None or same archived_at = May 15, Reverse(id) keeps 30 on envelope 2!
        let mut same_date_envs = envelopes.clone();
        same_date_envs[0].archived_at = Some(d(2026, 5, 15));
        ledger
            .replace_budget_state(vec![], same_date_envs, allocations)
            .unwrap();
        let after_post_spend = evaluate_budgets(&ledger, d(2026, 5, 25)).unwrap();
        assert_eq!(after_post_spend.envelopes[0].available, ExactDecimal::ZERO);
        assert_eq!(after_post_spend.envelopes[1].available, ExactDecimal::ZERO);
        assert_eq!(
            after_post_spend.pools["CNY"].unbudgeted_outflow_total,
            dec("25")
        );
        assert_eq!(
            after_post_spend.pools["CNY"].unbudgeted_items[0].tx_ids,
            vec![eid(3)]
        );
    }

    #[test]
    fn cadence_bounds_9999_termination_and_persisted_year_validation() {
        // 1. Huge year count is safe (no panic, no overflow) in cadence helpers AND rejected by validation
        let huge_years = BudgetCadence::Years {
            count: 300_000,
            anchor: d(2026, 1, 1),
        };
        assert_eq!(
            periodic_index_and_bounds(&huge_years, d(2026, 5, 15)),
            Some((0, d(2026, 1, 1), d(9999, 12, 31)))
        );

        // 2. Monthly cadence at 9999-12-31 terminates immediately in < 5ms
        let monthly = BudgetCadence::Months {
            count: 1,
            anchor: d(2026, 1, 31),
        };
        let t0 = std::time::Instant::now();
        let bounds = periodic_index_and_bounds(&monthly, d(9999, 12, 31));
        assert!(t0.elapsed().as_millis() < 5);
        assert_eq!(bounds, Some((95_687, d(9999, 12, 31), d(9999, 12, 31))));

        // 3. Validation rejects out-of-range counts, year 10000 / year 0 dates, archived=false + archived_at, and project end < start
        let year_10000 = NaiveDate::from_ymd_opt(10_000, 1, 1).unwrap();
        let year_0 = NaiveDate::from_ymd_opt(0, 1, 1).unwrap();
        let base_accounts = vec![acc("Assets:Checking", AccountType::Assets, true)];

        let errs = Ledger::build(LedgerData {
            accounts: base_accounts,
            projects: vec![RawProject {
                name: "InvertedDates".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2026, 6, 1)),
                end_date: Some(d(2026, 5, 1)),
                description: None,
            }],
            budget_envelopes: vec![
                RawBudgetEnvelope {
                    id: eid(1),
                    name: "HugeYears".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec![],
                    match_all_outflows: false,
                    cadence: huge_years,
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: None,
                },
                RawBudgetEnvelope {
                    id: eid(2),
                    name: "UnarchivedWithTimestamp".into(),
                    project: None,
                    currency: "CNY".into(),
                    categories: vec![],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Total {
                        start: Some(year_0),
                        end: None,
                    },
                    target: ExactDecimal::ZERO,
                    rollover: true,
                    archived: false,
                    archived_at: Some(d(2026, 5, 1)),
                },
            ],
            budget_allocations: vec![RawBudgetAllocation {
                id: eid(10),
                date: year_10000,
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(eid(1)),
                amount: dec("10"),
                memo: None,
            }],
            ..Default::default()
        })
        .unwrap_err();

        assert!(errs
            .iter()
            .any(|e| e.code == DiagnosticCode::InvalidProjectDates));
        assert!(errs
            .iter()
            .any(|e| e.code == DiagnosticCode::InvalidBudgetAllocation));
        assert!(
            errs.iter()
                .filter(|e| e.code == DiagnosticCode::InvalidBudgetEnvelope)
                .count()
                >= 3
        );

        // 4. BudgetCadence deny_unknown_fields rejects misspelled keys
        let bad_cadence_json = r#"{"kind":"months","count":1,"anchor":"2026-01-01","extraField":true}"#;
        assert!(serde_json::from_str::<BudgetCadence>(bad_cadence_json).is_err());
    }

    #[test]
    fn total_cadence_start_end_bounds_and_exact_tx_ids_drilldown() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Checking", AccountType::Assets, true),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Expenses:Event:Venue", AccountType::Expenses, false),
                acc("Expenses:Dining:Snack", AccountType::Expenses, false),
                acc("Expenses:Misc", AccountType::Expenses, false),
            ],
            transactions: vec![
                std_tx(
                    1,
                    d(2025, 12, 1),
                    None,
                    vec![
                        post("Assets:Checking", "5000", "CNY"),
                        post("Equity:Opening", "-5000", "CNY"),
                    ],
                ),
                // Pre-window spend in Dec 2025 (100)
                std_tx(
                    2,
                    d(2025, 12, 20),
                    None,
                    vec![
                        post("Assets:Checking", "-100", "CNY"),
                        post("Expenses:Event:Venue", "100", "CNY"),
                    ],
                ),
                // In-window Jan 2026 spends across two disjoint roots on the same Total envelope (300 + 50)
                std_tx(
                    3,
                    d(2026, 1, 10),
                    None,
                    vec![
                        post("Assets:Checking", "-300", "CNY"),
                        post("Expenses:Event:Venue", "300", "CNY"),
                    ],
                ),
                std_tx(
                    4,
                    d(2026, 1, 20),
                    None,
                    vec![
                        post("Assets:Checking", "-50", "CNY"),
                        post("Expenses:Dining:Snack", "50", "CNY"),
                    ],
                ),
                // Post-window spend in Dec 2026 (400) -> MUST NOT appear in Jan Total scheduled_in_period or period_activity!
                std_tx(
                    5,
                    d(2026, 12, 15),
                    None,
                    vec![
                        post("Assets:Checking", "-400", "CNY"),
                        post("Expenses:Event:Venue", "400", "CNY"),
                    ],
                ),
                // Unbudgeted spend
                std_tx(
                    6,
                    d(2026, 1, 12),
                    None,
                    vec![
                        post("Assets:Checking", "-75", "CNY"),
                        post("Expenses:Misc", "75", "CNY"),
                    ],
                ),
            ],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(1),
                name: "Jan Gala".into(),
                project: None,
                currency: "CNY".into(),
                categories: vec![
                    "Expenses:Event:Venue".into(),
                    "Expenses:Dining:Snack".into(),
                ],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: Some(d(2026, 1, 1)),
                    end: Some(d(2026, 1, 31)),
                },
                target: dec("1000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![
                // Pre-window allocation (250 on 2025-12-10)
                RawBudgetAllocation {
                    id: eid(10),
                    date: d(2025, 12, 10),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("250"),
                    memo: None,
                },
                // In-window allocation (600 on 2026-01-05)
                RawBudgetAllocation {
                    id: eid(11),
                    date: d(2026, 1, 5),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("600"),
                    memo: None,
                },
                // Post-window allocation (150 on 2026-12-01)
                RawBudgetAllocation {
                    id: eid(12),
                    date: d(2026, 12, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(1)),
                    amount: dec("150"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();

        // A. Evaluated BEFORE start (2025-12-15): pre-alloc 250, pre-act 0 -> carryover 250, period 0/0,
        // scheduled_in_period includes ONLY Jan txs [300 + 50 = 350], NOT Dec 20 (pre-window) or Dec 2026 (post-window)!
        let before = evaluate_budgets(&ledger, d(2025, 12, 15)).unwrap();
        let env_before = &before.envelopes[0];
        assert_eq!(env_before.carryover_in, dec("250"));
        assert_eq!(env_before.period_assigned, ExactDecimal::ZERO);
        assert_eq!(env_before.period_activity, ExactDecimal::ZERO);
        assert!(env_before.period_activity_tx_ids.is_empty());
        assert_eq!(env_before.scheduled_in_period, dec("350"));
        assert_eq!(env_before.available, dec("250"));

        // B. Evaluated INSIDE [start, end] (2026-01-15):
        // carryover_in = 250 - 100 = 150; period_assigned = 600; period_activity = 300 (tx 3);
        // scheduled_in_period = 50 (tx 4 on Jan 20; Dec 2026 tx 5 is excluded!).
        let inside = evaluate_budgets(&ledger, d(2026, 1, 15)).unwrap();
        let env_inside = &inside.envelopes[0];
        assert_eq!(env_inside.carryover_in, dec("150"));
        assert_eq!(env_inside.period_assigned, dec("600"));
        assert_eq!(env_inside.period_activity, dec("300"));
        assert_eq!(env_inside.period_activity_tx_ids, vec![eid(3)]);
        assert_eq!(env_inside.scheduled_in_period, dec("50"));
        assert_eq!(env_inside.available, dec("450"));
        assert_eq!(inside.pools["CNY"].unbudgeted_items[0].tx_ids, vec![eid(6)]);

        // C. Evaluated AFTER end (2026-12-20):
        // period_assigned stays 600, period_activity stays 350 (txs 3, 4),
        // while cumulative_assigned = 1000, cumulative_activity = 850, available = 150 (preserving conservation!).
        let after = evaluate_budgets(&ledger, d(2026, 12, 20)).unwrap();
        let env_after = &after.envelopes[0];
        assert_eq!(env_after.period_assigned, dec("600"));
        assert_eq!(env_after.period_activity, dec("350"));
        assert_eq!(env_after.period_activity_tx_ids, vec![eid(3), eid(4)]);
        assert_eq!(env_after.cumulative_assigned, dec("1000"));
        assert_eq!(env_after.cumulative_activity, dec("850"));
        assert_eq!(env_after.available, dec("150"));
        assert_eq!(
            after.pools["CNY"].ready_to_assign,
            after.pools["CNY"]
                .cash_pool
                .checked_sub(env_after.available)
                .unwrap()
        );

        // D. RegisterFilter.tx_ids intersects strictly to the exact drill-down transactions
        let filter = crate::index::RegisterFilter {
            tx_ids: Some(env_after.period_activity_tx_ids.clone()),
            ..Default::default()
        };
        let matched_ids: Vec<EntityId> = ledger
            .query_transactions(&filter)
            .into_iter()
            .map(|idx| ledger.raw_transactions()[idx.as_usize()].id)
            .collect();
        assert_eq!(matched_ids, vec![eid(3), eid(4)]);
    }

    #[test]
    fn equity_adjustment_leg_does_not_hide_cash_funded_transfer_while_multi_account_opening_is_ignored() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank", AccountType::Assets, true),
                acc("Assets:Broker", AccountType::Assets, false),
                acc("Liabilities:Mortgage", AccountType::Liabilities, false),
                acc("Equity:Opening", AccountType::Equity, false),
                acc("Equity:Adjustment", AccountType::Equity, false),
            ],
            transactions: vec![
                // Multi-account opening balance (on-budget Bank + off-budget Broker & Mortgage vs Equity:Opening)
                RawTransaction {
                    id: eid(1),
                    date: d(2026, 1, 1),
                    kind: TransactionKind::Standard,
                    status: TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "Opening balances".into(),
                    postings: vec![
                        post("Assets:Bank", "50000", "CNY"),
                        post("Assets:Broker", "200000", "CNY"),
                        post("Liabilities:Mortgage", "-100000", "CNY"),
                        post("Equity:Opening", "-150000", "CNY"),
                    ],
                },
                // Cash-funded transfer to Broker with a small Equity:Adjustment rounding leg (+1)
                RawTransaction {
                    id: eid(2),
                    date: d(2026, 1, 10),
                    kind: TransactionKind::Standard,
                    status: TransactionStatus::Cleared,
                    seq: None,
                    project: None,
                    tags: vec![],
                    memo: "Transfer to broker with rounding".into(),
                    postings: vec![
                        post("Assets:Bank", "-100", "CNY"),
                        post("Assets:Broker", "99", "CNY"),
                        post("Equity:Adjustment", "1", "CNY"),
                    ],
                },
            ],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(10),
                name: "Broker".into(),
                project: None,
                currency: "CNY".into(),
                categories: vec!["Assets:Broker".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: dec("500"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![RawBudgetAllocation {
                id: eid(20),
                date: d(2026, 1, 2),
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(eid(10)),
                amount: dec("200"),
                memo: None,
            }],
            ..Default::default()
        };

        let ledger = Ledger::build(data).unwrap();
        let snap = evaluate_budgets(&ledger, d(2026, 1, 15)).unwrap();
        let broker_env = &snap.envelopes[0];
        // Opening balance (200000) is ignored; cash-funded transfer (+99) IS counted with tx id 2!
        assert_eq!(broker_env.period_activity, dec("99"));
        assert_eq!(broker_env.period_activity_tx_ids, vec![eid(2)]);
        assert_eq!(broker_env.available, dec("101"));
        assert_eq!(snap.pools["CNY"].cash_pool, dec("49900"));
        assert_eq!(snap.pools["CNY"].unbudgeted_outflow_total, ExactDecimal::ZERO);
    }

    #[test]
    fn total_cadence_effective_bounds_validated_on_envelope_and_project_mutations() {
        let base_proj = RawProject {
            name: "Renovation".into(),
            status: ProjectStatus::Active,
            start_date: Some(d(2026, 4, 1)),
            end_date: Some(d(2026, 6, 30)),
            description: None,
        };

        // (a) Creating a Total envelope starting July 1 with blank end on a project ending June 30 -> rejected!
        let bad_env_data = LedgerData {
            accounts: vec![acc("Assets:Bank", AccountType::Assets, true)],
            projects: vec![base_proj.clone()],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(1),
                name: "Late Contractor".into(),
                project: Some("Renovation".into()),
                currency: "CNY".into(),
                categories: vec![],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: Some(d(2026, 7, 1)),
                    end: None,
                },
                target: dec("5000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            ..Default::default()
        };
        let err_diags = Ledger::build(bad_env_data).expect_err("effective start > end must fail");
        assert!(err_diags.iter().any(|diag| {
            diag.code == DiagnosticCode::InvalidBudgetEnvelope
                && diag.message.contains("2026-07-01")
                && diag.message.contains("2026-06-30")
        }));

        // Symmetric case: blank start + explicit end March 31 on project starting April 1 -> rejected!
        let bad_early_end_data = LedgerData {
            accounts: vec![acc("Assets:Bank", AccountType::Assets, true)],
            projects: vec![base_proj],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(2),
                name: "Early Deposit".into(),
                project: Some("Renovation".into()),
                currency: "CNY".into(),
                categories: vec![],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: Some(d(2026, 3, 31)),
                },
                target: dec("1000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            ..Default::default()
        };
        let err_early = Ledger::build(bad_early_end_data).expect_err("inherited start > end");
        assert!(err_early[0].message.contains("2026-04-01"));
        assert!(err_early[0].message.contains("2026-03-31"));

        // (b) Valid inherited bounds succeed; shortening project's end_date past envelope start -> rejected!
        let valid_data = LedgerData {
            accounts: vec![acc("Assets:Bank", AccountType::Assets, true)],
            projects: vec![RawProject {
                name: "Renovation".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2026, 4, 1)),
                end_date: Some(d(2026, 9, 30)),
                description: None,
            }],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(10),
                name: "Phase 2".into(),
                project: Some("Renovation".into()),
                currency: "CNY".into(),
                categories: vec![],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: Some(d(2026, 7, 1)),
                    end: None,
                },
                target: dec("8000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            ..Default::default()
        };
        let mut ledger = Ledger::build(valid_data).expect("valid inherited bounds");
        let snap = evaluate_budgets(&ledger, d(2026, 7, 15)).unwrap();
        assert_eq!(snap.envelopes[0].period_start, Some(d(2026, 7, 1)));
        assert_eq!(snap.envelopes[0].period_end, Some(d(2026, 9, 30)));

        let proj_err = ledger
            .upsert_project(RawProject {
                name: "Renovation".into(),
                status: ProjectStatus::Active,
                start_date: Some(d(2026, 4, 1)),
                end_date: Some(d(2026, 6, 30)),
                description: None,
            })
            .expect_err("shortening project end_date to June 30 must be rejected");
        assert_eq!(proj_err.code, DiagnosticCode::InvalidBudgetEnvelope);
        assert!(proj_err.message.contains("2026-07-01"));
        assert!(proj_err.message.contains("2026-06-30"));
        assert_eq!(ledger.projects()[0].end_date, Some(d(2026, 9, 30)));

        let close_err = evaluate_project_close_sweep_snapshot(
            &ledger,
            "Renovation",
            d(2026, 6, 30),
            Some(d(2026, 6, 30)),
        )
        .expect_err("closing project with end_date before envelope start must fail");
        assert!(close_err.contains("2026-07-01"));
        assert!(close_err.contains("2026-06-30"));
    }

    #[test]
    fn targeted_mutation_helpers_allocation_id_index_and_linear_project_rollup() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank", AccountType::Assets, true),
                acc("Expenses:Travel", AccountType::Expenses, false),
            ],
            projects: vec![
                RawProject {
                    name: "Zeta".into(),
                    status: ProjectStatus::Active,
                    start_date: None,
                    end_date: None,
                    description: None,
                },
                RawProject {
                    name: "Alpha".into(),
                    status: ProjectStatus::Active,
                    start_date: None,
                    end_date: None,
                    description: None,
                },
            ],
            transactions: vec![std_tx(
                1,
                d(2026, 5, 5),
                Some("Alpha"),
                vec![
                    post("Assets:Bank", "-40", "EUR"),
                    post("Expenses:Travel", "40", "EUR"),
                ],
            )],
            budget_project_caps: vec![RawProjectBudgetCap {
                project: "Alpha".into(),
                currency: "USD".into(),
                target: dec("500"),
            }],
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(50),
                name: "Alpha CNY".into(),
                project: Some("Alpha".into()),
                currency: "CNY".into(),
                categories: vec!["Expenses:Travel".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: dec("1000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![RawBudgetAllocation {
                id: eid(500),
                date: d(2026, 5, 1),
                currency: "CNY".into(),
                from_envelope: None,
                to_envelope: Some(eid(50)),
                amount: dec("300"),
                memo: None,
            }],
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();
        assert!(ledger.contains_budget_envelope_id(eid(50)));
        assert!(!ledger.contains_budget_envelope_id(eid(25)));
        assert!(ledger.contains_budget_allocation_id(eid(500)));
        assert!(!ledger.contains_budget_allocation_id(eid(501)));

        // Insert envelope with smaller ID 25 -> maintains sorted order for binary_search_by_key
        ledger.apply_budget_envelope_unchecked(
            Some(RawBudgetEnvelope {
                id: eid(25),
                name: "ZetaArchived".into(),
                project: Some("Zeta".into()),
                currency: "AUD".into(),
                categories: vec![],
                match_all_outflows: false,
                cadence: BudgetCadence::Total {
                    start: None,
                    end: None,
                },
                target: dec("999"),
                rollover: true,
                archived: true,
                archived_at: Some(d(2026, 5, 2)),
            }),
            None,
        );
        assert!(ledger.contains_budget_envelope_id(eid(25)));
        assert!(ledger.contains_budget_envelope_id(eid(50)));
        assert_eq!(
            ledger
                .budget_envelopes()
                .iter()
                .map(|e| e.id)
                .collect::<Vec<_>>(),
            vec![eid(25), eid(50)]
        );

        // Delta allocation updates maintain HashSet + (date, id) sort order
        ledger.apply_budget_allocations_delta_unchecked(
            &[eid(500)],
            vec![
                RawBudgetAllocation {
                    id: eid(502),
                    date: d(2026, 5, 3),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(50)),
                    amount: dec("400"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(501),
                    date: d(2026, 5, 1),
                    currency: "CNY".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(50)),
                    amount: dec("250"),
                    memo: None,
                },
            ],
        );
        assert!(!ledger.contains_budget_allocation_id(eid(500)));
        assert!(ledger.contains_budget_allocation_id(eid(501)));
        assert!(ledger.contains_budget_allocation_id(eid(502)));
        assert_eq!(
            ledger
                .budget_allocations()
                .iter()
                .map(|a| a.id)
                .collect::<Vec<_>>(),
            vec![eid(501), eid(502)]
        );

        // Verify linear O(C + E + U + P) project rollup ordering and totals
        let snap = evaluate_budgets(&ledger, d(2026, 5, 10)).unwrap();
        assert_eq!(
            snap.projects.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            vec!["Alpha", "Zeta"]
        );
        let alpha = &snap.projects[0];
        assert_eq!(
            alpha
                .currencies
                .iter()
                .map(|c| c.currency.as_str())
                .collect::<Vec<_>>(),
            vec!["CNY", "EUR", "USD"]
        );
        assert_eq!(alpha.currencies[0].envelopes_target_total, dec("1000"));
        assert_eq!(alpha.currencies[0].assigned_total, dec("650"));
        assert_eq!(alpha.currencies[1].unbudgeted_outflow_total, dec("40"));
        assert_eq!(alpha.currencies[2].cap_target, Some(dec("500")));
        // Archived envelope excluded from envelopes_target_total on Zeta
        assert_eq!(snap.projects[1].currencies[0].envelopes_target_total, ExactDecimal::ZERO);
    }

    #[test]
    fn budget_start_date_settles_prior_history_into_starting_cash_pool() {
        // Multi-year ledger with 89,665.43 AUD total historical inflows, 72,467.00 AUD historical
        // outflows (including Food and Rent), leaving 17,198.43 AUD on-budget cash on 2026-12-11.
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank:AUD", AccountType::Assets, true),
                acc("Income:Salary", AccountType::Income, false),
                acc("Expenses:Food", AccountType::Expenses, false),
                acc("Expenses:Rent", AccountType::Expenses, false),
            ],
            transactions: vec![
                std_tx(
                    1,
                    d(2024, 6, 15),
                    None,
                    vec![
                        post("Assets:Bank:AUD", "89665.43", "AUD"),
                        post("Income:Salary", "-89665.43", "AUD"),
                    ],
                ),
                std_tx(
                    2,
                    d(2025, 3, 10),
                    None,
                    vec![
                        post("Expenses:Food", "32467", "AUD"),
                        post("Assets:Bank:AUD", "-32467", "AUD"),
                    ],
                ),
                std_tx(
                    3,
                    d(2026, 12, 5),
                    None,
                    vec![
                        post("Expenses:Rent", "40000", "AUD"),
                        post("Assets:Bank:AUD", "-40000", "AUD"),
                    ],
                ),
            ],
            budget_start_date: Some(d(2026, 12, 11)),
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();
        assert_eq!(ledger.budget_start_date(), Some(d(2026, 12, 11)));
        assert_eq!(ledger.to_raw_data().budget_start_date, Some(d(2026, 12, 11)));

        // Initial onboarding on 2026-12-11: zero historical unbudgeted outflows, full cash in RTA.
        let snap0 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_eq!(snap0.budget_start_date, Some(d(2026, 12, 11)));
        let pool0 = &snap0.pools["AUD"];
        assert_eq!(pool0.cash_pool, dec("17198.43"));
        assert_eq!(pool0.ready_to_assign, dec("17198.43"));
        assert_eq!(pool0.safe_to_assign, dec("17198.43"));
        assert_eq!(pool0.unbudgeted_outflow_total, ExactDecimal::ZERO);
        assert!(pool0.unbudgeted_items.is_empty());

        // Create Expenses:Food envelope funded with 1,000 AUD on 2026-12-11 -> available = 1,000
        // (not negative from historical 32,467 AUD food spend!).
        ledger
            .replace_budget_state(
                vec![],
                vec![RawBudgetEnvelope {
                    id: eid(10),
                    name: "Food".into(),
                    project: None,
                    currency: "AUD".into(),
                    categories: vec!["Expenses:Food".into()],
                    match_all_outflows: false,
                    cadence: BudgetCadence::Months {
                        count: 1,
                        anchor: d(2026, 1, 1),
                    },
                    target: dec("1000"),
                    rollover: true,
                    archived: false,
                    archived_at: None,
                }],
                vec![RawBudgetAllocation {
                    id: eid(100),
                    date: d(2026, 12, 11),
                    currency: "AUD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(10)),
                    amount: dec("1000"),
                    memo: None,
                }],
            )
            .unwrap();

        let snap1 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_eq!(snap1.envelopes[0].available, dec("1000"));
        assert_eq!(snap1.pools["AUD"].ready_to_assign, dec("16198.43"));
        assert_eq!(snap1.pools["AUD"].safe_to_assign, dec("16198.43"));
        assert_eq!(snap1.pools["AUD"].unbudgeted_outflow_total, ExactDecimal::ZERO);

        // Record a new 50 AUD food expense on 2026-12-11 -> available drops to 950, RTA stays 16,198.43.
        let mut raw_with_new_tx = ledger.to_raw_data();
        raw_with_new_tx.transactions.push(std_tx(
            4,
            d(2026, 12, 11),
            None,
            vec![
                post("Expenses:Food", "50", "AUD"),
                post("Assets:Bank:AUD", "-50", "AUD"),
            ],
        ));
        let ledger = Ledger::build(raw_with_new_tx).unwrap();
        let snap2 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_eq!(snap2.envelopes[0].available, dec("950"));
        assert_eq!(snap2.envelopes[0].period_activity, dec("50"));
        assert_eq!(snap2.pools["AUD"].cash_pool, dec("17148.43"));
        assert_eq!(snap2.pools["AUD"].ready_to_assign, dec("16198.43"));
        assert_eq!(snap2.pools["AUD"].safe_to_assign, dec("16198.43"));
        assert_eq!(snap2.pools["AUD"].unbudgeted_outflow_total, ExactDecimal::ZERO);
    }

    #[test]
    fn budget_start_date_moves_forward_backward_and_clears_preserving_conservation() {
        let data = LedgerData {
            accounts: vec![
                acc("Assets:Bank:AUD", AccountType::Assets, true),
                acc("Income:Salary", AccountType::Income, false),
                acc("Expenses:Food", AccountType::Expenses, false),
                acc("Expenses:Rent", AccountType::Expenses, false),
            ],
            transactions: vec![
                std_tx(
                    1,
                    d(2025, 1, 1),
                    None,
                    vec![
                        post("Assets:Bank:AUD", "10000", "AUD"),
                        post("Income:Salary", "-10000", "AUD"),
                    ],
                ),
                std_tx(
                    2,
                    d(2025, 6, 1),
                    None,
                    vec![
                        post("Expenses:Food", "2000", "AUD"),
                        post("Assets:Bank:AUD", "-2000", "AUD"),
                    ],
                ),
                std_tx(
                    3,
                    d(2026, 12, 5),
                    None,
                    vec![
                        post("Expenses:Food", "300", "AUD"),
                        post("Assets:Bank:AUD", "-300", "AUD"),
                    ],
                ),
                std_tx(
                    4,
                    d(2026, 12, 6),
                    None,
                    vec![
                        post("Expenses:Rent", "700", "AUD"),
                        post("Assets:Bank:AUD", "-700", "AUD"),
                    ],
                ),
                std_tx(
                    5,
                    d(2026, 12, 15),
                    None,
                    vec![
                        post("Expenses:Food", "120", "AUD"),
                        post("Assets:Bank:AUD", "-120", "AUD"),
                    ],
                ),
            ],
            budget_start_date: Some(d(2026, 12, 11)),
            budget_envelopes: vec![RawBudgetEnvelope {
                id: eid(10),
                name: "Food".into(),
                project: None,
                currency: "AUD".into(),
                categories: vec!["Expenses:Food".into()],
                match_all_outflows: false,
                cadence: BudgetCadence::Months {
                    count: 1,
                    anchor: d(2026, 1, 1),
                },
                target: dec("1000"),
                rollover: true,
                archived: false,
                archived_at: None,
            }],
            budget_allocations: vec![
                // Allocation on 2026-12-03 (earlier than initial budget_start_date = 2026-12-11):
                // must NOT cause any validation error!
                RawBudgetAllocation {
                    id: eid(100),
                    date: d(2026, 12, 3),
                    currency: "AUD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(10)),
                    amount: dec("500"),
                    memo: None,
                },
                RawBudgetAllocation {
                    id: eid(101),
                    date: d(2026, 12, 11),
                    currency: "AUD".into(),
                    from_envelope: None,
                    to_envelope: Some(eid(10)),
                    amount: dec("600"),
                    memo: None,
                },
            ],
            ..Default::default()
        };

        let mut ledger = Ledger::build(data).unwrap();

        let assert_conservation = |snap: &BudgetSnapshot| {
            let pool = &snap.pools["AUD"];
            let sum_avail: ExactDecimal = snap
                .envelopes
                .iter()
                .fold(ExactDecimal::ZERO, |acc, e| acc.checked_add(e.available).unwrap());
            assert_eq!(
                pool.ready_to_assign,
                pool.cash_pool.checked_sub(sum_avail).unwrap()
            );
            assert_eq!(
                pool.safe_to_assign,
                pool.ready_to_assign.checked_sub(pool.overspent_total).unwrap()
            );
        };

        // 1. With start_date = 2026-12-11, evaluating at 2026-12-11 ignores Dec 3 alloc & Dec 5/6 txs,
        //    while including Dec 15 scheduled tx in scheduled_in_period.
        let s_dec11 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_conservation(&s_dec11);
        assert_eq!(s_dec11.pools["AUD"].cash_pool, dec("7000"));
        assert_eq!(s_dec11.envelopes[0].period_assigned, dec("600"));
        assert_eq!(s_dec11.envelopes[0].period_activity, ExactDecimal::ZERO);
        assert_eq!(s_dec11.envelopes[0].scheduled_in_period, dec("120"));
        assert_eq!(s_dec11.envelopes[0].available, dec("600"));
        assert_eq!(s_dec11.pools["AUD"].unbudgeted_outflow_total, ExactDecimal::ZERO);

        // Evaluating at as_of < budget_start_date (2026-12-08 < 2026-12-11):
        // cash_pool reflects 2026-12-08 balance (7,000), envelopes available = 0, RTA == cash_pool,
        // and scheduled_in_period does not count Dec 15? Wait: Dec 15 >= 2026-12-11 is still in Dec period,
        // while Dec 5/6 (< 2026-12-11) are excluded!
        let s_before = evaluate_budgets(&ledger, d(2026, 12, 8)).unwrap();
        assert_conservation(&s_before);
        assert_eq!(s_before.pools["AUD"].cash_pool, dec("7000"));
        assert_eq!(s_before.envelopes[0].available, ExactDecimal::ZERO);
        assert!(s_before.pools["AUD"].unbudgeted_items.is_empty());
        assert_eq!(s_before.pools["AUD"].ready_to_assign, dec("7000"));

        // 2. Move budget_start_date earlier to 2026-12-01 -> brings Dec 3 alloc, Dec 5 food, Dec 6 rent into budget!
        ledger.set_budget_start_date_unchecked(Some(d(2026, 12, 1)));
        let s_dec01 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_conservation(&s_dec01);
        assert_eq!(s_dec01.envelopes[0].period_assigned, dec("1100"));
        assert_eq!(s_dec01.envelopes[0].period_activity, dec("300"));
        assert_eq!(s_dec01.envelopes[0].available, dec("800"));
        assert_eq!(s_dec01.pools["AUD"].unbudgeted_outflow_total, dec("700"));
        assert_eq!(s_dec01.pools["AUD"].ready_to_assign, dec("6200"));

        // 3. Move budget_start_date later to 2026-12-20 -> excludes Dec 3 & Dec 11 allocs and Dec 5, 6, 15 txs cleanly!
        ledger.set_budget_start_date_unchecked(Some(d(2026, 12, 20)));
        assert!(ledger
            .validate_budget_state(
                ledger.budget_project_caps(),
                ledger.budget_envelopes(),
                ledger.budget_allocations()
            )
            .is_ok());
        let s_dec20 = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_conservation(&s_dec20);
        assert_eq!(s_dec20.envelopes[0].available, ExactDecimal::ZERO);
        assert_eq!(s_dec20.envelopes[0].scheduled_in_period, ExactDecimal::ZERO);
        assert_eq!(s_dec20.pools["AUD"].unbudgeted_outflow_total, ExactDecimal::ZERO);
        assert_eq!(s_dec20.pools["AUD"].ready_to_assign, dec("7000"));

        // 4. Clear budget_start_date to None -> evaluates full history (including 2025-06-01 2,000 AUD food spend).
        ledger.set_budget_start_date_unchecked(None);
        let s_all = evaluate_budgets(&ledger, d(2026, 12, 11)).unwrap();
        assert_conservation(&s_all);
        assert_eq!(s_all.budget_start_date, None);
        assert_eq!(s_all.envelopes[0].carryover_in, dec("-2000"));
        assert_eq!(s_all.envelopes[0].period_assigned, dec("1100"));
        assert_eq!(s_all.envelopes[0].period_activity, dec("300"));
        assert_eq!(s_all.envelopes[0].available, dec("-1200"));
        assert_eq!(s_all.pools["AUD"].overspent_total, dec("1200"));
        assert_eq!(s_all.pools["AUD"].ready_to_assign, dec("8200"));
        assert_eq!(s_all.pools["AUD"].safe_to_assign, dec("7000"));
        assert_eq!(s_all.pools["AUD"].unbudgeted_outflow_total, dec("700"));

        // 5. Out-of-range persisted year on budget_start_date is rejected by Ledger::build.
        let mut bad_raw = ledger.to_raw_data();
        bad_raw.budget_start_date = NaiveDate::from_ymd_opt(0, 1, 1);
        let errs = Ledger::build(bad_raw).unwrap_err();
        assert!(errs
            .iter()
            .any(|e| e.code == DiagnosticCode::InvalidBudgetEnvelope));
    }
}
