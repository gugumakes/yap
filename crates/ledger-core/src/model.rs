//! Core domain entities, string interning, compact multi-currency balances, and raw input types.
//!
//! Strictly enforces v3.0 orthogonal metadata boundaries (§1.1, §3.3):
//! - `Payee` belongs at the `Posting` level.
//! - `Tag` exists at both `Transaction` level and `Posting` level (effective tags = union).
//! - `Project` belongs at the `Transaction` level.
//! - `Equity:Trading:<CCY>` is a reserved system namespace for automatic exchange balancing.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::budget::{RawBudgetAllocation, RawBudgetEnvelope, RawProjectBudgetCap};
use crate::decimal::{DecimalError, ExactDecimal, PostingAmount};
#[cfg(feature = "specta")]
use crate::decimal::WireDecimal;
use crate::id::{
    deserialize_entity_id_or_unassigned, AccountId, CurrencyId, EntityId, LinkId, PayeeId,
    ProjectId, TagId, TxIdx,
};

/// Reserved system root for automatic multi-currency trading accounts (`Equity:Trading`).
pub const TRADING_ACCOUNT_ROOT: &str = "Equity:Trading";

/// Reserved system prefix for automatic multi-currency trading accounts (`Equity:Trading:<CCY>`).
pub const TRADING_ACCOUNT_PREFIX: &str = "Equity:Trading:";

/// Maximum allowed length for a currency code.
pub const MAX_CURRENCY_CODE_LEN: usize = 24;

/// Maximum number of postings allowed in a single transaction (so `PostingLoc::index_in_tx` fits in `u8`).
pub const MAX_POSTINGS_PER_TX: usize = 256;

/// Validate strict currency code grammar: non-empty ASCII uppercase letters `[A-Z]` ONLY,
/// length `1..=24` (e.g. `USD`, `CNY`, `EUR`, `BTC`).
pub fn is_valid_currency_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_CURRENCY_CODE_LEN
        && bytes.iter().all(u8::is_ascii_uppercase)
}

/// Returns `true` if `name` is `Equity:Trading` or anywhere under `Equity:Trading:*`.
#[inline]
pub fn is_reserved_trading_account_name(name: &str) -> bool {
    name == TRADING_ACCOUNT_ROOT || name.starts_with(TRADING_ACCOUNT_PREFIX)
}

/// Extract `<CCY>` from `Equity:Trading:<CCY>` if valid under currency grammar.
#[inline]
pub fn trading_account_currency(name: &str) -> Option<&str> {
    name.strip_prefix(TRADING_ACCOUNT_PREFIX)
        .filter(|ccy| is_valid_currency_code(ccy))
}

/// Construct the canonical reserved trading account name for a currency code.
#[inline]
pub fn trading_account_name(currency: &str) -> String {
    format!("{TRADING_ACCOUNT_PREFIX}{currency}")
} 

/// Compact string interner mapping unique strings to dense `u32` IDs (`0, 1, 2, ...`).
#[derive(Clone, Debug, Default, Eq)]
pub struct StringInterner {
    data: Arc<InternedStrings>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct InternedStrings {
    strings: Vec<String>,
    lookup: HashMap<String, u32>,
}

impl PartialEq for StringInterner {
    fn eq(&self, other: &Self) -> bool {
        // IDs are exactly the positions in this vector. The lookup map is derived from it.
        Arc::ptr_eq(&self.data, &other.data) || self.data.strings == other.data.strings
    }
}

impl StringInterner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Intern `s` and return its dense `u32` ID.
    pub fn intern(&mut self, s: &str) -> u32 {
        if let Some(&id) = self.data.lookup.get(s) {
            return id;
        }
        let id = u32::try_from(self.data.strings.len())
            .expect("StringInterner exceeded u32::MAX unique entries");
        let owned = s.to_owned();
        let data = Arc::make_mut(&mut self.data);
        data.strings.push(owned.clone());
        data.lookup.insert(owned, id);
        id
    }

    /// Lookup an existing string without inserting.
    #[inline]
    pub fn get(&self, s: &str) -> Option<u32> {
        self.data.lookup.get(s).copied()
    }

