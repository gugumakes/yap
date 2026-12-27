//! Typed in-process `Register` NSH module (`import { Register } from 'yap-native'`).
//!
//! Calls `ledger_app::WorkspaceHost` directly without `dispatch_sync` or JSON
//! text serialization. Enforces strict JS safe-integer bounds (`<= 2^53 - 1`),
//! exact decimal strings, strict unknown-field rejection on inputs, and exact
//! `undefined` vs `null` vs empty-array vs zero semantics.
//!
//! SDK 0.11.1 adaptations documented here:
//! - `nsh-core 0.11.1`'s built-in `JsValue` for `u64`/`i64` checks 64-bit float
//!   range (`< 2^64`) rather than `JS_MAX_SAFE_INTEGER` (`2^53 - 1`) and
//!   silently rounds on `to_js`. `SafeU64` and `SafeI64` enforce exact safe
//!   integer bounds in both directions.
//! - `nsh-core 0.11.1`'s derived `object_field(..., nullable = false)` treats
//!   `null` identically to `undefined` on non-`Option` fields with defaults.
//!   Input structs with defaulted non-nullable fields (`RegisterFilterInput`)
//!   implement `JsValue` explicitly so omitted/`undefined` applies defaults
//!   while `null` is rejected and unknown own enumerable keys are rejected.
//! - `nsh-core 0.11.1`'s `Option<T>::ts_type` always appends `| null` even with
//!   `#[prop(skip_none)]`, and `#[prop(ts = "...")]` skips declaring referenced
//!   named types in `TsTypes`. Output structs with `skip_none` named fields
//!   (`RegisterRow`, `RegisterPageResponse`) implement `JsValue` explicitly so
//!   omitted keys are absent at runtime AND typed as `field?: T` without `| null`.

use ledger_app::{
    dto::{
        BalanceAssertionResult, CurrencyAmountDto, JS_MAX_SAFE_INTEGER, RawPosting, RawTransaction,
        RegisterAccountStatsDto, RegisterCurrencyStatsDto, RegisterDayDto, RegisterFilter,
        RegisterMonthNetDto, RegisterPageRequestDto, RegisterPageResponseDto, RegisterPayeeDto,
        RegisterRowDto, RegisterRowKindDto, SortDirectionDto, TagFilterScope, TxKindDto,
        TxStatusDto, validate_safe_int,
    },
    mapper::{format_iso_date, parse_iso_date},
};
use nsh_core::{
    element::{JsHost, JsIn, JsKind, JsOwned, PropError, TsTypes},
    prelude::{JsObject, JsValue, PropEnum, System, module},
};

/// Non-negative integer strictly bounded by `JS_MAX_SAFE_INTEGER` (`2^53 - 1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SafeU64(pub u64);

impl SafeU64 {
    pub fn new(value: u64, field: &str) -> Result<Self, String> {
        validate_safe_int(value, field).map(Self)
    }
}

impl JsValue for SafeU64 {
    fn ts_type(_types: &mut TsTypes) -> String {
        "number".into()
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        let n = value
            .as_number()
            .ok_or_else(|| value.expected("a safe non-negative integer"))?;
        if !n.is_finite() || n.fract() != 0.0 || n < 0.0 || n > JS_MAX_SAFE_INTEGER as f64 {
            return Err(value.expected(&format!(
                "a safe non-negative integer (0..={JS_MAX_SAFE_INTEGER})"
            )));
        }
        let v = n as u64;
        validate_safe_int(v, "integer").map_err(PropError)?;
        Ok(Self(v))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        validate_safe_int(self.0, "integer").map_err(PropError)?;
        Ok(JsOwned::new(host, host.new_number(self.0 as f64)))
    }
}

/// Signed integer strictly bounded by `[-JS_MAX_SAFE_INTEGER, +JS_MAX_SAFE_INTEGER]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SafeI64(pub i64);

impl SafeI64 {
    pub fn new(value: i64, field: &str) -> Result<Self, String> {
        if value.unsigned_abs() > JS_MAX_SAFE_INTEGER {
            return Err(format!(
                "{field} value {value} exceeds JS safe integer bound {JS_MAX_SAFE_INTEGER}"
            ));
        }
        Ok(Self(value))
    }
}

impl JsValue for SafeI64 {
    fn ts_type(_types: &mut TsTypes) -> String {
        "number".into()
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        let n = value
            .as_number()
            .ok_or_else(|| value.expected("a safe integer"))?;
        let bound = JS_MAX_SAFE_INTEGER as f64;
        if !n.is_finite() || n.fract() != 0.0 || n < -bound || n > bound {
            return Err(value.expected(&format!(
                "a safe integer (-{JS_MAX_SAFE_INTEGER}..={JS_MAX_SAFE_INTEGER})"
            )));
        }
        let v = n as i64;
        Self::new(v, "integer").map_err(PropError)
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        Self::new(self.0, "integer").map_err(PropError)?;
        Ok(JsOwned::new(host, host.new_number(self.0 as f64)))
    }
}

pub(crate) fn reject_unknown_keys(value: JsIn<'_>, allowed: &[&str]) -> Result<(), PropError> {
    for key in value.keys()? {
        if !allowed.contains(&key.as_str()) {
            return Err(PropError(format!("unknown field `{key}`")));
        }
    }
    Ok(())
}

/// Reads a nullable optional field (`undefined` or `null` -> `None`).
pub(crate) fn read_nullable_field<T: JsValue>(
    value: JsIn<'_>,
    key: &str,
) -> Result<Option<T>, PropError> {
    let owned = value.field(key)?;
    let v = owned.get();
    if v.is_nullish() {
        Ok(None)
    } else {
        T::from_js(v)
            .map(Some)
            .map_err(|e| PropError(format!("`{key}`: {e}")))
    }
}

