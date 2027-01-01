use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as FmtWrite;
use std::fs;
use std::io;
use std::path::Path;

use chrono::NaiveDate;
use ledger_core::budget::{
    is_valid_persisted_date, AutoAllocateRule, BudgetCadence, RawBudgetAllocation,
    RawBudgetEnvelope, RawProjectBudgetCap, MAX_CADENCE_DAYS, MAX_CADENCE_MONTHS,
    MAX_CADENCE_WEEKS, MAX_CADENCE_YEARS,
};
use ledger_core::decimal::{ExactDecimal, PostingAmount};
use ledger_core::id::{EntityId, MAX_SAFE_JS_INT};
use ledger_core::model::{
    is_valid_currency_code, AccountType, ProjectStatus, RawAccount, RawBalanceAssertion, RawFxRate,
    RawPosting, RawProject, RawTagMeta, RawTransaction, TransactionKind, TransactionStatus,
    MAX_POSTINGS_PER_TX,
};
use rayon::prelude::*;
use toml::Value;

use crate::atomic::sha256_bytes;
use crate::conflict::resolve_contained_path;
use crate::error::{WorkspaceError, WorkspaceResult};
use crate::schema::{
    budget_allocations_rel_path_for_date, journal_rel_path_for_date,
    parse_canonical_budget_allocations_year, parse_canonical_journal_month,
    parse_canonical_prices_year, prices_rel_path_for_date, AccountsFile, BudgetAllocationsFile,
    BudgetEnvelopesFile, JournalFile, LedgerData, PricesFile, ProjectsFile, RawWorkspaceData,
    TagsFile, WorkspaceConfig, CURRENT_SCHEMA_VERSION,
};

pub(crate) mod cache;
mod journal;

pub const WORKSPACE_TOML: &str = "workspace.toml";
pub const ACCOUNTS_TOML: &str = "accounts.toml";
pub const PROJECTS_TOML: &str = "metadata/projects.toml";
pub const TAGS_TOML: &str = "metadata/tags.toml";
pub const BUDGET_ENVELOPES_TOML: &str = "budgets/envelopes.toml";