    /// Resolve a `u32` ID back to its string slice.
    #[inline]
    pub fn resolve(&self, id: u32) -> Option<&str> {
        self.data.strings.get(id as usize).map(String::as_str)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.data.strings.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.data.strings.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (u32, &str)> {
        self.data.strings
            .iter()
            .enumerate()
            .map(|(idx, s)| (idx as u32, s.as_str()))
    }

    /// Roll back any strings interned after `len` (used for atomic error rollback).
    pub(crate) fn truncate(&mut self, len: usize) {
        if self.len() > len {
            let data = Arc::make_mut(&mut self.data);
            for removed in data.strings.drain(len..) {
                data.lookup.remove(&removed);
            }
        }
    }
}

/// Domain-typed bundle of `StringInterner`s for zero-allocation hot-path indexing and balance math.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SymbolTable {
    pub accounts: StringInterner,
    pub currencies: StringInterner,
    pub payees: StringInterner,
    pub tags: StringInterner,
    pub projects: StringInterner,
    pub links: StringInterner,
}

impl SymbolTable {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn intern_account(&mut self, name: &str) -> AccountId {
        AccountId(self.accounts.intern(name))
    }

    #[inline]
    pub fn get_account(&self, name: &str) -> Option<AccountId> {
        self.accounts.get(name).map(AccountId)
    }

    #[inline]
    pub fn account_name(&self, id: AccountId) -> Option<&str> {
        self.accounts.resolve(id.0)
    }

    #[inline]
    pub fn intern_currency(&mut self, code: &str) -> CurrencyId {
        CurrencyId(self.currencies.intern(code))
    }

    #[inline]
    pub fn get_currency(&self, code: &str) -> Option<CurrencyId> {
        self.currencies.get(code).map(CurrencyId)
    }

    #[inline]
    pub fn currency_code(&self, id: CurrencyId) -> Option<&str> {
        self.currencies.resolve(id.0)
    }

    #[inline]
    pub fn intern_payee(&mut self, name: &str) -> PayeeId {
        PayeeId(self.payees.intern(name))
    }

    #[inline]
    pub fn get_payee(&self, name: &str) -> Option<PayeeId> {
        self.payees.get(name).map(PayeeId)
    }

    #[inline]
    pub fn payee_name(&self, id: PayeeId) -> Option<&str> {
        self.payees.resolve(id.0)
    }

    #[inline]
    pub fn intern_tag(&mut self, name: &str) -> TagId {
        TagId(self.tags.intern(name))
    }

    #[inline]
    pub fn get_tag(&self, name: &str) -> Option<TagId> {
        self.tags.get(name).map(TagId)
    }

    #[inline]
    pub fn tag_name(&self, id: TagId) -> Option<&str> {
        self.tags.resolve(id.0)
    }

    #[inline]
    pub fn intern_project(&mut self, name: &str) -> ProjectId {
        ProjectId(self.projects.intern(name))
    }

    #[inline]
    pub fn get_project(&self, name: &str) -> Option<ProjectId> {
        self.projects.get(name).map(ProjectId)
    }

    #[inline]
    pub fn project_name(&self, id: ProjectId) -> Option<&str> {
        self.projects.resolve(id.0)
    }

    #[inline]
    pub fn intern_link(&mut self, name: &str) -> LinkId {
        LinkId(self.links.intern(name))
    }

    #[inline]
    pub fn get_link(&self, name: &str) -> Option<LinkId> {
        self.links.get(name).map(LinkId)
    }

    #[inline]
    pub fn link_name(&self, id: LinkId) -> Option<&str> {
        self.links.resolve(id.0)
    }

    pub(crate) fn lens(&self) -> [usize; 6] {
        [
            self.accounts.len(),
            self.currencies.len(),
            self.payees.len(),
            self.tags.len(),
            self.projects.len(),
            self.links.len(),
        ]
    }

    pub(crate) fn truncate(&mut self, lens: [usize; 6]) {
        self.accounts.truncate(lens[0]);
        self.currencies.truncate(lens[1]);
        self.payees.truncate(lens[2]);
        self.tags.truncate(lens[3]);
        self.projects.truncate(lens[4]);
        self.links.truncate(lens[5]);
    }
}

/// Five canonical double-entry root account categories.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum AccountType {
    Assets,
    Liabilities,
    Equity,
    Income,
    Expenses,
}

impl AccountType {
    pub const ALL: [AccountType; 5] = [
        AccountType::Assets,
        AccountType::Liabilities,
        AccountType::Equity,
        AccountType::Income,
        AccountType::Expenses,
    ];