/// Reads an optional non-nullable field: `undefined` uses `default()`, while `null` is rejected.
pub(crate) fn read_defaulted_non_null_field<T: JsValue>(
    value: JsIn<'_>,
    key: &str,
    default: impl FnOnce() -> T,
) -> Result<T, PropError> {
    let owned = value.field(key)?;
    let v = owned.get();
    if v.kind() == JsKind::Undefined {
        Ok(default())
    } else {
        T::from_js(v).map_err(|e| PropError(format!("`{key}`: {e}")))
    }
}

/// Reads a required non-nullable field (`undefined` -> missing; `null` -> rejected by `T::from_js`).
#[allow(dead_code)]
pub(crate) fn read_required_field<T: JsValue>(value: JsIn<'_>, key: &str) -> Result<T, PropError> {
    let owned = value.field(key)?;
    let v = owned.get();
    if v.kind() == JsKind::Undefined {
        return Err(PropError(format!("`{key}` is missing")));
    }
    T::from_js(v).map_err(|e| PropError(format!("`{key}`: {e}")))
}

/// Sort direction for register queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum RegisterSortDirection {
    Desc,
    Asc,
}

impl From<RegisterSortDirection> for SortDirectionDto {
    fn from(value: RegisterSortDirection) -> Self {
        match value {
            RegisterSortDirection::Desc => Self::Desc,
            RegisterSortDirection::Asc => Self::Asc,
        }
    }
}

/// Scope controlling how `RegisterFilterInput.tag` matches transaction vs posting tags.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum RegisterTagFilterScope {
    #[default]
    Effective,
    Transaction,
    Posting,
}

impl From<RegisterTagFilterScope> for TagFilterScope {
    fn from(value: RegisterTagFilterScope) -> Self {
        match value {
            RegisterTagFilterScope::Effective => Self::Effective,
            RegisterTagFilterScope::Transaction => Self::Transaction,
            RegisterTagFilterScope::Posting => Self::Posting,
        }
    }
}

/// Transaction balancing mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum RegisterTxKind {
    Standard,
    Exchange,
}

impl From<RegisterTxKind> for TxKindDto {
    fn from(value: RegisterTxKind) -> Self {
        match value {
            RegisterTxKind::Standard => Self::Standard,
            RegisterTxKind::Exchange => Self::Exchange,
        }
    }
}

impl From<TxKindDto> for RegisterTxKind {
    fn from(value: TxKindDto) -> Self {
        match value {
            TxKindDto::Standard => Self::Standard,
            TxKindDto::Exchange => Self::Exchange,
        }
    }
}

/// Clearing status of a transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum RegisterTxStatus {
    Cleared,
    Pending,
}

impl From<RegisterTxStatus> for TxStatusDto {
    fn from(value: RegisterTxStatus) -> Self {
        match value {
            RegisterTxStatus::Cleared => Self::Cleared,
            RegisterTxStatus::Pending => Self::Pending,
        }
    }
}

impl From<TxStatusDto> for RegisterTxStatus {
    fn from(value: TxStatusDto) -> Self {
        match value {
            TxStatusDto::Cleared => Self::Cleared,
            TxStatusDto::Pending => Self::Pending,
        }
    }
}

/// Discriminator for rows returned by register queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
pub enum RegisterRowKind {
    Transaction,
    Balance,
}

impl From<RegisterRowKindDto> for RegisterRowKind {
    fn from(value: RegisterRowKindDto) -> Self {
        match value {
            RegisterRowKindDto::Transaction => Self::Transaction,
            RegisterRowKindDto::Balance => Self::Balance,
        }
    }
}

/// Multi-dimensional filter criteria for typed register queries.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RegisterFilterInput {
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub account_prefix: Option<String>,
    pub project: Option<String>,
    pub tag: Option<String>,
    pub tag_scope: RegisterTagFilterScope,
    pub payee: Option<String>,
    pub link: Option<String>,
    pub status: Option<RegisterTxStatus>,
    pub kind: Option<RegisterTxKind>,
    pub search: Option<String>,
    pub tx_ids: Option<Vec<SafeU64>>,
}

const FILTER_KEYS: &[&str] = &[
    "dateFrom",
    "dateTo",
    "accountPrefix",
    "project",
    "tag",
    "tagScope",
    "payee",
    "link",
    "status",
    "kind",
    "search",
    "txIds",
];

