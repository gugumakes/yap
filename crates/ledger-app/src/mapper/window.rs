//! A single filtered chronological sequence backs every part of a window.
use super::{archive_index, ordered_rows, parse_year_month, RegisterView};
use crate::dto::{
    validate_safe_int, RegisterMonthWindow, RegisterWindowRequest, RegisterWindowResponse,
};
use crate::AppError;
use chrono::{Datelike, NaiveDate};
use ledger_core::Ledger;
use std::collections::HashSet;

const MAX_ROWS: u32 = 600;
const MAX_MONTHS: usize = 3;

fn validate(req: &RegisterWindowRequest) -> Result<Vec<(NaiveDate, NaiveDate)>, AppError> {
    use AppError::InvalidRequest;
    if let Some(id) = req.selected_id {
        validate_safe_int(id, "selectedId").map_err(InvalidRequest)?;
        if id == 0 {
            return Err(InvalidRequest("selectedId must be positive".into()));
        }
    }
    if req.expanded_months.len() > MAX_MONTHS {
        return Err(InvalidRequest(format!(
            "at most {MAX_MONTHS} expanded months"
        )));
    }
    let mut remaining = MAX_ROWS;
    let mut reserve = |limit| {
        remaining = remaining
            .checked_sub(limit)
            .ok_or_else(|| InvalidRequest(format!("combined limit exceeds {MAX_ROWS} rows")))?;
        Ok::<_, AppError>(())
    };
    reserve(req.limit)?;
    let mut seen = HashSet::new();
    req.expanded_months
        .iter()
        .map(|range| {
            let month = &range.year_month;
            if range.limit == 0 || !seen.insert(month) {
                return Err(InvalidRequest(
                    "months must be distinct with positive limits".into(),
                ));
            }
            reserve(range.limit)?;
            if month.len() != 7 {
                return Err(InvalidRequest("expected YYYY-MM".into()));
            }
            let (from, to) = parse_year_month(month).map_err(InvalidRequest)?;
            if from.year() < 1 || from.format("%Y-%m").to_string() != *month {
                return Err(InvalidRequest("expected YYYY-MM".into()));
            }
            Ok((from, to))
        })
        .collect()
}

// Preserve an arbitrary viewport offset until its first row is deleted.
fn clamped_offset(offset: u32, limit: u32, len: usize) -> u32 {
    if limit == 0 {
        0
    } else if offset as usize >= len {
        (len as u32).saturating_sub(1) / limit * limit
    } else {
        offset
    }
}

pub fn read_register_window(
    ledger: &Ledger,
    snapshot_version: u64,
    req: &RegisterWindowRequest,
) -> Result<RegisterWindowResponse, AppError> {
    let bounds = validate(req)?;
    validate_safe_int(snapshot_version, "snapshotVersion").map_err(AppError::Query)?;
    let rows = ordered_rows(ledger, &req.filter);
    let view = RegisterView {
        ledger,
        snapshot_version,
        filter: &req.filter,
        direction: req.sort_direction,
    };
    let offset = clamped_offset(req.offset, req.limit, rows.len());
    let (flat, selected) = view
        .page(
            &rows,
            offset,
            req.limit,
            req.selected_id,
            req.include_account_stats,
        )
        .map_err(AppError::Query)?;
    let archive_index = req
        .include_archive_index
        .then(|| archive_index(snapshot_version, req.sort_direction, rows.iter().copied()));
    let mut months = Vec::with_capacity(bounds.len());
    for (range, (from, to)) in req.expanded_months.iter().zip(bounds) {
        // Month-local balances match a date-clipped query. The predicates and
        // ordering have already been applied, so only traverse this month.
        let start = rows.partition_point(|row| row.date() < from);
        let end = rows.partition_point(|row| row.date() <= to);
        let slice = &rows[start..end];
        let offset = clamped_offset(range.offset, range.limit, slice.len());
        let (page, _) = view
            .page(slice, offset, range.limit, None, false)
            .map_err(AppError::Query)?;
        months.push(RegisterMonthWindow {
            year_month: range.year_month.clone(),
            page,
        });
    }
    Ok(RegisterWindowResponse {
        snapshot_version,
        total_count: flat.total_count,
        offset,
        rows: flat.rows,
        final_balance: flat.final_balance,
        selected,
        archive_index,
        months,
        account_stats: flat.account_stats,
    })
}