    /// Lowercase canonical identifier (`"assets"`, `"liabilities"`, ...).
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            AccountType::Assets => "assets",
            AccountType::Liabilities => "liabilities",
            AccountType::Equity => "equity",
            AccountType::Income => "income",
            AccountType::Expenses => "expenses",
        }
    }

    #[inline]
    pub const fn root_prefix(self) -> &'static str {
        match self {
            AccountType::Assets => "Assets",
            AccountType::Liabilities => "Liabilities",
            AccountType::Equity => "Equity",
            AccountType::Income => "Income",
            AccountType::Expenses => "Expenses",
        }
    }

    /// Infer root type from the first colon-delimited segment of an account path.
    pub fn from_account_name(name: &str) -> Option<Self> {
        let root = name.split(':').next()?;
        match root {
            "Assets" => Some(AccountType::Assets),
            "Liabilities" => Some(AccountType::Liabilities),
            "Equity" => Some(AccountType::Equity),
            "Income" => Some(AccountType::Income),
            "Expenses" => Some(AccountType::Expenses),
            _ => None,
        }
    }

    /// Whether this root type is a P&L (income statement) category (`Income | Expenses`).
    #[inline]
    pub const fn is_pnl(self) -> bool {
        matches!(self, AccountType::Income | AccountType::Expenses)
    }
}

impl fmt::Display for AccountType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.root_prefix())
    }
}

/// Interned domain account definition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub id: AccountId,
    pub name: String,
    pub root_type: AccountType,
    pub open_date: NaiveDate,
    pub close_date: Option<NaiveDate>,
    pub allowed_currencies: Option<Vec<CurrencyId>>,
    pub on_budget: bool,
    /// `true` for implicitly registered `Equity:Trading:<CCY>` accounts.
    pub is_system_trading: bool,
}

/// Lifecycle status of a registered `Project`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum ProjectStatus {
    #[default]
    Active,
    Completed,
    Archived,
}

impl ProjectStatus {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            ProjectStatus::Active => "active",
            ProjectStatus::Completed => "completed",
            ProjectStatus::Archived => "archived",
        }
    }
}

/// Transaction-level `Project` registry entry (`metadata/projects.toml`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    pub status: ProjectStatus,
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
    pub description: Option<String>,
}

/// Optional tag display metadata (`metadata/tags.toml`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TagMeta {
    pub id: TagId,
    pub name: String,
    pub color: Option<String>,
    pub group: Option<String>,
    pub description: Option<String>,
}

/// Transaction balancing mode (§3.2).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum TransactionKind {
    /// Strict per-currency zero-sum without auto-generated trading legs.
    #[default]
    Standard,
    /// Multi-currency manual conversion with symmetric `Equity:Trading:<CCY>` auto legs.
    Exchange,
}

impl TransactionKind {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            TransactionKind::Standard => "standard",
            TransactionKind::Exchange => "exchange",
        }
    }
}

/// Clearing status of a transaction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum TransactionStatus {
    #[default]
    Cleared,
    Pending,
}

impl TransactionStatus {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            TransactionStatus::Cleared => "cleared",
            TransactionStatus::Pending => "pending",
        }
    }
}

/// Interned posting entry inside a `Transaction`.
///
/// Note: `payee_id` lives at the posting level, and `tag_ids` are posting-level tags
/// (effective tags for queries = `tx.tag_ids ∪ posting.tag_ids`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Posting {
    pub account_id: AccountId,
    pub amount: PostingAmount,
    pub currency_id: CurrencyId,
    pub payee_id: Option<PayeeId>,
    pub tag_ids: Vec<TagId>,
    pub link_ids: Vec<LinkId>,
    pub memo: Option<String>,
    pub auto_trading: bool,
}

/// Interned transaction entry with immutable creation `id` and independent mutable `date`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transaction {
    pub id: EntityId,
    pub date: NaiveDate,
    pub kind: TransactionKind,
    pub status: TransactionStatus,
    pub seq: Option<i64>,
    pub project_id: Option<ProjectId>,
    pub tag_ids: Vec<TagId>,
    pub memo: String,
    pub postings: Vec<Posting>,
}

/// Compact 8-byte locator mapping a dense `PostingIdx` back to `transactions[tx_idx].postings[index_in_tx]`.
///
/// `index_in_tx` is `u8`, matching [`MAX_POSTINGS_PER_TX`] (`256`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PostingLoc {
    pub tx_idx: TxIdx,
    pub index_in_tx: u8,
}