impl JsValue for RegisterFilterInput {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("RegisterFilterInput", |types| {
                let tag_scope = RegisterTagFilterScope::ts_type(types);
                let status = RegisterTxStatus::ts_type(types);
                let kind = RegisterTxKind::ts_type(types);
                format!(
                    "/** Multi-dimensional filter criteria for typed register queries. */\n\
                     export interface RegisterFilterInput {{\n\
                     \x20 dateFrom?: string | null;\n\
                     \x20 dateTo?: string | null;\n\
                     \x20 accountPrefix?: string | null;\n\
                     \x20 project?: string | null;\n\
                     \x20 tag?: string | null;\n\
                     \x20 tagScope?: {tag_scope};\n\
                     \x20 payee?: string | null;\n\
                     \x20 link?: string | null;\n\
                     \x20 status?: {status} | null;\n\
                     \x20 kind?: {kind} | null;\n\
                     \x20 search?: string | null;\n\
                     \x20 txIds?: number[] | null;\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        if value.kind() != JsKind::Object {
            return Err(value.expected("an object"));
        }
        reject_unknown_keys(value, FILTER_KEYS)?;
        Ok(Self {
            date_from: read_nullable_field(value, "dateFrom")?,
            date_to: read_nullable_field(value, "dateTo")?,
            account_prefix: read_nullable_field(value, "accountPrefix")?,
            project: read_nullable_field(value, "project")?,
            tag: read_nullable_field(value, "tag")?,
            tag_scope: read_defaulted_non_null_field(
                value,
                "tagScope",
                RegisterTagFilterScope::default,
            )?,
            payee: read_nullable_field(value, "payee")?,
            link: read_nullable_field(value, "link")?,
            status: read_nullable_field(value, "status")?,
            kind: read_nullable_field(value, "kind")?,
            search: read_nullable_field(value, "search")?,
            tx_ids: read_nullable_field(value, "txIds")?,
        })
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "dateFrom", self.date_from.to_js(host)?.into_raw())?;
        host.set_field(obj, "dateTo", self.date_to.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "accountPrefix",
            self.account_prefix.to_js(host)?.into_raw(),
        )?;
        host.set_field(obj, "project", self.project.to_js(host)?.into_raw())?;
        host.set_field(obj, "tag", self.tag.to_js(host)?.into_raw())?;
        host.set_field(obj, "tagScope", self.tag_scope.to_js(host)?.into_raw())?;
        host.set_field(obj, "payee", self.payee.to_js(host)?.into_raw())?;
        host.set_field(obj, "link", self.link.to_js(host)?.into_raw())?;
        host.set_field(obj, "status", self.status.to_js(host)?.into_raw())?;
        host.set_field(obj, "kind", self.kind.to_js(host)?.into_raw())?;
        host.set_field(obj, "search", self.search.to_js(host)?.into_raw())?;
        if let Some(ids) = &self.tx_ids {
            host.set_field(obj, "txIds", ids.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

impl RegisterFilterInput {
    pub(crate) fn into_core(self) -> Result<RegisterFilter, String> {
        let parse_strict = |raw: Option<String>, field: &str| {
            raw.map(|s| {
                let parsed = parse_iso_date(&s, field)?;
                // Match `chrono::NaiveDate`'s strict YYYY-MM-DD wire format.
                if s.len() != 10 || format_iso_date(parsed) != s {
                    return Err(format!("invalid {field} date '{s}': expected YYYY-MM-DD"));
                }
                Ok(parsed)
            })
            .transpose()
        };
        let tx_ids = match self.tx_ids {
            None => None,
            Some(ids) => {
                let mut out = Vec::with_capacity(ids.len());
                for SafeU64(id) in ids {
                    validate_safe_int(id, "txIds")?;
                    out.push(id.try_into().map_err(|e: _| format!("{e}"))?);
                }
                Some(out)
            }
        };
        Ok(RegisterFilter {
            date_from: parse_strict(self.date_from, "dateFrom")?,
            date_to: parse_strict(self.date_to, "dateTo")?,
            account_prefix: self.account_prefix,
            project: self.project,
            tag: self.tag,
            tag_scope: self.tag_scope.into(),
            payee: self.payee,
            link: self.link,
            status: self.status.map(Into::into),
            kind: self.kind.map(Into::into),
            search: self.search,
            tx_ids,
        })
    }
}

/// Request payload for `Register.queryRegister`.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
#[prop(exact)]
pub struct RegisterPageRequestInput {
    pub filter: RegisterFilterInput,
    pub offset: u32,
    pub limit: u32,
    pub sort_direction: RegisterSortDirection,
}

impl RegisterPageRequestInput {
    fn into_dto(self) -> Result<RegisterPageRequestDto, String> {
        Ok(RegisterPageRequestDto {
            filter: self.filter.into_core()?,
            offset: self.offset,
            limit: self.limit,
            sort_direction: self.sort_direction.into(),
        })
    }
}

/// Exact decimal currency amount carried strictly as a string.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterCurrencyAmount {
    pub currency: String,
    pub amount: String,
}

impl From<CurrencyAmountDto> for RegisterCurrencyAmount {
    fn from(dto: CurrencyAmountDto) -> Self {
        Self {
            currency: dto.currency,
            amount: dto.amount.0,
        }
    }
}

/// Posting leg inside a register transaction.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterPosting {
    pub account: String,
    pub amount: String,
    pub currency: String,
    #[prop(nullable)]
    pub payee: Option<String>,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    #[prop(nullable)]
    pub memo: Option<String>,
    pub auto_trading: bool,
}

impl From<RawPosting> for RegisterPosting {
    fn from(p: RawPosting) -> Self {
        Self {
            account: p.account,
            amount: p.amount.to_wire().0,
            currency: p.currency,
            payee: p.payee,
            tags: p.tags,
            links: p.links,
            memo: p.memo,
            auto_trading: p.auto_trading,
        }
    }
}

/// Transaction record inside a register row.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterTransaction {
    pub id: SafeU64,
    pub date: String,
    pub kind: RegisterTxKind,
    pub status: RegisterTxStatus,
    #[prop(skip_none)]
    pub seq: Option<SafeI64>,
    #[prop(nullable)]
    pub project: Option<String>,
    pub tags: Vec<String>,
    pub memo: String,
    pub postings: Vec<RegisterPosting>,
}

impl TryFrom<RawTransaction> for RegisterTransaction {
    type Error = String;