/// Validate an exact decimal string (`^-?\d+(\.\d{1,18})?$`) without any floating point parsing.
pub fn validate_exact_decimal_str(s: &str, file: &str, field: &str) -> WorkspaceResult<()> {
    if s.is_empty() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} must not be empty"),
        });
    }
    let body = s.strip_prefix('-').unwrap_or(s);
    if body.is_empty() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{s}` is not a valid exact decimal"),
        });
    }
    let mut parts = body.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_part = parts.next();
    if parts.next().is_some() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{s}` has multiple decimal points"),
        });
    }
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{s}` has invalid integer digits"),
        });
    }
    if let Some(frac) = frac_part {
        if frac.is_empty() || frac.len() > 18 || !frac.bytes().all(|b| b.is_ascii_digit()) {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "{field} `{s}` fractional part must have 1..=18 ASCII digits"
                ),
            });
        }
    }
    ExactDecimal::parse(s).map_err(|e| WorkspaceError::SchemaValidation {
        file: file.to_string(),
        message: format!("{field} `{s}` rejected by ExactDecimal: {e}"),
    })?;
    Ok(())
}

/// Validate a posting amount string (single exact decimal or `+`/`-` expression of exact decimals,
/// e.g. `"-120.50"`, `"22.3 + 22.4"`, `"100 - 12.50"`) without any floating-point parsing.
/// Rejects leading `+` and leading/trailing whitespace in TOML files.
pub fn validate_posting_amount_str(
    s: &str,
    file: &str,
    field: &str,
) -> WorkspaceResult<PostingAmount> {
    if s.is_empty() || s.trim() != s {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{s}` must be non-empty without leading/trailing whitespace"),
        });
    }
    if s.starts_with('+') {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{s}` must not start with leading '+'"),
        });
    }
    PostingAmount::parse(s).map_err(|e| WorkspaceError::SchemaValidation {
        file: file.to_string(),
        message: format!("{field} `{s}` rejected by PostingAmount: {e}"),
    })
}

/// Validate a tag name consistently across codec parse and public mutation APIs.
/// Rejects empty, whitespace-only, or leading/trailing-whitespace tag names.
pub fn validate_tag_name(tag: &str, file: &str, field: &str) -> WorkspaceResult<()> {
    if tag.trim().is_empty() || tag.trim() != tag {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "{field} `{tag}` must be non-empty without leading/trailing whitespace"
            ),
        });
    }
    Ok(())
}

/// Validate a posting causal link identifier (`rf-*`, `inst-*`, etc.).
pub fn validate_link_name(link: &str, file: &str, field: &str) -> WorkspaceResult<()> {
    if link.is_empty()
        || link.trim() != link
        || link.starts_with('^')
        || link.chars().any(char::is_whitespace)
    {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "{field} `{link}` must be non-empty without whitespace or leading '^'"
            ),
        });
    }
    Ok(())
}

fn validate_currency_for_codec(code: &str, file: &str, field: &str) -> WorkspaceResult<()> {
    if !is_valid_currency_code(code) {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "{field} `{code}` must contain only uppercase ASCII letters [A-Z] (1..=24 chars)"
            ),
        });
    }
    Ok(())
}

fn validate_entity_id(id: EntityId, file: &str, kind: &str) -> WorkspaceResult<()> {
    let raw = id.raw();
    if raw == 0 || raw > MAX_SAFE_JS_INT {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "{kind} id `{raw}` must be in 1..={MAX_SAFE_JS_INT} (JS safe integer <= 2^53 - 1)"
            ),
        });
    }
    Ok(())
}

/// Validate a `RawTransaction` against all canonical codec rules BEFORE committing to disk.
pub fn validate_tx_record_for_codec(tx: &RawTransaction, file: &str) -> WorkspaceResult<()> {
    validate_entity_id(tx.id, file, "tx")?;
    if tx.postings.len() > MAX_POSTINGS_PER_TX {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "tx[{}].postings exceeds maximum of {MAX_POSTINGS_PER_TX} postings (got {})",
                tx.id,
                tx.postings.len()
            ),
        });
    }
    for tag in &tx.tags {
        validate_tag_name(tag, file, &format!("tx[{}].tags", tx.id))?;
    }
    for (i, p) in tx.postings.iter().enumerate() {
        if p.account.trim().is_empty() {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!("tx[{}].postings[{i}].account must not be empty", tx.id),
            });
        }
        validate_currency_for_codec(
            &p.currency,
            file,
            &format!("tx[{}].postings[{i}].currency", tx.id),
        )?;
        for tag in &p.tags {
            validate_tag_name(tag, file, &format!("tx[{}].postings[{i}].tags", tx.id))?;
        }
        for link in &p.links {
            validate_link_name(link, file, &format!("tx[{}].postings[{i}].links", tx.id))?;
        }
    }
    Ok(())
}

/// Validate a `RawBalanceAssertion` against all canonical codec rules BEFORE committing to disk.
pub fn validate_balance_record_for_codec(
    bal: &RawBalanceAssertion,
    file: &str,
) -> WorkspaceResult<()> {
    validate_entity_id(bal.id, file, "balance")?;
    if bal.account.trim().is_empty() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("balance[{}].account must not be empty", bal.id),
        });
    }
    validate_currency_for_codec(
        &bal.currency,
        file,
        &format!("balance[{}].currency", bal.id),
    )?;
    Ok(())
}

/// Validate a `RawFxRate` against all canonical codec rules BEFORE committing to disk.
pub fn validate_price_record_for_codec(pr: &RawFxRate, file: &str) -> WorkspaceResult<()> {
    validate_currency_for_codec(&pr.base, file, "price.base")?;
    validate_currency_for_codec(&pr.quote, file, "price.quote")?;
    Ok(())
}

fn validate_persisted_date_for_codec(
    d: NaiveDate,
    file: &str,
    field: &str,
) -> WorkspaceResult<()> {
    if !is_valid_persisted_date(d) {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{field} `{d}` must have year in 0001..=9999"),
        });
    }
    Ok(())
}

/// Validate a `RawProject` against canonical codec rules BEFORE committing to disk.
pub fn validate_project_record_for_codec(proj: &RawProject, file: &str) -> WorkspaceResult<()> {
    if proj.name.is_empty() || proj.name.trim() != proj.name {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("invalid project name `{}`", proj.name),
        });
    }
    if let Some(sd) = proj.start_date {
        validate_persisted_date_for_codec(sd, file, &format!("project[{}].start_date", proj.name))?;
    }
    if let Some(ed) = proj.end_date {
        validate_persisted_date_for_codec(ed, file, &format!("project[{}].end_date", proj.name))?;
    }
    if let (Some(sd), Some(ed)) = (proj.start_date, proj.end_date) {
        if ed < sd {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "project `{}` end_date ({ed}) must not be before start_date ({sd})",
                    proj.name
                ),
            });
        }
    }
    Ok(())
}

/// Validate a `RawProjectBudgetCap` against all canonical codec rules BEFORE committing to disk.
pub fn validate_project_budget_cap_for_codec(
    cap: &RawProjectBudgetCap,
    file: &str,
) -> WorkspaceResult<()> {
    if cap.project.is_empty() || cap.project.trim() != cap.project {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "project_cap.project `{}` must be non-empty without surrounding whitespace",
                cap.project
            ),
        });
    }
    validate_currency_for_codec(&cap.currency, file, "project_cap.currency")?;
    if cap.target.is_negative() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "project_cap[{} / {}].target `{}` must be >= 0",
                cap.project, cap.currency, cap.target
            ),
        });
    }
    Ok(())
}

/// Validate a `RawBudgetEnvelope` against all canonical codec rules BEFORE committing to disk.
pub fn validate_budget_envelope_for_codec(
    env: &RawBudgetEnvelope,
    file: &str,
) -> WorkspaceResult<()> {
    validate_entity_id(env.id, file, "envelope")?;
    if env.name.is_empty() || env.name.trim() != env.name {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "envelope[{}].name `{}` must be non-empty without surrounding whitespace",
                env.id, env.name
            ),
        });
    }
    if let Some(ref proj) = env.project {
        if proj.is_empty() || proj.trim() != proj {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "envelope[{}].project `{proj}` must be non-empty without surrounding whitespace",
                    env.id
                ),
            });
        }
    }
    validate_currency_for_codec(
        &env.currency,
        file,
        &format!("envelope[{}].currency", env.id),
    )?;
    env.validate_auto_allocate_rules()
        .map_err(|message| WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("envelope[{}]: {message}", env.id),
        })?;
    if env.target.is_negative() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "envelope[{}].target `{}` must be >= 0",
                env.id, env.target
            ),
        });
    }
    if env.match_all_outflows && !env.categories.is_empty() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "envelope[{}] with match_all_outflows = true must have empty categories",
                env.id
            ),
        });
    }
    for (i, cat) in env.categories.iter().enumerate() {
        if cat.is_empty() || cat.trim() != cat || cat.split(':').any(|s| s.trim().is_empty()) {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "envelope[{}].categories[{i}] `{cat}` is not a valid account prefix",
                    env.id
                ),
            });
        }
    }
    if !env.archived && env.archived_at.is_some() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "envelope[{}].archived_at cannot be set when archived = false",
                env.id
            ),
        });
    }
    if let Some(ad) = env.archived_at {
        validate_persisted_date_for_codec(ad, file, &format!("envelope[{}].archived_at", env.id))?;
    }
    match env.cadence {
        BudgetCadence::Total { start, end } => {
            if let Some(s) = start {
                validate_persisted_date_for_codec(
                    s,
                    file,
                    &format!("envelope[{}].cadence.start", env.id),
                )?;
            }
            if let Some(e) = end {
                validate_persisted_date_for_codec(
                    e,
                    file,
                    &format!("envelope[{}].cadence.end", env.id),
                )?;
            }
            if let (Some(s), Some(e)) = (start, end) {
                if s > e {
                    return Err(WorkspaceError::SchemaValidation {
                        file: file.to_string(),
                        message: format!(
                            "envelope[{}].cadence start ({s}) must not be after end ({e})",
                            env.id
                        ),
                    });
                }
            }
        }
        BudgetCadence::Days { count, anchor } => {
            if !(1..=MAX_CADENCE_DAYS).contains(&count) {
                return Err(WorkspaceError::SchemaValidation {
                    file: file.to_string(),
                    message: format!(
                        "envelope[{}].cadence Days count must be in 1..={MAX_CADENCE_DAYS} (got {count})",
                        env.id
                    ),
                });
            }
            validate_persisted_date_for_codec(
                anchor,
                file,
                &format!("envelope[{}].cadence.anchor", env.id),
            )?;
        }
        BudgetCadence::Weeks { count, anchor } => {
            if !(1..=MAX_CADENCE_WEEKS).contains(&count) {
                return Err(WorkspaceError::SchemaValidation {
                    file: file.to_string(),
                    message: format!(
                        "envelope[{}].cadence Weeks count must be in 1..={MAX_CADENCE_WEEKS} (got {count})",
                        env.id
                    ),
                });
            }
            validate_persisted_date_for_codec(
                anchor,
                file,
                &format!("envelope[{}].cadence.anchor", env.id),
            )?;
        }
        BudgetCadence::Months { count, anchor } => {
            if !(1..=MAX_CADENCE_MONTHS).contains(&count) {
                return Err(WorkspaceError::SchemaValidation {
                    file: file.to_string(),
                    message: format!(
                        "envelope[{}].cadence Months count must be in 1..={MAX_CADENCE_MONTHS} (got {count})",
                        env.id
                    ),
                });
            }
            validate_persisted_date_for_codec(
                anchor,
                file,
                &format!("envelope[{}].cadence.anchor", env.id),
            )?;
        }
        BudgetCadence::Years { count, anchor } => {
            if !(1..=MAX_CADENCE_YEARS).contains(&count) {
                return Err(WorkspaceError::SchemaValidation {
                    file: file.to_string(),
                    message: format!(
                        "envelope[{}].cadence Years count must be in 1..={MAX_CADENCE_YEARS} (got {count})",
                        env.id
                    ),
                });
            }
            validate_persisted_date_for_codec(
                anchor,
                file,
                &format!("envelope[{}].cadence.anchor", env.id),
            )?;
        }
    }
    Ok(())
}

/// Validate a `RawBudgetAllocation` against all canonical codec rules BEFORE committing to disk.
pub fn validate_budget_allocation_for_codec(
    alloc: &RawBudgetAllocation,
    file: &str,
) -> WorkspaceResult<()> {
    validate_entity_id(alloc.id, file, "allocation")?;
    validate_persisted_date_for_codec(alloc.date, file, &format!("allocation[{}].date", alloc.id))?;
    validate_currency_for_codec(
        &alloc.currency,
        file,
        &format!("allocation[{}].currency", alloc.id),
    )?;
    if !alloc.amount.is_positive() {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "allocation[{}].amount `{}` must be strictly positive",
                alloc.id, alloc.amount
            ),
        });
    }
    match (alloc.from_envelope, alloc.to_envelope) {
        (None, None) => {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "allocation[{}] must set at least one of from_envelope or to_envelope",
                    alloc.id
                ),
            });
        }
        (Some(from_id), Some(to_id)) if from_id == to_id => {
            return Err(WorkspaceError::SchemaValidation {
                file: file.to_string(),
                message: format!(
                    "allocation[{}] from_envelope and to_envelope cannot both be {from_id}",
                    alloc.id
                ),
            });
        }
        _ => {}
    }
    if let Some(from_id) = alloc.from_envelope {
        validate_entity_id(from_id, file, "allocation.from_envelope")?;
    }
    if let Some(to_id) = alloc.to_envelope {
        validate_entity_id(to_id, file, "allocation.to_envelope")?;
    }
    Ok(())
}

fn validate_schema_version(v: u32, file: &str) -> WorkspaceResult<()> {
    if v != CURRENT_SCHEMA_VERSION {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!(
                "unsupported schema_version {v} (expected {CURRENT_SCHEMA_VERSION})"
            ),
        });
    }
    Ok(())
}

// ============================================================================
// Strict `toml::Table` Helpers (zero duplicate structs, deny unknown fields)
// ============================================================================

fn parse_root_table(content: &str, file: &str) -> WorkspaceResult<toml::Table> {
    toml::from_str::<toml::Table>(content).map_err(|e| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: e.to_string(),
    })
}

fn reject_unknown_keys(tbl: &toml::Table, allowed: &[&str], file: &str, ctx: &str) -> WorkspaceResult<()> {
    for key in tbl.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("unknown field `{key}` in {ctx}, expected one of: {allowed:?}"),
            });
        }
    }
    Ok(())
}

fn req_u32(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<u32> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    let n = val.as_integer().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("expected integer for `{key}` in {ctx}"),
    })?;
    u32::try_from(n).map_err(|_| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("field `{key}` value {n} out of u32 range in {ctx}"),
    })
}

fn req_entity_id(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<EntityId> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    let n = val.as_integer().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("expected unquoted integer for `{key}` in {ctx}"),
    })?;
    if n <= 0 {
        return Err(WorkspaceError::SchemaValidation {
            file: file.to_string(),
            message: format!("{ctx}.{key} `{n}` must be positive (1..={MAX_SAFE_JS_INT})"),
        });
    }
    EntityId::new(n as u64).map_err(|e| WorkspaceError::SchemaValidation {
        file: file.to_string(),
        message: format!("{ctx}.{key}: {e}"),
    })
}

fn opt_entity_id(
    tbl: &toml::Table,
    key: &str,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<Option<EntityId>> {
    match tbl.get(key) {
        None => Ok(None),
        Some(_) => req_entity_id(tbl, key, file, ctx).map(Some),
    }
}

fn opt_i64(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<Option<i64>> {
    match tbl.get(key) {
        None => Ok(None),
        Some(val) => val
            .as_integer()
            .map(Some)
            .ok_or_else(|| WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("expected integer for `{key}` in {ctx}"),
            }),
    }
}

fn opt_bool(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<bool> {
    opt_bool_default(tbl, key, false, file, ctx)
}

fn opt_bool_default(
    tbl: &toml::Table,
    key: &str,
    default: bool,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<bool> {
    match tbl.get(key) {
        None => Ok(default),
        Some(val) => val.as_bool().ok_or_else(|| WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!("expected boolean for `{key}` in {ctx}"),
        }),
    }
}

fn req_str(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<String> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    val.as_str()
        .map(str::to_owned)
        .ok_or_else(|| WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!("expected string for `{key}` in {ctx}"),
        })
}

fn opt_str(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<Option<String>> {
    match tbl.get(key) {
        None => Ok(None),
        Some(val) => val
            .as_str()
            .map(|s| Some(s.to_owned()))
            .ok_or_else(|| WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("expected string for `{key}` in {ctx}"),
            }),
    }
}

fn opt_str_vec(
    tbl: &toml::Table,
    key: &str,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<Option<Vec<String>>> {
    match tbl.get(key) {
        None => Ok(None),
        Some(val) => {
            let arr = val.as_array().ok_or_else(|| WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("expected array of strings for `{key}` in {ctx}"),
            })?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str().ok_or_else(|| WorkspaceError::TomlParse {
                    file: file.to_string(),
                    message: format!("expected string item in `{key}` array in {ctx}"),
                })?;
                out.push(s.to_owned());
            }
            Ok(Some(out))
        }
    }
}

fn parse_toml_local_date(val: &Value, file: &str, field: &str) -> WorkspaceResult<NaiveDate> {
    let dt = val.as_datetime().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("expected native TOML local date (YYYY-MM-DD) for `{field}`"),
    })?;
    if dt.time.is_some() || dt.offset.is_some() {
        return Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!(
                "expected native TOML local date (YYYY-MM-DD) without time or offset for `{field}`"
            ),
        });
    }
    let d = dt.date.ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing date component in TOML datetime for `{field}`"),
    })?;
    let parsed =
        NaiveDate::from_ymd_opt(d.year as i32, d.month as u32, d.day as u32).ok_or_else(|| {
            WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("invalid calendar date `{d}` for `{field}`"),
            }
        })?;
    validate_persisted_date_for_codec(parsed, file, field)?;
    Ok(parsed)
}

fn req_date(tbl: &toml::Table, key: &str, file: &str, ctx: &str) -> WorkspaceResult<NaiveDate> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    parse_toml_local_date(val, file, &format!("{ctx}.{key}"))
}

fn opt_date(
    tbl: &toml::Table,
    key: &str,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<Option<NaiveDate>> {
    match tbl.get(key) {
        None => Ok(None),
        Some(val) => parse_toml_local_date(val, file, &format!("{ctx}.{key}")).map(Some),
    }
}

fn req_exact_decimal(
    tbl: &toml::Table,
    key: &str,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<ExactDecimal> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    let s = val.as_str().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!(
            "expected quoted exact decimal string for `{ctx}.{key}` (TOML floats are forbidden)"
        ),
    })?;
    let field = format!("{ctx}.{key}");
    validate_exact_decimal_str(s, file, &field)?;
    ExactDecimal::parse(s).map_err(|e| WorkspaceError::SchemaValidation {
        file: file.to_string(),
        message: format!("invalid decimal `{s}` in {field}: {e}"),
    })
}

fn req_posting_amount(
    tbl: &toml::Table,
    key: &str,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<PostingAmount> {
    let val = tbl.get(key).ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `{key}` in {ctx}"),
    })?;
    let s = val.as_str().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!(
            "expected quoted exact decimal string for `{ctx}.{key}` (TOML floats are forbidden)"
        ),
    })?;
    let field = format!("{ctx}.{key}");
    validate_posting_amount_str(s, file, &field)
}

fn opt_table_array<'a>(
    tbl: &'a toml::Table,
    key: &str,
    file: &str,
) -> WorkspaceResult<Vec<&'a toml::Table>> {
    match tbl.get(key) {
        None => Ok(Vec::new()),
        Some(val) => {
            let arr = val.as_array().ok_or_else(|| WorkspaceError::TomlParse {
                file: file.to_string(),
                message: format!("expected array of tables `[[{key}]]`"),
            })?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let t = item.as_table().ok_or_else(|| WorkspaceError::TomlParse {
                    file: file.to_string(),
                    message: format!("expected table element in `[[{key}]]`"),
                })?;
                out.push(t);
            }
            Ok(out)
        }
    }
}

fn parse_account_type(s: &str, file: &str) -> WorkspaceResult<AccountType> {
    match s {
        "assets" => Ok(AccountType::Assets),
        "liabilities" => Ok(AccountType::Liabilities),
        "equity" => Ok(AccountType::Equity),
        "income" => Ok(AccountType::Income),
        "expenses" => Ok(AccountType::Expenses),
        _ => Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!(
                "invalid account type `{s}`, expected one of: assets, liabilities, equity, income, expenses"
            ),
        }),
    }
}

fn parse_project_status(s: &str, file: &str) -> WorkspaceResult<ProjectStatus> {
    match s {
        "active" => Ok(ProjectStatus::Active),
        "completed" => Ok(ProjectStatus::Completed),
        "archived" => Ok(ProjectStatus::Archived),
        _ => Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!(
                "invalid project status `{s}`, expected one of: active, completed, archived"
            ),
        }),
    }
}

fn parse_tx_status(s: &str, file: &str) -> WorkspaceResult<TransactionStatus> {
    match s {
        "cleared" => Ok(TransactionStatus::Cleared),
        "pending" => Ok(TransactionStatus::Pending),
        _ => Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!("invalid tx status `{s}`, expected one of: cleared, pending"),
        }),
    }
}

fn parse_tx_kind(s: &str, file: &str) -> WorkspaceResult<TransactionKind> {
    match s {
        "standard" => Ok(TransactionKind::Standard),
        "exchange" => Ok(TransactionKind::Exchange),
        _ => Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!("invalid tx kind `{s}`, expected one of: standard, exchange"),
        }),
    }
}

// ============================================================================
// Parsing (TOML -> Canonical `ledger_core::model::Raw*` Types)
// ============================================================================

pub fn parse_workspace_config(content: &str) -> WorkspaceResult<WorkspaceConfig> {
    let cfg: WorkspaceConfig = toml::from_str(content).map_err(|e| WorkspaceError::TomlParse {
        file: WORKSPACE_TOML.to_string(),
        message: e.to_string(),
    })?;
    validate_schema_version(cfg.schema_version, WORKSPACE_TOML)?;
    validate_currency_for_codec(&cfg.display_currency, WORKSPACE_TOML, "display_currency")?;
    if cfg.display_precision > 18 {
        return Err(WorkspaceError::SchemaValidation {
            file: WORKSPACE_TOML.to_string(),
            message: "display_precision must be <= 18".to_string(),
        });
    }
    for (owner, emoji) in &cfg.owner_emojis {
        if owner.trim().is_empty() || owner.trim() != owner || owner.contains(':') {
            return Err(WorkspaceError::SchemaValidation {
                file: WORKSPACE_TOML.to_string(),
                message: format!(
                    "owner_emojis key `{owner}` must be a non-empty account segment without ':' or surrounding whitespace"
                ),
            });
        }
        if emoji.trim().is_empty() || emoji.trim() != emoji {
            return Err(WorkspaceError::SchemaValidation {
                file: WORKSPACE_TOML.to_string(),
                message: format!(
                    "owner_emojis[{owner}] must be a non-empty string without surrounding whitespace"
                ),
            });
        }
    }

    Ok(cfg)
}

pub fn parse_accounts_file(content: &str) -> WorkspaceResult<AccountsFile> {
    let root = parse_root_table(content, ACCOUNTS_TOML)?;
    reject_unknown_keys(&root, &["schema_version", "account"], ACCOUNTS_TOML, "accounts.toml")?;
    let schema_version = req_u32(&root, "schema_version", ACCOUNTS_TOML, "accounts.toml")?;
    validate_schema_version(schema_version, ACCOUNTS_TOML)?;

    let mut accounts = Vec::new();
    let mut seen = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "account", ACCOUNTS_TOML)?.into_iter().enumerate() {
        let ctx = format!("account[{idx}]");
        reject_unknown_keys(
            tbl,
            &[
                "name",
                "type",
                "open",
                "close",
                "currencies",
                "on_budget",
                "favourite",
            ],
            ACCOUNTS_TOML,
            &ctx,
        )?;
        let name = req_str(tbl, "name", ACCOUNTS_TOML, &ctx)?;
        if name.trim().is_empty() {
            return Err(WorkspaceError::SchemaValidation {
                file: ACCOUNTS_TOML.to_string(),
                message: "account name must not be empty".to_string(),
            });
        }
        if !seen.insert(name.clone()) {
            return Err(WorkspaceError::SchemaValidation {
                file: ACCOUNTS_TOML.to_string(),
                message: format!("duplicate account `{name}`"),
            });
        }
        let root_type = parse_account_type(&req_str(tbl, "type", ACCOUNTS_TOML, &ctx)?, ACCOUNTS_TOML)?;
        let open_date = req_date(tbl, "open", ACCOUNTS_TOML, &ctx)?;
        let close_date = opt_date(tbl, "close", ACCOUNTS_TOML, &ctx)?;
        if let Some(close) = close_date {
            if close < open_date {
                return Err(WorkspaceError::SchemaValidation {
                    file: ACCOUNTS_TOML.to_string(),
                    message: format!(
                        "account `{name}` close date ({close}) is before open date ({open_date})"
                    ),
                });
            }
        }
        let allowed_currencies = opt_str_vec(tbl, "currencies", ACCOUNTS_TOML, &ctx)?;
        if let Some(ref ccys) = allowed_currencies {
            for c in ccys {
                validate_currency_for_codec(c, ACCOUNTS_TOML, &format!("{ctx}.currencies"))?;
            }
        }
        let on_budget = opt_bool(tbl, "on_budget", ACCOUNTS_TOML, &ctx)?;
        if on_budget && !matches!(root_type, AccountType::Assets | AccountType::Liabilities) {
            return Err(WorkspaceError::SchemaValidation {
                file: ACCOUNTS_TOML.to_string(),
                message: format!(
                    "account `{name}` of type `{}` cannot set `on_budget = true` (only `assets` and `liabilities` may be on-budget)",
                    root_type.as_str()
                ),
            });
        }
        accounts.push(RawAccount {
            name,
            root_type,
            open_date,
            close_date,
            allowed_currencies,
            on_budget,
            favourite: opt_bool(tbl, "favourite", ACCOUNTS_TOML, &ctx)?,
        });
    }
    Ok(AccountsFile {
        schema_version,
        accounts,
    })
}

pub fn parse_projects_file(content: &str) -> WorkspaceResult<ProjectsFile> {
    parse_projects_with_legacy_names(content).map(|(file, _)| file)
}

fn parse_projects_with_legacy_names(
    content: &str,
) -> WorkspaceResult<(ProjectsFile, BTreeMap<String, String>)> {
    let root = parse_root_table(content, PROJECTS_TOML)?;
    reject_unknown_keys(
        &root,
        &["schema_version", "project"],
        PROJECTS_TOML,
        "projects.toml",
    )?;
    let schema_version = req_u32(&root, "schema_version", PROJECTS_TOML, "projects.toml")?;
    validate_schema_version(schema_version, PROJECTS_TOML)?;

    let mut entries = Vec::new();
    let mut legacy_slugs = BTreeSet::new();
    let mut names = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "project", PROJECTS_TOML)?
        .into_iter()
        .enumerate()
    {
        let ctx = format!("project[{idx}]");
        reject_unknown_keys(
            tbl,
            &[
                "slug",
                "name",
                "status",
                "start_date",
                "end_date",
                "description",
            ],
            PROJECTS_TOML,
            &ctx,
        )?;
        let slug = opt_str(tbl, "slug", PROJECTS_TOML, &ctx)?;
        let mut name = req_str(tbl, "name", PROJECTS_TOML, &ctx)?;
        if let Some(slug) = &slug {
            if slug.trim().is_empty() || !legacy_slugs.insert(slug.clone()) {
                return Err(project_schema_error(format!(
                    "empty or duplicate legacy project slug `{slug}`"
                )));
            }
            name = if name.trim().is_empty() {
                slug.trim()
            } else {
                name.trim()
            }
            .to_owned();
        } else {
            if name.is_empty() || name.trim() != name {
                return Err(project_schema_error(format!(
                    "invalid project name `{name}`"
                )));
            }
            if !names.insert(name.clone()) {
                return Err(project_schema_error(format!(
                    "duplicate project name `{name}`"
                )));
            }
        }
        let status = match opt_str(tbl, "status", PROJECTS_TOML, &ctx)? {
            Some(s) => parse_project_status(&s, PROJECTS_TOML)?,
            None => ProjectStatus::Active,
        };
        let start_date = opt_date(tbl, "start_date", PROJECTS_TOML, &ctx)?;
        let end_date = opt_date(tbl, "end_date", PROJECTS_TOML, &ctx)?;
        let description = opt_str(tbl, "description", PROJECTS_TOML, &ctx)?;
        let raw_proj = RawProject {
            name,
            status,
            start_date,
            end_date,
            description,
        };
        validate_project_record_for_codec(&raw_proj, PROJECTS_TOML)?;
        entries.push((slug, raw_proj));
    }

    let mut aliases = BTreeMap::new();
    if !legacy_slugs.is_empty() {
        if let Some(shared) = names.intersection(&legacy_slugs).next() {
            return Err(project_schema_error(format!(
                "project name `{shared}` is also a legacy slug, making its journal references ambiguous"
            )));
        }
        let display_names: BTreeSet<_> = entries.iter().map(|(_, p)| p.name.clone()).collect();
        for (slug, project) in &mut entries {
            let Some(slug) = slug else {
                continue;
            };
            // Journals are written before projects.toml. A migrated name must not
            // resolve to a different legacy project if opening is interrupted.
            if names.contains(&project.name)
                || (project.name != *slug && legacy_slugs.contains(&project.name))
            {
                project.name = (2..)
                    .map(|suffix| format!("{} ({suffix})", project.name))
                    .find(|candidate| {
                        !names.contains(candidate)
                            && !display_names.contains(candidate)
                            && !legacy_slugs.contains(candidate)
                    })
                    .expect("there is an unused project name");
            }
            names.insert(project.name.clone());
            aliases.insert(slug.clone(), project.name.clone());
        }
    }
    Ok((
        ProjectsFile {
            schema_version,
            projects: entries.into_iter().map(|(_, project)| project).collect(),
        },
        aliases,
    ))
}

fn project_schema_error(message: String) -> WorkspaceError {
    WorkspaceError::SchemaValidation {
        file: PROJECTS_TOML.to_string(),
        message,
    }
}

pub fn parse_tags_file(content: &str) -> WorkspaceResult<TagsFile> {
    let root = parse_root_table(content, TAGS_TOML)?;
    reject_unknown_keys(&root, &["schema_version", "tag"], TAGS_TOML, "tags.toml")?;
    let schema_version = req_u32(&root, "schema_version", TAGS_TOML, "tags.toml")?;
    validate_schema_version(schema_version, TAGS_TOML)?;

    let mut tags = Vec::new();
    let mut seen = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "tag", TAGS_TOML)?.into_iter().enumerate() {
        let ctx = format!("tag[{idx}]");
        reject_unknown_keys(
            tbl,
            &["name", "color", "group", "description"],
            TAGS_TOML,
            &ctx,
        )?;
        let name = req_str(tbl, "name", TAGS_TOML, &ctx)?;
        validate_tag_name(&name, TAGS_TOML, "tag.name")?;
        if !seen.insert(name.clone()) {
            return Err(WorkspaceError::SchemaValidation {
                file: TAGS_TOML.to_string(),
                message: format!("duplicate tag `{name}`"),
            });
        }
        tags.push(RawTagMeta {
            name,
            color: opt_str(tbl, "color", TAGS_TOML, &ctx)?,
            group: opt_str(tbl, "group", TAGS_TOML, &ctx)?,
            description: opt_str(tbl, "description", TAGS_TOML, &ctx)?,
        });
    }
    Ok(TagsFile {
        schema_version,
        tags,
    })
}

pub fn parse_journal_file(content: &str, rel_path: &str) -> WorkspaceResult<JournalFile> {
    if let Some(journal) = journal::parse(content, rel_path) {
        return Ok(journal);
    }
    parse_journal_toml(content, rel_path)
}

fn parse_journal_toml(content: &str, rel_path: &str) -> WorkspaceResult<JournalFile> {
    let root = parse_root_table(content, rel_path)?;
    reject_unknown_keys(&root, &["schema_version", "tx", "balance"], rel_path, rel_path)?;
    let schema_version = req_u32(&root, "schema_version", rel_path, rel_path)?;
    validate_schema_version(schema_version, rel_path)?;

    let mut transactions = Vec::new();
    for (idx, tbl) in opt_table_array(&root, "tx", rel_path)?.into_iter().enumerate() {
        let ctx = format!("tx[{idx}]");
        reject_unknown_keys(
            tbl,
            &["id", "date", "status", "kind", "seq", "project", "tags", "memo", "postings"],
            rel_path,
            &ctx,
        )?;
        let id = req_entity_id(tbl, "id", rel_path, &ctx)?;
        let date = req_date(tbl, "date", rel_path, &ctx)?;
        let status = parse_tx_status(&req_str(tbl, "status", rel_path, &ctx)?, rel_path)?;
        let kind = match opt_str(tbl, "kind", rel_path, &ctx)? {
            Some(s) => parse_tx_kind(&s, rel_path)?,
            None => TransactionKind::Standard,
        };
        let seq = opt_i64(tbl, "seq", rel_path, &ctx)?;
        let project = opt_str(tbl, "project", rel_path, &ctx)?;
        let tags = opt_str_vec(tbl, "tags", rel_path, &ctx)?.unwrap_or_default();
        let memo = opt_str(tbl, "memo", rel_path, &ctx)?.unwrap_or_default();

        let postings_val = tbl.get("postings").ok_or_else(|| WorkspaceError::TomlParse {
            file: rel_path.to_string(),
            message: format!("missing required field `postings` in {ctx}"),
        })?;
        let postings_arr = postings_val.as_array().ok_or_else(|| WorkspaceError::TomlParse {
            file: rel_path.to_string(),
            message: format!("expected array of tables for `{ctx}.postings`"),
        })?;
        let mut postings = Vec::with_capacity(postings_arr.len());
        for (pidx, pval) in postings_arr.iter().enumerate() {
            let pctx = format!("{ctx}.postings[{pidx}]");
            let ptbl = pval.as_table().ok_or_else(|| WorkspaceError::TomlParse {
                file: rel_path.to_string(),
                message: format!("expected inline table for `{pctx}`"),
            })?;
            reject_unknown_keys(
                ptbl,
                &["account", "amount", "currency", "payee", "tags", "links", "memo", "auto"],
                rel_path,
                &pctx,
            )?;
            let account = req_str(ptbl, "account", rel_path, &pctx)?;
            let amount = req_posting_amount(ptbl, "amount", rel_path, &pctx)?;
            let currency = req_str(ptbl, "currency", rel_path, &pctx)?;
            let payee = opt_str(ptbl, "payee", rel_path, &pctx)?;
            let ptags = opt_str_vec(ptbl, "tags", rel_path, &pctx)?.unwrap_or_default();
            let plinks = opt_str_vec(ptbl, "links", rel_path, &pctx)?.unwrap_or_default();
            let pmemo = opt_str(ptbl, "memo", rel_path, &pctx)?;
            let auto_trading = opt_bool(ptbl, "auto", rel_path, &pctx)?;
            postings.push(RawPosting {
                account,
                amount,
                currency,
                payee,
                tags: ptags,
                links: plinks,
                memo: pmemo,
                auto_trading,
            });
        }

        let tx = RawTransaction {
            id,
            date,
            kind,
            status,
            seq,
            project,
            tags,
            memo,
            postings,
        };
        validate_tx_record_for_codec(&tx, rel_path)?;
        transactions.push(tx);
    }

    let mut balances = Vec::new();
    for (idx, tbl) in opt_table_array(&root, "balance", rel_path)?.into_iter().enumerate() {
        let ctx = format!("balance[{idx}]");
        reject_unknown_keys(
            tbl,
            &["id", "date", "account", "amount", "currency"],
            rel_path,
            &ctx,
        )?;
        let bal = RawBalanceAssertion {
            id: req_entity_id(tbl, "id", rel_path, &ctx)?,
            date: req_date(tbl, "date", rel_path, &ctx)?,
            account: req_str(tbl, "account", rel_path, &ctx)?,
            amount: req_exact_decimal(tbl, "amount", rel_path, &ctx)?,
            currency: req_str(tbl, "currency", rel_path, &ctx)?,
        };
        validate_balance_record_for_codec(&bal, rel_path)?;
        balances.push(bal);
    }

    Ok(JournalFile {
        schema_version,
        transactions,
        balances,
    })
}

pub fn parse_prices_file(content: &str, rel_path: &str) -> WorkspaceResult<PricesFile> {
    let root = parse_root_table(content, rel_path)?;
    reject_unknown_keys(&root, &["schema_version", "price"], rel_path, rel_path)?;
    let schema_version = req_u32(&root, "schema_version", rel_path, rel_path)?;
    validate_schema_version(schema_version, rel_path)?;

    let mut prices = Vec::new();
    for (idx, tbl) in opt_table_array(&root, "price", rel_path)?.into_iter().enumerate() {
        let ctx = format!("price[{idx}]");
        reject_unknown_keys(
            tbl,
            &["date", "base", "quote", "rate", "source"],
            rel_path,
            &ctx,
        )?;
        let pr = RawFxRate {
            date: req_date(tbl, "date", rel_path, &ctx)?,
            base: req_str(tbl, "base", rel_path, &ctx)?,
            quote: req_str(tbl, "quote", rel_path, &ctx)?,
            rate: req_exact_decimal(tbl, "rate", rel_path, &ctx)?,
            source: opt_str(tbl, "source", rel_path, &ctx)?,
        };
        validate_price_record_for_codec(&pr, rel_path)?;
        prices.push(pr);
    }

    Ok(PricesFile {
        schema_version,
        prices,
    })
}

fn parse_budget_cadence(
    tbl: &toml::Table,
    file: &str,
    ctx: &str,
) -> WorkspaceResult<BudgetCadence> {
    let cval = tbl.get("cadence").ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("missing required field `cadence` in {ctx}"),
    })?;
    let ctbl = cval.as_table().ok_or_else(|| WorkspaceError::TomlParse {
        file: file.to_string(),
        message: format!("expected table for `{ctx}.cadence`"),
    })?;
    let cctx = format!("{ctx}.cadence");
    let kind = req_str(ctbl, "kind", file, &cctx)?;
    match kind.as_str() {
        "total" => {
            reject_unknown_keys(ctbl, &["kind", "start", "end"], file, &cctx)?;
            Ok(BudgetCadence::Total {
                start: opt_date(ctbl, "start", file, &cctx)?,
                end: opt_date(ctbl, "end", file, &cctx)?,
            })
        }
        "days" => {
            reject_unknown_keys(ctbl, &["kind", "count", "anchor"], file, &cctx)?;
            Ok(BudgetCadence::Days {
                count: req_u32(ctbl, "count", file, &cctx)?,
                anchor: req_date(ctbl, "anchor", file, &cctx)?,
            })
        }
        "weeks" => {
            reject_unknown_keys(ctbl, &["kind", "count", "anchor"], file, &cctx)?;
            Ok(BudgetCadence::Weeks {
                count: req_u32(ctbl, "count", file, &cctx)?,
                anchor: req_date(ctbl, "anchor", file, &cctx)?,
            })
        }
        "months" => {
            reject_unknown_keys(ctbl, &["kind", "count", "anchor"], file, &cctx)?;
            Ok(BudgetCadence::Months {
                count: req_u32(ctbl, "count", file, &cctx)?,
                anchor: req_date(ctbl, "anchor", file, &cctx)?,
            })
        }
        "years" => {
            reject_unknown_keys(ctbl, &["kind", "count", "anchor"], file, &cctx)?;
            Ok(BudgetCadence::Years {
                count: req_u32(ctbl, "count", file, &cctx)?,
                anchor: req_date(ctbl, "anchor", file, &cctx)?,
            })
        }
        other => Err(WorkspaceError::TomlParse {
            file: file.to_string(),
            message: format!(
                "invalid cadence kind `{other}` in {cctx}, expected one of: total, days, weeks, months, years"
            ),
        }),
    }
}

pub fn parse_budget_envelopes_file(content: &str) -> WorkspaceResult<BudgetEnvelopesFile> {
    let root = parse_root_table(content, BUDGET_ENVELOPES_TOML)?;
    reject_unknown_keys(
        &root,
        &["schema_version", "start_date", "project_cap", "envelope"],
        BUDGET_ENVELOPES_TOML,
        BUDGET_ENVELOPES_TOML,
    )?;
    let schema_version = req_u32(
        &root,
        "schema_version",
        BUDGET_ENVELOPES_TOML,
        BUDGET_ENVELOPES_TOML,
    )?;
    validate_schema_version(schema_version, BUDGET_ENVELOPES_TOML)?;
    let start_date = opt_date(&root, "start_date", BUDGET_ENVELOPES_TOML, BUDGET_ENVELOPES_TOML)?;

    let mut project_caps = Vec::new();
    let mut seen_caps = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "project_cap", BUDGET_ENVELOPES_TOML)?
        .into_iter()
        .enumerate()
    {
        let ctx = format!("project_cap[{idx}]");
        reject_unknown_keys(
            tbl,
            &["project", "currency", "target"],
            BUDGET_ENVELOPES_TOML,
            &ctx,
        )?;
        let cap = RawProjectBudgetCap {
            project: req_str(tbl, "project", BUDGET_ENVELOPES_TOML, &ctx)?,
            currency: req_str(tbl, "currency", BUDGET_ENVELOPES_TOML, &ctx)?,
            target: req_exact_decimal(tbl, "target", BUDGET_ENVELOPES_TOML, &ctx)?,
        };
        validate_project_budget_cap_for_codec(&cap, BUDGET_ENVELOPES_TOML)?;
        if !seen_caps.insert((cap.project.clone(), cap.currency.clone())) {
            return Err(WorkspaceError::SchemaValidation {
                file: BUDGET_ENVELOPES_TOML.to_string(),
                message: format!(
                    "duplicate project_cap for project `{}` and currency `{}`",
                    cap.project, cap.currency
                ),
            });
        }
        project_caps.push(cap);
    }

    let mut envelopes = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "envelope", BUDGET_ENVELOPES_TOML)?
        .into_iter()
        .enumerate()
    {
        let ctx = format!("envelope[{idx}]");
        reject_unknown_keys(
            tbl,
            &[
                "id",
                "name",
                "project",
                "currency",
                "categories",
                "match_all_outflows",
                "cadence",
                "target",
                "archived",
                "archived_at",
                "auto_allocate_rules",
            ],
            BUDGET_ENVELOPES_TOML,
            &ctx,
        )?;
        let mut auto_allocate_rules = Vec::new();
        for (idx, rule) in opt_table_array(tbl, "auto_allocate_rules", BUDGET_ENVELOPES_TOML)?
            .into_iter()
            .enumerate()
        {
            let rule_ctx = format!("{ctx}.auto_allocate_rules[{idx}]");
            reject_unknown_keys(rule, &["from", "target"], BUDGET_ENVELOPES_TOML, &rule_ctx)?;
            auto_allocate_rules.push(AutoAllocateRule {
                from: req_date(rule, "from", BUDGET_ENVELOPES_TOML, &rule_ctx)?,
                target: rule
                    .get("target")
                    .map(|_| req_exact_decimal(rule, "target", BUDGET_ENVELOPES_TOML, &rule_ctx))
                    .transpose()?,
            });
        }
        let env = RawBudgetEnvelope {
            auto_allocate_rules,
            id: req_entity_id(tbl, "id", BUDGET_ENVELOPES_TOML, &ctx)?,
            name: req_str(tbl, "name", BUDGET_ENVELOPES_TOML, &ctx)?,
            project: opt_str(tbl, "project", BUDGET_ENVELOPES_TOML, &ctx)?,
            currency: req_str(tbl, "currency", BUDGET_ENVELOPES_TOML, &ctx)?,
            categories: opt_str_vec(tbl, "categories", BUDGET_ENVELOPES_TOML, &ctx)?
                .unwrap_or_default(),
            match_all_outflows: opt_bool(tbl, "match_all_outflows", BUDGET_ENVELOPES_TOML, &ctx)?,
            cadence: parse_budget_cadence(tbl, BUDGET_ENVELOPES_TOML, &ctx)?,
            target: req_exact_decimal(tbl, "target", BUDGET_ENVELOPES_TOML, &ctx)?,
            archived: opt_bool(tbl, "archived", BUDGET_ENVELOPES_TOML, &ctx)?,
            archived_at: opt_date(tbl, "archived_at", BUDGET_ENVELOPES_TOML, &ctx)?,
        };
        validate_budget_envelope_for_codec(&env, BUDGET_ENVELOPES_TOML)?;
        if !seen_ids.insert(env.id) {
            return Err(WorkspaceError::SchemaValidation {
                file: BUDGET_ENVELOPES_TOML.to_string(),
                message: format!("duplicate envelope id `{}`", env.id),
            });
        }
        envelopes.push(env);
    }

    Ok(BudgetEnvelopesFile {
        schema_version,
        start_date,
        project_caps,
        envelopes,
    })
}

pub fn parse_budget_allocations_file(
    content: &str,
    rel_path: &str,
) -> WorkspaceResult<BudgetAllocationsFile> {
    let root = parse_root_table(content, rel_path)?;
    reject_unknown_keys(&root, &["schema_version", "allocation"], rel_path, rel_path)?;
    let schema_version = req_u32(&root, "schema_version", rel_path, rel_path)?;
    validate_schema_version(schema_version, rel_path)?;

    let mut allocations = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for (idx, tbl) in opt_table_array(&root, "allocation", rel_path)?
        .into_iter()
        .enumerate()
    {
        let ctx = format!("allocation[{idx}]");
        reject_unknown_keys(
            tbl,
            &[
                "id",
                "date",
                "currency",
                "from_envelope",
                "to_envelope",
                "amount",
                "memo",
            ],
            rel_path,
            &ctx,
        )?;
        let alloc = RawBudgetAllocation {
            id: req_entity_id(tbl, "id", rel_path, &ctx)?,
            date: req_date(tbl, "date", rel_path, &ctx)?,
            currency: req_str(tbl, "currency", rel_path, &ctx)?,
            from_envelope: opt_entity_id(tbl, "from_envelope", rel_path, &ctx)?,
            to_envelope: opt_entity_id(tbl, "to_envelope", rel_path, &ctx)?,
            amount: req_exact_decimal(tbl, "amount", rel_path, &ctx)?,
            memo: opt_str(tbl, "memo", rel_path, &ctx)?,
        };
        validate_budget_allocation_for_codec(&alloc, rel_path)?;
        if !seen_ids.insert(alloc.id) {
            return Err(WorkspaceError::SchemaValidation {
                file: rel_path.to_string(),
                message: format!("duplicate allocation id `{}`", alloc.id),
            });
        }
        allocations.push(alloc);
    }

    Ok(BudgetAllocationsFile {
        schema_version,
        allocations,
    })
}

// ============================================================================
// Canonical Deterministic TOML Serialization (minimal Git diffs)
// ============================================================================

fn escape_toml_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                let _ = write!(out, "\\u{:04X}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn format_toml_date(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn format_inline_str_array(items: &[impl AsRef<str>]) -> String {
    let mut out = String::from("[");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&escape_toml_str(item.as_ref()));
    }
    out.push(']');
    out
}

fn is_bare_toml_key(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn format_workspace_config(cfg: &WorkspaceConfig) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", cfg.schema_version);
    let _ = writeln!(out, "display_currency = {}", escape_toml_str(&cfg.display_currency));
    let _ = writeln!(out, "display_precision = {}", cfg.display_precision);
    if let Some(stale) = cfg.fx_stale_days {
        let _ = writeln!(out, "fx_stale_days = {stale}");
    }
    let _ = writeln!(out, "owner_mode = {}", cfg.owner_mode);
    if !cfg.owner_emojis.is_empty() {
        out.push('\n');
        out.push_str("[owner_emojis]\n");
        for (owner, emoji) in &cfg.owner_emojis {
            let key = if is_bare_toml_key(owner) {
                owner.clone()
            } else {
                escape_toml_str(owner)
            };
            let _ = writeln!(out, "{key} = {}", escape_toml_str(emoji));
        }
    }

    out
}

pub fn format_accounts_file(file: &AccountsFile) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", file.schema_version);

    let mut accounts: Vec<&RawAccount> = file.accounts.iter().collect();
    accounts.sort_by(|a, b| a.name.cmp(&b.name));

    for acc in accounts {
        out.push('\n');
        out.push_str("[[account]]\n");
        let _ = writeln!(out, "name = {}", escape_toml_str(&acc.name));
        let _ = writeln!(out, "type = {}", escape_toml_str(acc.root_type.as_str()));
        let _ = writeln!(out, "open = {}", format_toml_date(acc.open_date));
        if let Some(close) = acc.close_date {
            let _ = writeln!(out, "close = {}", format_toml_date(close));
        }
        if let Some(ref currencies) = acc.allowed_currencies {
            let mut sorted = currencies.clone();
            sorted.sort();
            sorted.dedup();
            let _ = writeln!(out, "currencies = {}", format_inline_str_array(&sorted));
        }
        if acc.favourite {
            out.push_str("favourite = true\n");
        }
        if acc.on_budget {
            out.push_str("on_budget = true\n");
        }
    }
    out
}

pub fn format_projects_file(file: &ProjectsFile) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", file.schema_version);

    let mut projects: Vec<&RawProject> = file.projects.iter().collect();
    projects.sort_by(|a, b| a.name.cmp(&b.name));

    for proj in projects {
        out.push('\n');
        out.push_str("[[project]]\n");
        let _ = writeln!(out, "name = {}", escape_toml_str(&proj.name));
        let _ = writeln!(out, "status = {}", escape_toml_str(proj.status.as_str()));
        if let Some(d) = proj.start_date {
            let _ = writeln!(out, "start_date = {}", format_toml_date(d));
        }
        if let Some(d) = proj.end_date {
            let _ = writeln!(out, "end_date = {}", format_toml_date(d));
        }
        if let Some(ref desc) = proj.description {
            if !desc.is_empty() {
                let _ = writeln!(out, "description = {}", escape_toml_str(desc));
            }
        }
    }
    out
}

pub fn format_tags_file(file: &TagsFile) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", file.schema_version);

    let mut tags: Vec<&RawTagMeta> = file.tags.iter().collect();
    tags.sort_by(|a, b| a.name.cmp(&b.name));

    for tag in tags {
        out.push('\n');
        out.push_str("[[tag]]\n");
        let _ = writeln!(out, "name = {}", escape_toml_str(&tag.name));
        if let Some(ref color) = tag.color {
            if !color.is_empty() {
                let _ = writeln!(out, "color = {}", escape_toml_str(color));
            }
        }
        if let Some(ref group) = tag.group {
            if !group.is_empty() {
                let _ = writeln!(out, "group = {}", escape_toml_str(group));
            }
        }
        if let Some(ref desc) = tag.description {
            if !desc.is_empty() {
                let _ = writeln!(out, "description = {}", escape_toml_str(desc));
            }
        }
    }
    out
}

fn format_posting_inline(p: &RawPosting) -> String {
    let mut out = String::with_capacity(96);
    out.push_str("{ account = ");
    out.push_str(&escape_toml_str(&p.account));
    out.push_str(", amount = ");
    out.push_str(&escape_toml_str(&p.amount.to_string()));
    out.push_str(", currency = ");
    out.push_str(&escape_toml_str(&p.currency));
    if let Some(ref payee) = p.payee {
        if !payee.is_empty() {
            out.push_str(", payee = ");
            out.push_str(&escape_toml_str(payee));
        }
    }
    if !p.tags.is_empty() {
        let mut sorted: Vec<_> = p.tags.iter().collect();
        sorted.sort();
        sorted.dedup();
        out.push_str(", tags = ");
        out.push_str(&format_inline_str_array(&sorted));
    }
    if !p.links.is_empty() {
        let mut sorted: Vec<_> = p.links.iter().collect();
        sorted.sort();
        sorted.dedup();
        out.push_str(", links = ");
        out.push_str(&format_inline_str_array(&sorted));
    }
    if let Some(ref memo) = p.memo {
        if !memo.is_empty() {
            out.push_str(", memo = ");
            out.push_str(&escape_toml_str(memo));
        }
    }
    if p.auto_trading {
        out.push_str(", auto = true");
    }
    out.push_str(" }");
    out
}

/// Canonical deterministic TOML formatter for `journals/YYYY-MM.toml`:
/// - `[[tx]]` sorted by `(date, seq.unwrap_or(0), id)`
/// - `[[balance]]` sorted by `(date, id)`
/// - Single-line inline tables for every posting in `postings = [...]`
/// - Quoted exact decimal strings, native TOML dates, unquoted integer IDs
pub fn format_journal_file(file: &JournalFile) -> String {
    format_journal_records(file.schema_version, &file.transactions, &file.balances)
}

pub(crate) fn format_journal_records<'a>(
    schema_version: u32,
    transactions: impl IntoIterator<Item = &'a RawTransaction>,
    balances: &[RawBalanceAssertion],
) -> String {
    let mut txs: Vec<_> = transactions.into_iter().collect();
    let mut out = String::with_capacity(txs.len() * 256 + balances.len() * 128 + 32);
    let _ = writeln!(out, "schema_version = {schema_version}");
    txs.sort_by_key(|t| (t.date, t.seq.unwrap_or(0), t.id));

    for tx in txs {
        out.push('\n');
        out.push_str("[[tx]]\n");
        let _ = writeln!(out, "id = {}", tx.id);
        let _ = writeln!(out, "date = {}", format_toml_date(tx.date));
        let _ = writeln!(out, "status = {}", escape_toml_str(tx.status.as_str()));
        if tx.kind != TransactionKind::Standard {
            let _ = writeln!(out, "kind = {}", escape_toml_str(tx.kind.as_str()));
        }
        if let Some(seq) = tx.seq {
            let _ = writeln!(out, "seq = {seq}");
        }
        if let Some(ref project) = tx.project {
            if !project.is_empty() {
                let _ = writeln!(out, "project = {}", escape_toml_str(project));
            }
        }
        if !tx.tags.is_empty() {
            let mut sorted: Vec<_> = tx.tags.iter().collect();
            sorted.sort();
            sorted.dedup();
            let _ = writeln!(out, "tags = {}", format_inline_str_array(&sorted));
        }
        if !tx.memo.is_empty() {
            let _ = writeln!(out, "memo = {}", escape_toml_str(&tx.memo));
        }
        out.push_str("postings = [\n");
        for p in &tx.postings {
            out.push_str("  ");
            out.push_str(&format_posting_inline(p));
            out.push_str(",\n");
        }
        out.push_str("]\n");
    }

    let mut balances: Vec<_> = balances.iter().collect();
    balances.sort_by_key(|b| (b.date, b.id));

    for bal in balances {
        out.push('\n');
        out.push_str("[[balance]]\n");
        let _ = writeln!(out, "id = {}", bal.id);
        let _ = writeln!(out, "date = {}", format_toml_date(bal.date));
        let _ = writeln!(out, "account = {}", escape_toml_str(&bal.account));
        let _ = writeln!(out, "amount = {}", escape_toml_str(&bal.amount.to_string()));
        let _ = writeln!(out, "currency = {}", escape_toml_str(&bal.currency));
    }

    out
}

pub fn format_prices_file(file: &PricesFile) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", file.schema_version);

    let mut prices: Vec<&RawFxRate> = file.prices.iter().collect();
    prices.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then_with(|| a.base.cmp(&b.base))
            .then_with(|| a.quote.cmp(&b.quote))
    });

    for pr in prices {
        out.push('\n');
        out.push_str("[[price]]\n");
        let _ = writeln!(out, "date = {}", format_toml_date(pr.date));
        let _ = writeln!(out, "base = {}", escape_toml_str(&pr.base));
        let _ = writeln!(out, "quote = {}", escape_toml_str(&pr.quote));
        let _ = writeln!(out, "rate = {}", escape_toml_str(&pr.rate.to_string()));
        if let Some(ref source) = pr.source {
            if !source.is_empty() {
                let _ = writeln!(out, "source = {}", escape_toml_str(source));
            }
        }
    }
    out
}

fn format_budget_cadence_inline(cadence: &BudgetCadence) -> String {
    match cadence {
        BudgetCadence::Total { start, end } => {
            let mut out = String::from("{ kind = \"total\"");
            if let Some(s) = start {
                let _ = write!(out, ", start = {}", format_toml_date(*s));
            }
            if let Some(e) = end {
                let _ = write!(out, ", end = {}", format_toml_date(*e));
            }
            out.push_str(" }");
            out
        }
        BudgetCadence::Days { count, anchor } => {
            format!(
                "{{ kind = \"days\", count = {count}, anchor = {} }}",
                format_toml_date(*anchor)
            )
        }
        BudgetCadence::Weeks { count, anchor } => {
            format!(
                "{{ kind = \"weeks\", count = {count}, anchor = {} }}",
                format_toml_date(*anchor)
            )
        }
        BudgetCadence::Months { count, anchor } => {
            format!(
                "{{ kind = \"months\", count = {count}, anchor = {} }}",
                format_toml_date(*anchor)
            )
        }
        BudgetCadence::Years { count, anchor } => {
            format!(
                "{{ kind = \"years\", count = {count}, anchor = {} }}",
                format_toml_date(*anchor)
            )
        }
    }
}

/// Canonical deterministic TOML formatter for `budgets/envelopes.toml`:
/// - `[[project_cap]]` sorted by `(project, currency)`
/// - `[[envelope]]` sorted by `id`
pub fn format_budget_envelopes_file(file: &BudgetEnvelopesFile) -> String {
    format_budget_envelopes_slices(
        file.schema_version,
        file.start_date,
        &file.project_caps,
        &file.envelopes,
    )
}

pub(crate) fn format_budget_envelopes_slices(
    schema_version: u32,
    start_date: Option<NaiveDate>,
    project_caps: &[RawProjectBudgetCap],
    envelopes_slice: &[RawBudgetEnvelope],
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {schema_version}");
    if let Some(sd) = start_date {
        let _ = writeln!(out, "start_date = {}", format_toml_date(sd));
    }

    let mut caps: Vec<&RawProjectBudgetCap> = project_caps.iter().collect();
    caps.sort_by(|a, b| {
        a.project
            .cmp(&b.project)
            .then_with(|| a.currency.cmp(&b.currency))
    });
    for cap in caps {
        out.push('\n');
        out.push_str("[[project_cap]]\n");
        let _ = writeln!(out, "project = {}", escape_toml_str(&cap.project));
        let _ = writeln!(out, "currency = {}", escape_toml_str(&cap.currency));
        let _ = writeln!(out, "target = {}", escape_toml_str(&cap.target.to_string()));
    }

    let mut envelopes: Vec<&RawBudgetEnvelope> = envelopes_slice.iter().collect();
    envelopes.sort_by_key(|e| e.id);
    for env in envelopes {
        out.push('\n');
        out.push_str("[[envelope]]\n");
        let _ = writeln!(out, "id = {}", env.id);
        let _ = writeln!(out, "name = {}", escape_toml_str(&env.name));
        if let Some(ref proj) = env.project {
            if !proj.is_empty() {
                let _ = writeln!(out, "project = {}", escape_toml_str(proj));
            }
        }
        let _ = writeln!(out, "currency = {}", escape_toml_str(&env.currency));
        if !env.categories.is_empty() {
            let mut sorted = env.categories.clone();
            sorted.sort();
            sorted.dedup();
            let _ = writeln!(out, "categories = {}", format_inline_str_array(&sorted));
        }
        if env.match_all_outflows {
            out.push_str("match_all_outflows = true\n");
        }
        let _ = writeln!(out, "cadence = {}", format_budget_cadence_inline(&env.cadence));
        let _ = writeln!(out, "target = {}", escape_toml_str(&env.target.to_string()));
        if env.archived {
            out.push_str("archived = true\n");
            if let Some(ad) = env.archived_at {
                let _ = writeln!(out, "archived_at = {}", format_toml_date(ad));
            }
        }
        for rule in &env.auto_allocate_rules {
            out.push_str("\n[[envelope.auto_allocate_rules]]\n");
            let _ = writeln!(out, "from = {}", format_toml_date(rule.from));
            if let Some(target) = rule.target {
                let _ = writeln!(out, "target = {}", escape_toml_str(&target.to_string()));
            }
        }
    }

    out
}

/// Canonical deterministic TOML formatter for `budgets/allocations/YYYY.toml`:
/// - `[[allocation]]` sorted by `(date, id)`
pub fn format_budget_allocations_file(file: &BudgetAllocationsFile) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "schema_version = {}", file.schema_version);

    let mut allocations: Vec<&RawBudgetAllocation> = file.allocations.iter().collect();
    allocations.sort_by_key(|a| (a.date, a.id));

    for alloc in allocations {
        out.push('\n');
        out.push_str("[[allocation]]\n");
        let _ = writeln!(out, "id = {}", alloc.id);
        let _ = writeln!(out, "date = {}", format_toml_date(alloc.date));
        let _ = writeln!(out, "currency = {}", escape_toml_str(&alloc.currency));
        if let Some(from_id) = alloc.from_envelope {
            let _ = writeln!(out, "from_envelope = {from_id}");
        }
        if let Some(to_id) = alloc.to_envelope {
            let _ = writeln!(out, "to_envelope = {to_id}");
        }
        let _ = writeln!(out, "amount = {}", escape_toml_str(&alloc.amount.to_string()));
        if let Some(ref memo) = alloc.memo {
            if !memo.is_empty() {
                let _ = writeln!(out, "memo = {}", escape_toml_str(memo));
            }
        }
    }

    out
}

// ============================================================================
// Full Workspace Disk Loader (explicit manifest ONLY, parallel journal parsing)
// ============================================================================

/// Discover canonical monthly journal files (`journals/YYYY-MM.toml`) on disk.
/// Any file not strictly matching `YYYY-MM.toml` is ignored. Symlinked `journals/` is rejected.
pub fn discover_canonical_journals(workspace_root: &Path) -> WorkspaceResult<Vec<String>> {
    let journals_dir = workspace_root.join("journals");
    match fs::symlink_metadata(&journals_dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(WorkspaceError::UnsafePath {
                path: "journals".to_string(),
                reason: "symlinked `journals/` directory is forbidden".to_string(),
            });
        }
        Ok(meta) if !meta.is_dir() => return Ok(Vec::new()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&journals_dir, e)),
    }

    let rd = match fs::read_dir(&journals_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&journals_dir, e)),
    };

    let mut paths = Vec::new();
    for entry_res in rd {
        let entry = entry_res.map_err(|e| WorkspaceError::io(&journals_dir, e))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let rel = format!("journals/{name_str}");
        if parse_canonical_journal_month(&rel).is_none() {
            continue;
        }
        paths.push(rel);
    }
    paths.sort();
    Ok(paths)
}

/// Discover canonical annual price files (`prices/YYYY.toml`) on disk.
/// Any file not strictly matching `YYYY.toml` is ignored. Symlinked `prices/` is rejected.
pub fn discover_canonical_prices(workspace_root: &Path) -> WorkspaceResult<Vec<String>> {
    let prices_dir = workspace_root.join("prices");
    match fs::symlink_metadata(&prices_dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(WorkspaceError::UnsafePath {
                path: "prices".to_string(),
                reason: "symlinked `prices/` directory is forbidden".to_string(),
            });
        }
        Ok(meta) if !meta.is_dir() => return Ok(Vec::new()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&prices_dir, e)),
    }

    let rd = match fs::read_dir(&prices_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&prices_dir, e)),
    };

    let mut paths = Vec::new();
    for entry_res in rd {
        let entry = entry_res.map_err(|e| WorkspaceError::io(&prices_dir, e))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let rel = format!("prices/{name_str}");
        if parse_canonical_prices_year(&rel).is_none() {
            continue;
        }
        paths.push(rel);
    }
    paths.sort();
    Ok(paths)
}

/// Discover canonical annual budget allocation files (`budgets/allocations/YYYY.toml`) on disk.
/// Any file not strictly matching `YYYY.toml` is ignored. Symlinked `budgets/` or `budgets/allocations/` is rejected.
pub fn discover_canonical_budget_allocations(
    workspace_root: &Path,
) -> WorkspaceResult<Vec<String>> {
    discover_budget_years(
        workspace_root,
        "allocations",
        parse_canonical_budget_allocations_year,
    )
}
pub fn discover_canonical_budget_settlements(
    workspace_root: &Path,
) -> WorkspaceResult<Vec<String>> {
    discover_budget_years(
        workspace_root,
        "settlements",
        crate::schema::parse_canonical_budget_settlements_year,
    )
}
fn discover_budget_years(
    workspace_root: &Path,
    folder: &str,
    parse: fn(&str) -> Option<i32>,
) -> WorkspaceResult<Vec<String>> {
    let budgets_dir = workspace_root.join("budgets");
    match fs::symlink_metadata(&budgets_dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(WorkspaceError::UnsafePath {
                path: "budgets".to_string(),
                reason: "symlinked `budgets/` directory is forbidden".to_string(),
            });
        }
        Ok(meta) if !meta.is_dir() => return Ok(Vec::new()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&budgets_dir, e)),
    }

    let allocs_dir = budgets_dir.join(folder);
    match fs::symlink_metadata(&allocs_dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(WorkspaceError::UnsafePath {
                path: format!("budgets/{folder}"),
                reason: format!("symlinked budgets/{folder} directory is forbidden"),
            });
        }
        Ok(meta) if !meta.is_dir() => return Ok(Vec::new()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&allocs_dir, e)),
    }

    let rd = match fs::read_dir(&allocs_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(WorkspaceError::io(&allocs_dir, e)),
    };

    let mut paths = Vec::new();
    for entry_res in rd {
        let entry = entry_res.map_err(|e| WorkspaceError::io(&allocs_dir, e))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let rel = format!("budgets/{folder}/{name_str}");
        if parse(&rel).is_none() {
            continue;
        }
        paths.push(rel);
    }
    paths.sort();
    Ok(paths)
}

/// Read and parse a complete TOML workspace from disk.
/// Canonical monthly journals (`journals/YYYY-MM.toml`) and annual prices (`prices/YYYY.toml`)
/// are discovered automatically; any other file under `journals/` or `prices/` is ignored.
/// Symlinks escaping the workspace root are rejected.
/// Uses `rayon` to parse shard files in parallel for fast startup on large ledgers.
pub fn load_raw_workspace(workspace_root: &Path) -> WorkspaceResult<RawWorkspaceData> {
    load_workspace(workspace_root, None)
}

pub(crate) fn load_workspace(
    workspace_root: &Path,
    cache: Option<&cache::JournalCache<'_>>,
) -> WorkspaceResult<RawWorkspaceData> {
    let mut file_hashes = BTreeMap::new();

    // 1. workspace.toml (required, symlink-checked)
    let ws_path = resolve_contained_path(workspace_root, WORKSPACE_TOML, None)?;
    let ws_bytes = fs::read(&ws_path).map_err(|e| WorkspaceError::io(&ws_path, e))?;
    let ws_str = std::str::from_utf8(&ws_bytes).map_err(|e| WorkspaceError::TomlParse {
        file: WORKSPACE_TOML.to_string(),
        message: format!("invalid UTF-8: {e}"),
    })?;
    let config = parse_workspace_config(ws_str)?;
    file_hashes.insert(WORKSPACE_TOML.to_string(), sha256_bytes(&ws_bytes));

    // 2. accounts.toml (required, symlink-checked)
    let acc_path = resolve_contained_path(workspace_root, ACCOUNTS_TOML, None)?;
    let acc_bytes = fs::read(&acc_path).map_err(|e| WorkspaceError::io(&acc_path, e))?;
    let acc_str = std::str::from_utf8(&acc_bytes).map_err(|e| WorkspaceError::TomlParse {
        file: ACCOUNTS_TOML.to_string(),
        message: format!("invalid UTF-8: {e}"),
    })?;
    let accounts = parse_accounts_file(acc_str)?;
    file_hashes.insert(ACCOUNTS_TOML.to_string(), sha256_bytes(&acc_bytes));

    // 3. metadata/projects.toml (optional, symlink-checked)
    let proj_path = resolve_contained_path(workspace_root, PROJECTS_TOML, None)?;
    let (projects, legacy_project_names) = match fs::read(&proj_path) {
        Ok(bytes) => {
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: PROJECTS_TOML.to_string(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let parsed = parse_projects_with_legacy_names(s)?;
            file_hashes.insert(PROJECTS_TOML.to_string(), sha256_bytes(&bytes));
            parsed
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (ProjectsFile::default(), BTreeMap::new()),
        Err(e) => return Err(WorkspaceError::io(&proj_path, e)),
    };

    // 4. metadata/tags.toml (optional, symlink-checked)
    let tags_path = resolve_contained_path(workspace_root, TAGS_TOML, None)?;
    let tags = match fs::read(&tags_path) {
        Ok(bytes) => {
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: TAGS_TOML.to_string(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let parsed = parse_tags_file(s)?;
            file_hashes.insert(TAGS_TOML.to_string(), sha256_bytes(&bytes));
            parsed
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => TagsFile::default(),
        Err(e) => return Err(WorkspaceError::io(&tags_path, e)),
    };

    // 5. Canonical monthly journals (`journals/YYYY-MM.toml`, symlink-checked & parsed in parallel)
    let journal_paths = discover_canonical_journals(workspace_root)?;
    let journal_results: WorkspaceResult<Vec<(String, String, JournalFile)>> = journal_paths
        .par_iter()
        .map(|rel_path| {
            let abs = resolve_contained_path(workspace_root, rel_path, Some("journals/"))?;
            let bytes = fs::read(&abs).map_err(|e| WorkspaceError::io(&abs, e))?;
            let hash = sha256_bytes(&bytes);
            if let Some(journal) = cache.and_then(|c| c.read(&hash, bytes.len())) {
                return Ok((rel_path.clone(), hash, journal));
            }
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: rel_path.clone(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let jf = parse_journal_file(s, rel_path)?;
            if let Some(cache) = cache {
                cache.stage(&hash, bytes.len(), &jf);
            }
            Ok((rel_path.clone(), hash, jf))
        })
        .collect();

    let mut transactions = Vec::new();
    let mut balance_assertions = Vec::new();
    let mut dirty_journals = BTreeSet::new();
    let mut misplaced_entity_files = BTreeMap::new();
    for (rel_path, hash, mut jf) in journal_results? {
        file_hashes.insert(rel_path.clone(), hash);
        for tx in &mut jf.transactions {
            if let Some(project) = &mut tx.project {
                if let Some(name) = legacy_project_names.get(project.as_str()) {
                    if *project != *name {
                        project.clone_from(name);
                        dirty_journals.insert(rel_path.clone());
                    }
                }
            }
            let expected = journal_rel_path_for_date(tx.date);
            if expected != rel_path {
                dirty_journals.insert(rel_path.clone());
                dirty_journals.insert(expected);
                misplaced_entity_files.insert(tx.id, rel_path.clone());
            }
        }
        for ba in &jf.balances {
            let expected = journal_rel_path_for_date(ba.date);
            if expected != rel_path {
                dirty_journals.insert(rel_path.clone());
                dirty_journals.insert(expected);
                misplaced_entity_files.insert(ba.id, rel_path.clone());
            }
        }
        transactions.append(&mut jf.transactions);
        balance_assertions.append(&mut jf.balances);
    }

    // Automatic relocation and migrations must use the original records.
    if cache.is_some() && !dirty_journals.is_empty() {
        return load_raw_workspace(workspace_root);
    }

    // 6. Canonical annual prices (`prices/YYYY.toml`, symlink-checked & parsed in parallel)
    let price_paths = discover_canonical_prices(workspace_root)?;
    let price_results: WorkspaceResult<Vec<(String, String, PricesFile)>> = price_paths
        .par_iter()
        .map(|rel_path| {
            let abs = resolve_contained_path(workspace_root, rel_path, Some("prices/"))?;
            let bytes = fs::read(&abs).map_err(|e| WorkspaceError::io(&abs, e))?;
            let hash = sha256_bytes(&bytes);
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: rel_path.clone(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let pf = parse_prices_file(s, rel_path)?;
            Ok((rel_path.clone(), hash, pf))
        })
        .collect();

    let mut fx_rates = Vec::new();
    let mut dirty_prices = BTreeSet::new();
    let mut misplaced_price_files = BTreeMap::new();
    for (rel_path, hash, mut pf) in price_results? {
        file_hashes.insert(rel_path.clone(), hash);
        for p in &pf.prices {
            let expected = prices_rel_path_for_date(p.date);
            if expected != rel_path {
                dirty_prices.insert(rel_path.clone());
                dirty_prices.insert(expected);
                misplaced_price_files.insert(p.date, rel_path.clone());
            }
        }
        fx_rates.append(&mut pf.prices);
    }

    // 7. budgets/envelopes.toml (optional, symlink-checked)
    let env_path = resolve_contained_path(workspace_root, BUDGET_ENVELOPES_TOML, None)?;
    let envelopes_file = match fs::read(&env_path) {
        Ok(bytes) => {
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: BUDGET_ENVELOPES_TOML.to_string(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let parsed = parse_budget_envelopes_file(s)?;
            file_hashes.insert(BUDGET_ENVELOPES_TOML.to_string(), sha256_bytes(&bytes));
            parsed
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => BudgetEnvelopesFile::default(),
        Err(e) => return Err(WorkspaceError::io(&env_path, e)),
    };

    // 8. Canonical annual budget allocations (`budgets/allocations/YYYY.toml`, symlink-checked & parsed in parallel)
    let alloc_paths = discover_canonical_budget_allocations(workspace_root)?;
    let alloc_results: WorkspaceResult<Vec<(String, String, BudgetAllocationsFile)>> = alloc_paths
        .par_iter()
        .map(|rel_path| {
            let abs =
                resolve_contained_path(workspace_root, rel_path, Some("budgets/allocations/"))?;
            let bytes = fs::read(&abs).map_err(|e| WorkspaceError::io(&abs, e))?;
            let hash = sha256_bytes(&bytes);
            let s = std::str::from_utf8(&bytes).map_err(|e| WorkspaceError::TomlParse {
                file: rel_path.clone(),
                message: format!("invalid UTF-8: {e}"),
            })?;
            let af = parse_budget_allocations_file(s, rel_path)?;
            Ok((rel_path.clone(), hash, af))
        })
        .collect();

    let mut budget_allocations = Vec::new();
    let mut dirty_budget_allocations = BTreeSet::new();
    let mut misplaced_allocation_files = BTreeMap::new();
    for (rel_path, hash, mut af) in alloc_results? {
        file_hashes.insert(rel_path.clone(), hash);
        for alloc in &af.allocations {
            let expected = budget_allocations_rel_path_for_date(alloc.date);
            if expected != rel_path {
                dirty_budget_allocations.insert(rel_path.clone());
                dirty_budget_allocations.insert(expected);
                misplaced_allocation_files.insert(alloc.id, rel_path.clone());
            }
        }
        budget_allocations.append(&mut af.allocations);
    }

    let mut budget_resolutions = Vec::new();
    let mut dirty_budget_settlements = BTreeSet::new();
    for rel in discover_canonical_budget_settlements(workspace_root)? {
        let path = resolve_contained_path(workspace_root, &rel, Some("budgets/settlements/"))?;
        let bytes = fs::read(&path).map_err(|e| WorkspaceError::io(&path, e))?;
        file_hashes.insert(rel.clone(), sha256_bytes(&bytes));
        for record in parse_budget_settlements_file(&bytes, &rel)? {
            let dest = crate::schema::budget_settlements_rel_path_for_date(record.date);
            if dest != rel {
                dirty_budget_settlements.insert(rel.clone());
                dirty_budget_settlements.insert(dest);
            }
            budget_resolutions.push(record);
        }
    }
    Ok(RawWorkspaceData {
        config,
        data: LedgerData {
            accounts: accounts.accounts,
            projects: projects.projects,
            tags: tags.tags,
            transactions,
            balance_assertions,
            fx_rates,
            budget_start_date: envelopes_file.start_date,
            budget_project_caps: envelopes_file.project_caps,
            budget_envelopes: envelopes_file.envelopes,
            budget_allocations,
            budget_resolutions,
        },
        file_hashes,
        rewrite_projects: !legacy_project_names.is_empty(),
        dirty_journals,
        dirty_prices,
        dirty_budget_allocations,
        dirty_budget_settlements,
        misplaced_entity_files,
        misplaced_price_files,
        misplaced_allocation_files,
    })
}

/// Compute SHA-256 hashes of all currently managed files on disk (used by Watcher self-write filter).
pub fn compute_managed_file_hashes(
    workspace_root: &Path,
) -> WorkspaceResult<BTreeMap<String, String>> {
    let mut hashes = BTreeMap::new();

    let ws_path = resolve_contained_path(workspace_root, WORKSPACE_TOML, None)?;
    let ws_bytes = fs::read(&ws_path).map_err(|e| WorkspaceError::io(&ws_path, e))?;
    let ws_str = std::str::from_utf8(&ws_bytes).map_err(|e| WorkspaceError::TomlParse {
        file: WORKSPACE_TOML.to_string(),
        message: format!("invalid UTF-8: {e}"),
    })?;
    let _config = parse_workspace_config(ws_str)?;
    hashes.insert(WORKSPACE_TOML.to_string(), sha256_bytes(&ws_bytes));

    for opt_rel in [ACCOUNTS_TOML, PROJECTS_TOML, TAGS_TOML, BUDGET_ENVELOPES_TOML] {
        let p = resolve_contained_path(workspace_root, opt_rel, None)?;
        if let Some(h) = crate::atomic::sha256_file(&p)? {
            hashes.insert(opt_rel.to_string(), h);
        }
    }

    for rel in discover_canonical_journals(workspace_root)? {
        let p = resolve_contained_path(workspace_root, &rel, Some("journals/"))?;
        if let Some(h) = crate::atomic::sha256_file(&p)? {
            hashes.insert(rel, h);
        }
    }
    for rel in discover_canonical_prices(workspace_root)? {
        let p = resolve_contained_path(workspace_root, &rel, Some("prices/"))?;
        if let Some(h) = crate::atomic::sha256_file(&p)? {
            hashes.insert(rel, h);
        }
    }
    for rel in discover_canonical_budget_settlements(workspace_root)? {
        let p = resolve_contained_path(workspace_root, &rel, Some("budgets/settlements/"))?;
        if let Some(h) = crate::atomic::sha256_file(&p)? {
            hashes.insert(rel, h);
        }
    }

    for rel in discover_canonical_budget_allocations(workspace_root)? {
        let p = resolve_contained_path(workspace_root, &rel, Some("budgets/allocations/"))?;
        if let Some(h) = crate::atomic::sha256_file(&p)? {
            hashes.insert(rel, h);
        }
    }

    Ok(hashes)
}

use crate::schema::{
    budget_settlements_rel_path_for_date, BudgetSettlementsFile, SettlementRecord,
};
use ledger_core::budget::RawBudgetResolution;
pub fn parse_budget_settlements_file(
    bytes: &[u8],
    rel: &str,
) -> WorkspaceResult<Vec<RawBudgetResolution>> {
    let invalid = |message: String| WorkspaceError::SchemaValidation {
        file: rel.into(),
        message,
    };
    let s = std::str::from_utf8(bytes).map_err(|e| invalid(e.to_string()))?;
    let file: BudgetSettlementsFile = toml::from_str(s).map_err(|e| invalid(e.to_string()))?;
    if file.schema_version != CURRENT_SCHEMA_VERSION {
        return Err(invalid("invalid schema_version".into()));
    }
    let mut rows = vec![];
    for r in file.resolution {
        rows.push(RawBudgetResolution {
            id: r.id,
            transaction_id: r.transaction_id,
            source_hash: r.source_hash,
            date: r
                .date
                .to_string()
                .parse()
                .map_err(|_| invalid("invalid date".into()))?,
            parts: r.part.into_iter().map(Into::into).collect(),
        });
    }
    ledger_core::budget::validate_resolutions(&rows).map_err(invalid)?;
    Ok(rows)
}
pub fn format_budget_settlements_file(
    records: &[RawBudgetResolution],
    rel: &str,
) -> WorkspaceResult<Vec<u8>> {
    let mut rows: Vec<_> = records
        .iter()
        .filter(|r| budget_settlements_rel_path_for_date(r.date) == rel)
        .collect();
    rows.sort_by_key(|r| (r.date, r.id));
    let resolution = rows
        .into_iter()
        .map(|r| SettlementRecord {
            id: r.id,
            transaction_id: r.transaction_id,
            source_hash: r.source_hash.clone(),
            date: r
                .date
                .to_string()
                .parse::<toml::value::Datetime>()
                .expect("validated ISO date")
                .date
                .unwrap(),
            part: r.parts.iter().cloned().map(Into::into).collect(),
        })
        .collect();
    toml::to_string_pretty(&BudgetSettlementsFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        resolution,
    })
    .map(String::into_bytes)
    .map_err(|e| WorkspaceError::ValidationFailed(e.to_string()))
}