/// Interned End-of-Day balance assertion (`BalanceAssertion`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BalanceAssertion {
    pub id: EntityId,
    pub date: NaiveDate,
    pub account_id: AccountId,
    pub amount: ExactDecimal,
    pub currency_id: CurrencyId,
}

/// Display-only historical FX quote (`prices/*.toml`). Never written into accounting records.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FxRate {
    pub date: NaiveDate,
    pub base_currency: CurrencyId,
    pub quote_currency: CurrencyId,
    /// Positive exact decimal quote: `1 base_currency = rate quote_currency`.
    pub rate: ExactDecimal,
}

/// Compact exact multi-currency balance map for a single account.
///
/// Single-currency accounts (the common case) store inline with zero heap allocation.
/// Zero balances are canonically pruned so equal mathematical balances compare equal.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AccountBalance {
    storage: BalanceStorage,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum BalanceStorage {
    #[default]
    Empty,
    Single(CurrencyId, ExactDecimal),
    Multi(Vec<(CurrencyId, ExactDecimal)>),
}

impl AccountBalance {
    #[inline]
    pub const fn empty() -> Self {
        Self {
            storage: BalanceStorage::Empty,
        }
    }

    pub fn from_single(currency: CurrencyId, amount: ExactDecimal) -> Self {
        if amount.is_zero() {
            Self::empty()
        } else {
            Self {
                storage: BalanceStorage::Single(currency, amount),
            }
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        matches!(self.storage, BalanceStorage::Empty)
    }

    #[inline]
    pub fn len(&self) -> usize {
        match &self.storage {
            BalanceStorage::Empty => 0,
            BalanceStorage::Single(_, _) => 1,
            BalanceStorage::Multi(v) => v.len(),
        }
    }

    /// Return the exact balance for `currency`, or `ExactDecimal::ZERO` if absent.
    #[inline]
    pub fn get(&self, currency: CurrencyId) -> ExactDecimal {
        match &self.storage {
            BalanceStorage::Empty => ExactDecimal::ZERO,
            BalanceStorage::Single(c, amt) => {
                if *c == currency {
                    *amt
                } else {
                    ExactDecimal::ZERO
                }
            }
            BalanceStorage::Multi(v) => match v.binary_search_by_key(&currency, |(c, _)| *c) {
                Ok(idx) => v[idx].1,
                Err(_) => ExactDecimal::ZERO,
            },
        }
    }

    /// Add `delta` to `currency` using exact zero-rounding addition. Prunes zero entries.
    pub fn add_amount(
        &mut self,
        currency: CurrencyId,
        delta: ExactDecimal,
    ) -> Result<(), DecimalError> {
        if delta.is_zero() {
            return Ok(());
        }
        match &mut self.storage {
            BalanceStorage::Empty => {
                self.storage = BalanceStorage::Single(currency, delta);
            }
            BalanceStorage::Single(c, amt) => {
                if *c == currency {
                    let sum = amt.checked_add(delta)?;
                    if sum.is_zero() {
                        self.storage = BalanceStorage::Empty;
                    } else {
                        *amt = sum;
                    }
                } else {
                    let existing = (*c, *amt);
                    let mut v = Vec::with_capacity(2);
                    if existing.0 < currency {
                        v.push(existing);
                        v.push((currency, delta));
                    } else {
                        v.push((currency, delta));
                        v.push(existing);
                    }
                    self.storage = BalanceStorage::Multi(v);
                }
            }
            BalanceStorage::Multi(v) => match v.binary_search_by_key(&currency, |(c, _)| *c) {
                Ok(idx) => {
                    let sum = v[idx].1.checked_add(delta)?;
                    if sum.is_zero() {
                        v.remove(idx);
                        if v.len() == 1 {
                            let (c, a) = v[0];
                            self.storage = BalanceStorage::Single(c, a);
                        } else if v.is_empty() {
                            self.storage = BalanceStorage::Empty;
                        }
                    } else {
                        v[idx].1 = sum;
                    }
                }
                Err(pos) => {
                    v.insert(pos, (currency, delta));
                }
            },
        }
        Ok(())
    }

    /// Subtract `delta` from `currency` using exact zero-rounding `checked_sub` directly
    /// (so boundary ops like `i128::MIN - i128::MIN == 0` succeed without negating RHS).
    pub fn sub_amount(
        &mut self,
        currency: CurrencyId,
        delta: ExactDecimal,
    ) -> Result<(), DecimalError> {
        if delta.is_zero() {
            return Ok(());
        }
        match &mut self.storage {
            BalanceStorage::Empty => {
                let val = ExactDecimal::ZERO.checked_sub(delta)?;
                self.storage = BalanceStorage::Single(currency, val);
            }
            BalanceStorage::Single(c, amt) => {
                if *c == currency {
                    let diff = amt.checked_sub(delta)?;
                    if diff.is_zero() {
                        self.storage = BalanceStorage::Empty;
                    } else {
                        *amt = diff;
                    }
                } else {
                    let val = ExactDecimal::ZERO.checked_sub(delta)?;
                    let existing = (*c, *amt);
                    let mut v = Vec::with_capacity(2);
                    if existing.0 < currency {
                        v.push(existing);
                        v.push((currency, val));
                    } else {
                        v.push((currency, val));
                        v.push(existing);
                    }
                    self.storage = BalanceStorage::Multi(v);
                }
            }
            BalanceStorage::Multi(v) => match v.binary_search_by_key(&currency, |(c, _)| *c) {
                Ok(idx) => {
                    let diff = v[idx].1.checked_sub(delta)?;
                    if diff.is_zero() {
                        v.remove(idx);
                        if v.len() == 1 {
                            let (c, a) = v[0];
                            self.storage = BalanceStorage::Single(c, a);
                        } else if v.is_empty() {
                            self.storage = BalanceStorage::Empty;
                        }
                    } else {
                        v[idx].1 = diff;
                    }
                }
                Err(pos) => {
                    let val = ExactDecimal::ZERO.checked_sub(delta)?;
                    v.insert(pos, (currency, val));
                }
            },
        }
        Ok(())
    }

    /// Add all currency balances from `other` into `self`.
    pub fn merge(&mut self, other: &AccountBalance) -> Result<(), DecimalError> {
        for (ccy, amt) in other.iter() {
            self.add_amount(ccy, amt)?;
        }
        Ok(())
    }

    /// Return a new `AccountBalance` with every currency amount negated.
    pub fn negate(&self) -> Result<Self, DecimalError> {
        match &self.storage {
            BalanceStorage::Empty => Ok(Self::empty()),
            BalanceStorage::Single(c, a) => Ok(Self {
                storage: BalanceStorage::Single(*c, a.checked_neg()?),
            }),
            BalanceStorage::Multi(v) => {
                let mut out = Vec::with_capacity(v.len());
                for &(c, a) in v {
                    out.push((c, a.checked_neg()?));
                }
                Ok(Self {
                    storage: BalanceStorage::Multi(out),
                })
            }
        }
    }

    /// Iterate over non-zero `(CurrencyId, ExactDecimal)` pairs in sorted `CurrencyId` order.
    pub fn iter(&self) -> AccountBalanceIter<'_> {
        match &self.storage {
            BalanceStorage::Empty => AccountBalanceIter::Empty,
            BalanceStorage::Single(c, a) => AccountBalanceIter::Single(Some((*c, *a))),
            BalanceStorage::Multi(v) => AccountBalanceIter::Multi(v.iter()),
        }
    }
}