    fn try_from(tx: RawTransaction) -> Result<Self, Self::Error> {
        let id = SafeU64::new(tx.id.into(), "transaction.id")?;
        let seq = tx
            .seq
            .map(|value| SafeI64::new(value, "transaction.seq"))
            .transpose()?;
        Ok(Self {
            id,
            date: format_iso_date(tx.date),
            kind: tx.kind.into(),
            status: tx.status.into(),
            seq,
            project: tx.project,
            tags: tx.tags,
            memo: tx.memo,
            postings: tx.postings.into_iter().map(Into::into).collect(),
        })
    }
}

/// End-of-day balance assertion result inside a register row.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterBalanceAssertion {
    pub id: SafeU64,
    pub date: String,
    pub account: String,
    pub currency: String,
    pub expected: String,
    pub actual: String,
    pub difference: String,
    pub passed: bool,
}

impl TryFrom<BalanceAssertionResult> for RegisterBalanceAssertion {
    type Error = String;

    fn try_from(ba: BalanceAssertionResult) -> Result<Self, Self::Error> {
        Ok(Self {
            id: SafeU64::new(ba.id.into(), "balanceAssertion.id")?,
            date: format_iso_date(ba.date),
            account: ba.account_name,
            currency: ba.currency_code,
            expected: ba.expected.to_wire().0,
            actual: ba.actual.to_wire().0,
            difference: ba.difference.to_wire().0,
            passed: ba.passed,
        })
    }
}

/// A single transaction or balance-assertion row in a register page or window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisterRow {
    pub kind: RegisterRowKind,
    pub transaction: Option<RegisterTransaction>,
    pub balance_assertion: Option<RegisterBalanceAssertion>,
    pub running_balance: Option<Vec<RegisterCurrencyAmount>>,
    pub matched_posting_indices: Option<Vec<u32>>,
    pub matched_net: Option<Vec<RegisterCurrencyAmount>>,
}

impl TryFrom<RegisterRowDto> for RegisterRow {
    type Error = String;

    fn try_from(dto: RegisterRowDto) -> Result<Self, Self::Error> {
        Ok(Self {
            kind: dto.kind.into(),
            transaction: dto.transaction.map(TryInto::try_into).transpose()?,
            balance_assertion: dto.balance_assertion.map(TryInto::try_into).transpose()?,
            running_balance: dto
                .running_balance
                .map(|items| items.into_iter().map(Into::into).collect()),
            matched_posting_indices: (!dto.matched_posting_indices.is_empty())
                .then_some(dto.matched_posting_indices),
            matched_net: (!dto.matched_net.is_empty())
                .then(|| dto.matched_net.into_iter().map(Into::into).collect()),
        })
    }
}

impl JsValue for RegisterRow {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("RegisterRow", |types| {
                let kind = RegisterRowKind::ts_type(types);
                let tx = RegisterTransaction::ts_type(types);
                let ba = RegisterBalanceAssertion::ts_type(types);
                let amt = RegisterCurrencyAmount::ts_type(types);
                format!(
                    "/** A single transaction or balance-assertion row in a register page or window. */\n\
                     export interface RegisterRow {{\n\
                     \x20 kind: {kind};\n\
                     \x20 transaction: {tx} | null;\n\
                     \x20 balanceAssertion: {ba} | null;\n\
                     \x20 runningBalance?: {amt}[];\n\
                     \x20 matchedPostingIndices?: number[];\n\
                     \x20 matchedNet?: {amt}[];\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("RegisterRow is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(obj, "kind", self.kind.to_js(host)?.into_raw())?;
        host.set_field(obj, "transaction", self.transaction.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "balanceAssertion",
            self.balance_assertion.to_js(host)?.into_raw(),
        )?;
        if let Some(ref running) = self.running_balance {
            host.set_field(obj, "runningBalance", running.to_js(host)?.into_raw())?;
        }
        if let Some(ref indices) = self.matched_posting_indices {
            host.set_field(
                obj,
                "matchedPostingIndices",
                indices.to_js(host)?.into_raw(),
            )?;
        }
        if let Some(ref net) = self.matched_net {
            host.set_field(obj, "matchedNet", net.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

/// Monthly net total in exact decimal string representation.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterMonthNet {
    pub month: String,
    pub net: String,
}

impl From<RegisterMonthNetDto> for RegisterMonthNet {
    fn from(dto: RegisterMonthNetDto) -> Self {
        Self {
            month: dto.month,
            net: dto.net.0,
        }
    }
}

/// Chronological end-of-day balance point for an account filter.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterDayStats {
    pub date: String,
    pub balance: String,
    #[prop(skip_none, ts = "boolean")]
    pub assertion_passed: Option<bool>,
    #[prop(skip_none, ts = "boolean")]
    pub assertion_only: Option<bool>,
}

impl From<RegisterDayDto> for RegisterDayStats {
    fn from(dto: RegisterDayDto) -> Self {
        Self {
            date: dto.date,
            balance: dto.balance.0,
            assertion_passed: dto.assertion_passed,
            assertion_only: dto.assertion_only.then_some(true),
        }
    }
}

/// Ranked payee summary for an account filter.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterPayeeStats {
    pub payee: String,
    pub amount: String,
    pub count: u32,
}

impl From<RegisterPayeeDto> for RegisterPayeeStats {
    fn from(dto: RegisterPayeeDto) -> Self {
        Self {
            payee: dto.payee,
            amount: dto.amount.0,
            count: dto.count,
        }
    }
}

/// Full-period per-currency statistics for an account filter.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterCurrencyStats {
    pub currency: String,
    pub posting_count: u32,
    pub net: String,
    pub inflow: String,
    pub outflow: String,
    pub refund: String,
    pub months: Vec<RegisterMonthNet>,
    pub monthly_average: String,
    pub eod: Vec<RegisterDayStats>,
    pub top_payees: Vec<RegisterPayeeStats>,
}

impl From<RegisterCurrencyStatsDto> for RegisterCurrencyStats {
    fn from(dto: RegisterCurrencyStatsDto) -> Self {
        Self {
            currency: dto.currency,
            posting_count: dto.posting_count,
            net: dto.net.0,
            inflow: dto.inflow.0,
            outflow: dto.outflow.0,
            refund: dto.refund.0,
            months: dto.months.into_iter().map(Into::into).collect(),
            monthly_average: dto.monthly_average.0,
            eod: dto.eod.into_iter().map(Into::into).collect(),
            top_payees: dto.top_payees.into_iter().map(Into::into).collect(),
        }
    }
}

/// Full-period statistics for accountPrefix queries, independent of offset/limit.
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct RegisterAccountStats {
    pub tx_count: u32,
    pub posting_count: u32,
    pub currencies: Vec<RegisterCurrencyStats>,
}

impl From<RegisterAccountStatsDto> for RegisterAccountStats {
    fn from(dto: RegisterAccountStatsDto) -> Self {
        Self {
            tx_count: dto.tx_count,
            posting_count: dto.posting_count,
            currencies: dto.currencies.into_iter().map(Into::into).collect(),
        }
    }
}

/// Typed response returned by `Register.queryRegister`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisterPageResponse {
    pub snapshot_version: SafeU64,
    pub total_count: u32,
    pub offset: u32,
    pub rows: Vec<RegisterRow>,
    pub final_balance: Option<Vec<RegisterCurrencyAmount>>,
    pub account_stats: Option<RegisterAccountStats>,
}

impl TryFrom<RegisterPageResponseDto> for RegisterPageResponse {
    type Error = String;