pub enum AccountBalanceIter<'a> {
    Empty,
    Single(Option<(CurrencyId, ExactDecimal)>),
    Multi(std::slice::Iter<'a, (CurrencyId, ExactDecimal)>),
}

impl<'a> Iterator for AccountBalanceIter<'a> {
    type Item = (CurrencyId, ExactDecimal);

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            AccountBalanceIter::Empty => None,
            AccountBalanceIter::Single(opt) => opt.take(),
            AccountBalanceIter::Multi(iter) => iter.next().copied(),
        }
    }
}

// ---------------------------------------------------------------------------
// Unified string-based models shared across ledger-core, workspace codecs, and IPC
// ---------------------------------------------------------------------------

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawAccount {
    pub name: String,
    pub root_type: AccountType,
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub open_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub close_date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_currencies: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub on_budget: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawProject {
    pub name: String,
    #[serde(default)]
    pub status: ProjectStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub start_date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "specta", specta(type = Option<String>))]
    pub end_date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawTagMeta {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl RawProject {
    pub(crate) fn into_project(self, id: ProjectId) -> Project {
        Project {
            id,
            name: self.name,
            status: self.status,
            start_date: self.start_date,
            end_date: self.end_date,
            description: self.description,
        }
    }
}

impl RawTagMeta {
    pub(crate) fn into_metadata(self, id: TagId) -> TagMeta {
        TagMeta {
            id,
            name: self.name,
            color: self.color,
            group: self.group,
            description: self.description,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawPosting {
    pub account: String,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub amount: PostingAmount,
    pub currency: String,
    #[serde(default)]
    pub payee: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub links: Vec<String>,
    #[serde(default)]
    pub memo: Option<String>,
    #[serde(default)]
    pub auto_trading: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawTransaction {
    #[serde(default, deserialize_with = "deserialize_entity_id_or_unassigned")]
    pub id: EntityId,
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub date: NaiveDate,
    #[serde(default)]
    pub kind: TransactionKind,
    #[serde(default)]
    pub status: TransactionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub memo: String,
    pub postings: Vec<RawPosting>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawBalanceAssertion {
    #[serde(default, deserialize_with = "deserialize_entity_id_or_unassigned")]
    pub id: EntityId,
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub date: NaiveDate,
    pub account: String,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub amount: ExactDecimal,
    pub currency: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawFxRate {
    #[cfg_attr(feature = "specta", specta(type = String))]
    pub date: NaiveDate,
    pub base: String,
    pub quote: String,
    #[cfg_attr(feature = "specta", specta(type = WireDecimal))]
    pub rate: ExactDecimal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Complete uninterned workspace snapshot passed into `Ledger::build`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerData {
    #[serde(default)]
    pub accounts: Vec<RawAccount>,
    #[serde(default)]
    pub projects: Vec<RawProject>,
    #[serde(default)]
    pub tags: Vec<RawTagMeta>,
    #[serde(default)]
    pub transactions: Vec<RawTransaction>,
    #[serde(default)]
    pub balance_assertions: Vec<RawBalanceAssertion>,
    #[serde(default)]
    pub fx_rates: Vec<RawFxRate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_start_date: Option<NaiveDate>,
    #[serde(default)]
    pub budget_project_caps: Vec<RawProjectBudgetCap>,
    #[serde(default)]
    pub budget_envelopes: Vec<RawBudgetEnvelope>,
    #[serde(default)]
    pub budget_allocations: Vec<RawBudgetAllocation>,
    #[serde(default)]
    pub budget_resolutions: Vec<crate::budget::RawBudgetResolution>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_balance_single_and_multi_currency() {
        let usd: CurrencyId = CurrencyId(0);
        let cny: CurrencyId = CurrencyId(1);
        let mut bal = AccountBalance::empty();
        assert!(bal.is_empty());

        bal.add_amount(usd, ExactDecimal::parse("100.50").unwrap())
            .unwrap();
        assert_eq!(bal.len(), 1);
        assert_eq!(bal.get(usd), ExactDecimal::parse("100.50").unwrap());
        assert_eq!(bal.get(cny), ExactDecimal::ZERO);

        bal.add_amount(cny, ExactDecimal::parse("720.00").unwrap())
            .unwrap();
        assert_eq!(bal.len(), 2);

        // Zeroing out USD collapses back cleanly to Single(CNY)
        bal.add_amount(usd, ExactDecimal::parse("-100.50").unwrap())
            .unwrap();
        assert_eq!(bal.len(), 1);
        assert_eq!(bal.get(usd), ExactDecimal::ZERO);
        assert_eq!(bal.get(cny), ExactDecimal::parse("720.00").unwrap());

        bal.sub_amount(cny, ExactDecimal::parse("720").unwrap())
            .unwrap();
        assert!(bal.is_empty());
    }

    #[test]
    fn trading_account_helpers() {
        assert_eq!(trading_account_currency("Equity:Trading:USD"), Some("USD"));
        assert_eq!(trading_account_currency("Equity:Trading:"), None);
        assert_eq!(trading_account_currency("Equity:Opening"), None);
        assert_eq!(trading_account_currency("Equity:Trading:USD:Extra"), None);
        assert!(is_reserved_trading_account_name("Equity:Trading"));
        assert!(is_reserved_trading_account_name("Equity:Trading:USD:Extra"));
        assert!(!is_reserved_trading_account_name("Equity:Opening"));
        assert_eq!(trading_account_name("CNY"), "Equity:Trading:CNY");
    }
}