    fn try_from(dto: RegisterPageResponseDto) -> Result<Self, Self::Error> {
        let snapshot_version = SafeU64::new(dto.snapshot_version, "snapshotVersion")?;
        let rows = dto
            .rows
            .into_iter()
            .map(TryInto::try_into)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            snapshot_version,
            total_count: dto.total_count,
            offset: dto.offset,
            rows,
            final_balance: dto
                .final_balance
                .map(|items| items.into_iter().map(Into::into).collect()),
            account_stats: dto.account_stats.map(Into::into),
        })
    }
}

impl JsValue for RegisterPageResponse {
    fn ts_type(types: &mut TsTypes) -> String {
        if nsh_core::element::DECLARATIONS {
            types.declare("RegisterPageResponse", |types| {
                let row = RegisterRow::ts_type(types);
                let amt = RegisterCurrencyAmount::ts_type(types);
                let stats = RegisterAccountStats::ts_type(types);
                format!(
                    "/** Typed response returned by `Register.queryRegister`. */\n\
                     export interface RegisterPageResponse {{\n\
                     \x20 snapshotVersion: number;\n\
                     \x20 totalCount: number;\n\
                     \x20 offset: number;\n\
                     \x20 rows: {row}[];\n\
                     \x20 finalBalance?: {amt}[];\n\
                     \x20 accountStats?: {stats};\n\
                     }}"
                )
            })
        } else {
            String::new()
        }
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        Err(value.expected("RegisterPageResponse is output-only"))
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        let owned = JsOwned::new(host, host.new_object()?);
        let obj = owned.get().raw();
        host.set_field(
            obj,
            "snapshotVersion",
            self.snapshot_version.to_js(host)?.into_raw(),
        )?;
        host.set_field(obj, "totalCount", self.total_count.to_js(host)?.into_raw())?;
        host.set_field(obj, "offset", self.offset.to_js(host)?.into_raw())?;
        host.set_field(obj, "rows", self.rows.to_js(host)?.into_raw())?;
        if let Some(ref balance) = self.final_balance {
            host.set_field(obj, "finalBalance", balance.to_js(host)?.into_raw())?;
        }
        if let Some(ref stats) = self.account_stats {
            host.set_field(obj, "accountStats", stats.to_js(host)?.into_raw())?;
        }
        Ok(owned)
    }
}

/// Typed in-process register query module exported to TSX.
#[module]
pub struct Register;

#[module]
impl Register {
    /// Query a single page of filtered register rows directly from the active workspace host.
    pub fn query_register(
        request: RegisterPageRequestInput,
        sys: System,
    ) -> Result<RegisterPageResponse, String> {
        let host = crate::ensure_host(sys.data_dir)?;
        let dto_request = request.into_dto()?;
        let response = host.query_register(dto_request)?;
        RegisterPageResponse::try_from(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{LedgerBridge, tests::lock_bridge};
    use nsh_core::element::{from_json, to_json};
    use serde_json::json;
    use std::fs;

    include!("../../../tests/fixtures/nsh.rs");

    /// Minimal `JsHost` able to feed raw JS floats (`NaN`, `Infinity`, `2^53`)
    /// and `undefined` directly to `JsValue::from_js` (values JSON cannot encode).
    struct ScalarHost;

    impl JsHost for ScalarHost {
        fn kind(&self, v: nsh_core::element::JsRaw) -> JsKind {
            match v.0[0] {
                0 => JsKind::Undefined,
                1 => JsKind::Null,
                2 => JsKind::Number,
                _ => JsKind::Other,
            }
        }
        fn bool(&self, _: nsh_core::element::JsRaw) -> Option<bool> {
            None
        }
        fn number(&self, v: nsh_core::element::JsRaw) -> Option<f64> {
            (v.0[0] == 2).then(|| f64::from_bits(v.0[1]))
        }
        fn string(&self, _: nsh_core::element::JsRaw) -> Option<String> {
            None
        }
        fn bytes(&self, _: nsh_core::element::JsRaw) -> Option<Vec<u8>> {
            None
        }
        fn len(&self, _: nsh_core::element::JsRaw) -> Result<Option<usize>, PropError> {
            Ok(None)
        }
        fn index(
            &self,
            _: nsh_core::element::JsRaw,
            _: usize,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("not an array".into()))
        }
        fn field(
            &self,
            _: nsh_core::element::JsRaw,
            _: &str,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Ok(nsh_core::element::JsRaw([0, 0]))
        }
        fn keys(&self, _: nsh_core::element::JsRaw) -> Result<Vec<String>, PropError> {
            Ok(Vec::new())
        }
        fn date(&self, _: nsh_core::element::JsRaw) -> Option<f64> {
            None
        }
        fn to_json(&self, _: nsh_core::element::JsRaw) -> Result<serde_json::Value, PropError> {
            Ok(serde_json::Value::Null)
        }
        fn describe(&self, v: nsh_core::element::JsRaw) -> String {
            match v.0[0] {
                0 => "undefined".into(),
                1 => "null".into(),
                2 => format!("{}", f64::from_bits(v.0[1])),
                _ => "other".into(),
            }
        }
        fn style(&self, _: nsh_core::element::JsRaw) -> Result<nsh_core::StylePatch, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn node(&self, _: nsh_core::element::JsRaw) -> Option<nsh_core::NodeId> {
            None
        }
        fn node_value(&self, _: nsh_core::NodeId) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([1, 0])
        }
        fn instance(
            &self,
            _: nsh_core::element::JsRaw,
        ) -> Option<std::rc::Rc<dyn nsh_core::element::ClassInstance>> {
            None
        }
        fn callback(
            &self,
            _: nsh_core::element::JsRaw,
        ) -> Option<std::rc::Rc<dyn nsh_core::element::CallbackHandle>> {
            None
        }
        fn free(&self, _: nsh_core::element::JsRaw) {}
        fn undefined(&self) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([0, 0])
        }
        fn null(&self) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([1, 0])
        }
        fn new_bool(&self, _: bool) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([3, 0])
        }
        fn new_number(&self, n: f64) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([2, n.to_bits()])
        }
        fn new_string(&self, _: &str) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn new_bytes(&self, _: &[u8]) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn new_array(
            &self,
            _: Vec<nsh_core::element::JsRaw>,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn new_object(&self) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn set_field(
            &self,
            _: nsh_core::element::JsRaw,
            _: &str,
            _: nsh_core::element::JsRaw,
        ) -> Result<(), PropError> {
            Err(PropError("unsupported".into()))
        }
        fn new_date(&self, _: f64) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn json(&self, _: &serde_json::Value) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn wrap(
            &self,
            _: std::rc::Rc<dyn nsh_core::element::ClassInstance>,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn arg(&self, _: usize) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([0, 0])
        }
        fn this(&self) -> nsh_core::element::JsRaw {
            nsh_core::element::JsRaw([0, 0])
        }
        fn construct(
            &self,
            _: std::rc::Rc<dyn nsh_core::element::ClassInstance>,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
        fn new_file(
            &self,
            _: &nsh_core::ImageData,
            _: &str,
            _: &str,
            _: Option<std::time::SystemTime>,
        ) -> Result<nsh_core::element::JsRaw, PropError> {
            Err(PropError("unsupported".into()))
        }
    }

    #[test]
    fn t05_safe_integer_boundaries_and_non_finite_values() {
        let host = ScalarHost;
        let num = |n: f64| JsIn::new(&host, host.new_number(n));

        assert_eq!(SafeU64::from_js(num(0.0)).unwrap(), SafeU64(0));
        assert_eq!(
            SafeU64::from_js(num(JS_MAX_SAFE_INTEGER as f64)).unwrap(),
            SafeU64(JS_MAX_SAFE_INTEGER)
        );
        for bad in [
            -1.0,
            1.5,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            (JS_MAX_SAFE_INTEGER + 1) as f64,
            1e20,
        ] {
            assert!(
                SafeU64::from_js(num(bad)).is_err(),
                "SafeU64 must reject {bad}"
            );
        }
        assert!(SafeU64(JS_MAX_SAFE_INTEGER).to_js(&host).is_ok());
        assert!(SafeU64(JS_MAX_SAFE_INTEGER + 1).to_js(&host).is_err());

        assert_eq!(
            SafeI64::from_js(num(-(JS_MAX_SAFE_INTEGER as f64))).unwrap(),
            SafeI64(-(JS_MAX_SAFE_INTEGER as i64))
        );
        assert_eq!(
            SafeI64::from_js(num(JS_MAX_SAFE_INTEGER as f64)).unwrap(),
            SafeI64(JS_MAX_SAFE_INTEGER as i64)
        );
        for bad in [
            1.25,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            (JS_MAX_SAFE_INTEGER + 1) as f64,
            -((JS_MAX_SAFE_INTEGER + 1) as f64),
        ] {
            assert!(
                SafeI64::from_js(num(bad)).is_err(),
                "SafeI64 must reject {bad}"
            );
        }
        assert!(SafeI64(JS_MAX_SAFE_INTEGER as i64 + 1).to_js(&host).is_err());
        assert!(SafeI64(-(JS_MAX_SAFE_INTEGER as i64) - 1).to_js(&host).is_err());
    }

    #[test]
    fn t05_input_validation_distinguishes_omitted_null_empty_array_enums_and_unknown_keys() {
        // Omitted filter fields default cleanly (`tagScope` -> `effective`, `txIds` -> `None`).
        let omitted: RegisterPageRequestInput = from_json(&json!({
            "filter": {},
            "offset": 0,
            "limit": 10,
            "sortDirection": "asc",
        }))
        .unwrap();
        assert_eq!(omitted.filter.tag_scope, RegisterTagFilterScope::Effective);
        assert_eq!(omitted.filter.tx_ids, None);

        // Explicit `null` vs empty array `[]` on `txIds` remain distinct.
        let null_ids: RegisterPageRequestInput = from_json(&json!({
            "filter": { "txIds": null, "dateFrom": null },
            "offset": 0,
            "limit": 10,
            "sortDirection": "desc",
        }))
        .unwrap();
        assert_eq!(null_ids.filter.tx_ids, None);

        let empty_ids: RegisterPageRequestInput = from_json(&json!({
            "filter": { "txIds": [] },
            "offset": 0,
            "limit": 10,
            "sortDirection": "desc",
        }))
        .unwrap();
        assert_eq!(empty_ids.filter.tx_ids, Some(Vec::new()));

        // `null` on non-nullable defaulted `tagScope` must be rejected (not silently defaulted).
        let err = from_json::<RegisterPageRequestInput>(&json!({
            "filter": { "tagScope": null },
            "offset": 0,
            "limit": 10,
            "sortDirection": "desc",
        }))
        .unwrap_err();
        assert!(err.0.contains("tagScope"), "unexpected error: {err}");

        // Invalid enum values (wrong case or unknown label) must be rejected.
        for bad_req in [
            json!({ "filter": {}, "offset": 0, "limit": 10, "sortDirection": "ASC" }),
            json!({ "filter": { "tagScope": "ALL" }, "offset": 0, "limit": 10, "sortDirection": "asc" }),
            json!({ "filter": { "status": "posted" }, "offset": 0, "limit": 10, "sortDirection": "asc" }),
            json!({ "filter": { "kind": "transfer" }, "offset": 0, "limit": 10, "sortDirection": "asc" }),
        ] {
            assert!(
                from_json::<RegisterPageRequestInput>(&bad_req).is_err(),
                "must reject invalid enum in {bad_req}"
            );
        }

        // Unknown fields on outer request and nested filter must be rejected.
        let unknown_outer = from_json::<RegisterPageRequestInput>(&json!({
            "filter": {},
            "offset": 0,
            "limit": 10,
            "sortDirection": "asc",
            "extra": true,
        }))
        .unwrap_err();
        assert!(
            unknown_outer.0.contains("unknown field `extra`"),
            "unexpected error: {unknown_outer}"
        );

        let unknown_filter = from_json::<RegisterPageRequestInput>(&json!({
            "filter": { "bogusKey": "x" },
            "offset": 0,
            "limit": 10,
            "sortDirection": "asc",
        }))
        .unwrap_err();
        assert!(
            unknown_filter.0.contains("unknown field `bogusKey`"),
            "unexpected error: {unknown_filter}"
        );

        // Negative / fractional / out-of-range offset, limit, and txIds must be rejected.
        for bad_num in [
            json!({ "filter": {}, "offset": -1, "limit": 10, "sortDirection": "asc" }),
            json!({ "filter": {}, "offset": 1.5, "limit": 10, "sortDirection": "asc" }),
            json!({ "filter": {}, "offset": 0, "limit": 4_294_967_296_u64, "sortDirection": "asc" }),
            json!({ "filter": { "txIds": [JS_MAX_SAFE_INTEGER + 1] }, "offset": 0, "limit": 10, "sortDirection": "asc" }),
            json!({ "filter": { "txIds": [-5] }, "offset": 0, "limit": 10, "sortDirection": "asc" }),
        ] {
            assert!(
                from_json::<RegisterPageRequestInput>(&bad_num).is_err(),
                "must reject invalid integer in {bad_num}"
            );
        }

        // Strict ISO dates reject loose formats and empty strings.
        for bad_date in ["", "2026-5-1", " 2026-05-01 ", "2026-02-30"] {
            let parsed: RegisterPageRequestInput = from_json(&json!({
                "filter": { "dateFrom": bad_date },
                "offset": 0,
                "limit": 10,
                "sortDirection": "asc",
            }))
            .unwrap();
            assert!(
                parsed.into_dto().is_err(),
                "must reject malformed date {bad_date:?}"
            );
        }
    }

    #[test]
    fn t05_query_register_parity_with_json_dispatch_nested_assertions_matched_net_and_stats() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let (first, second) = baseline_roots(&tmp);
        LedgerBridge::open_at(
            first.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs.json").display().to_string()),
        )
        .unwrap();

        // 1. Unfiltered ascending page: nested USD tx, same-day seq order, balance assertion, multi-payee tx.
        let req_json = json!({
            "filter": {},
            "offset": 0,
            "limit": 20,
            "sortDirection": "asc",
        });
        let typed_req: RegisterPageRequestInput = from_json(&req_json).unwrap();
        let typed = Register::query_register(typed_req, System::default()).unwrap();
        let legacy: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "query_register".into(),
                json!({ "request": req_json }).to_string(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(to_json(&typed).unwrap(), legacy);

        // 2. Account + payee filter: verifies matchedPostingIndices, matchedNet, runningBalance, finalBalance, accountStats.
        let filtered_json = json!({
            "filter": {
                "accountPrefix": "Expenses:Food",
                "payee": "A",
            },
            "offset": 0,
            "limit": 10,
            "sortDirection": "desc",
        });
        let typed_filtered =
            Register::query_register(from_json(&filtered_json).unwrap(), System::default())
                .unwrap();
        let legacy_filtered: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync(
                "query_register".into(),
                json!({ "request": filtered_json }).to_string(),
                System::default(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(to_json(&typed_filtered).unwrap(), legacy_filtered);
        assert_eq!(typed_filtered.rows.len(), 1);
        assert_eq!(typed_filtered.rows[0].matched_posting_indices, Some(vec![0]));
        assert_eq!(
            typed_filtered.rows[0].matched_net,
            Some(vec![RegisterCurrencyAmount {
                currency: "CNY".into(),
                amount: "10".into(),
            }])
        );
        assert!(typed_filtered.account_stats.is_some());

        // 3. Empty `txIds: []` returns zero rows (distinct from `txIds: null`).
        let empty_tx_ids = Register::query_register(
            from_json(&json!({
                "filter": { "txIds": [] },
                "offset": 0,
                "limit": 10,
                "sortDirection": "desc",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(empty_tx_ids.total_count, 0);
        assert!(empty_tx_ids.rows.is_empty());

        // 4. Empty workspace (B) returns empty page cleanly.
        LedgerBridge::open_at(
            second.display().to_string(),
            Some("CNY".into()),
            Some(tmp.path().join("prefs-b.json").display().to_string()),
        )
        .unwrap();
        let empty_page = Register::query_register(
            from_json(&json!({
                "filter": {},
                "offset": 0,
                "limit": 10,
                "sortDirection": "desc",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(empty_page.total_count, 0);
        assert!(empty_page.rows.is_empty());
        assert_eq!(empty_page.final_balance, None);
        assert_eq!(empty_page.account_stats, None);

        LedgerBridge::reset();
    }

    #[test]
    fn t05_query_register_preserves_negative_huge_multi_currency_amounts_and_lkg_reads() {
        let _guard = lock_bridge();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("huge");
        let pref = tmp.path().join("prefs.json");
        LedgerBridge::open_at(
            root.display().to_string(),
            Some("CNY".into()),
            Some(pref.display().to_string()),
        )
        .unwrap();

        // Write negative & high-precision huge amounts (beyond f64 precision) + multi-currency.
        let journals = root.join("journals");
        fs::create_dir_all(&journals).unwrap();
        fs::write(
            journals.join("2026-06.toml"),
            r#"schema_version = 1

[[tx]]
id = 9007199254740991
seq = -9007199254740991
date = 2026-06-01
status = "cleared"
memo = "Exact huge decimal"
postings = [
  { account = "Assets:Cash", amount = "-12345678901234567890.123456789", currency = "BTC" },
  { account = "Expenses:General", amount = "12345678901234567890.123456789", currency = "BTC" },
  { account = "Assets:Cash", amount = "98765432109876543.99", currency = "USD" },
  { account = "Income:Salary", amount = "-98765432109876543.99", currency = "USD" },
]
"#,
        )
        .unwrap();
        let reloaded = LedgerBridge::call_sync(
            "reload_workspace".into(),
            "{}".into(),
            System::default(),
        )
        .unwrap();
        let reloaded_val: serde_json::Value = serde_json::from_str(&reloaded).unwrap();
        assert_eq!(reloaded_val["health"]["isValid"], true);

        let page = Register::query_register(
            from_json(&json!({
                "filter": { "accountPrefix": "Assets:Cash" },
                "offset": 0,
                "limit": 10,
                "sortDirection": "desc",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(page.total_count, 1);
        let tx = page.rows[0].transaction.as_ref().unwrap();
        assert_eq!(tx.id, SafeU64(JS_MAX_SAFE_INTEGER));
        assert_eq!(tx.seq, Some(SafeI64(-(JS_MAX_SAFE_INTEGER as i64))));
        assert_eq!(tx.postings[0].amount, "-12345678901234567890.123456789");
        assert_eq!(tx.postings[2].amount, "98765432109876543.99");
        let final_bal = page.final_balance.as_ref().unwrap();
        assert_eq!(final_bal.len(), 2);
        assert_eq!(final_bal[0].currency, "BTC");
        assert_eq!(final_bal[0].amount, "-12345678901234567890.123456789");
        assert_eq!(final_bal[1].currency, "USD");
        assert_eq!(final_bal[1].amount, "98765432109876543.99");

        // Break workspace.toml -> reload enters LKG read-only mode; typed query still reads LKG cleanly!
        let manifest = root.join("workspace.toml");
        fs::write(&manifest, b"[").unwrap();
        let lkg_summary: serde_json::Value = serde_json::from_str(
            &LedgerBridge::call_sync("reload_workspace".into(), "{}".into(), System::default())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(lkg_summary["health"]["isValid"], false);
        assert_eq!(lkg_summary["health"]["usingLkg"], true);

        let lkg_page = Register::query_register(
            from_json(&json!({
                "filter": {},
                "offset": 0,
                "limit": 10,
                "sortDirection": "desc",
            }))
            .unwrap(),
            System::default(),
        )
        .unwrap();
        assert_eq!(lkg_page.total_count, 1);
        assert_eq!(
            lkg_page.rows[0].transaction.as_ref().unwrap().memo,
            "Exact huge decimal"
        );

        LedgerBridge::reset();
    }
}
