//! Register row matches and full-period account activity share one posting predicate.
use super::*;
use crate::display::to_display_sign;
use crate::id::LinkId;
use crate::index::AccountTreeNode;

/// Transaction-level predicates are already satisfied by query_transactions.
/// All remaining constraints must hold on the same original posting.
pub struct PostingSliceMatcher<'a> {
    ledger: &'a Ledger,
    account: Option<&'a AccountTreeNode>,
    payee: Option<PayeeId>,
    tag: Option<TagId>,
    scope: TagFilterScope,
    link: Option<LinkId>,
    impossible: bool,
}

impl<'a> PostingSliceMatcher<'a> {
    pub fn new(ledger: &'a Ledger, filter: Option<&RegisterFilter>) -> Self {
        let prefix = filter.and_then(|f| f.account_prefix.as_deref());
        let name = filter.and_then(|f| f.payee.as_deref());
        let label = filter.and_then(|f| f.tag.as_deref());
        let token = filter
            .and_then(|f| f.link.as_deref())
            .map(|s| s.trim().trim_start_matches('^'))
            .filter(|s| !s.is_empty());
        let account = prefix.and_then(|s| ledger.account_tree.node_by_name(s));
        let payee = name.and_then(|s| ledger.symbols.get_payee(s));
        let tag = label.and_then(|s| ledger.symbols.get_tag(s));
        let link = token.and_then(|s| ledger.symbols.get_link(s));
        Self {
            ledger,
            account,
            payee,
            tag,
            link,
            scope: filter.map_or_else(TagFilterScope::default, |f| f.tag_scope),
            impossible: (prefix.is_some() && account.is_none())
                || (name.is_some() && payee.is_none())
                || (label.is_some() && tag.is_none())
                || (token.is_some() && link.is_none()),
        }
    }

    pub fn matches(&self, tx: &Transaction, posting: &Posting) -> bool {
        !self.impossible
            && self.account.is_none_or(|parent| {
                self.ledger
                    .account_tree
                    .node_by_account_id(posting.account_id)
                    .is_some_and(|node| parent.contains(node))
            })
            && self.payee.is_none_or(|id| posting.payee_id == Some(id))
            && self.link.is_none_or(|id| posting.link_ids.contains(&id))
            && self.tag.is_none_or(|id| match self.scope {
                TagFilterScope::Transaction => true,
                TagFilterScope::Effective => {
                    tx.tag_ids.contains(&id) || posting.tag_ids.contains(&id)
                }
                TagFilterScope::Posting => posting.tag_ids.contains(&id),
            })
    }

    fn deltas(
        &self,
        tx: &Transaction,
        mut visit: impl FnMut(u32, &'a str, &Posting) -> Result<(), DecimalError>,
    ) -> Result<BTreeMap<&'a str, ExactDecimal>, DecimalError> {
        let mut changes = BTreeMap::new();
        for (index, posting) in tx.postings.iter().enumerate() {
            if !self.matches(tx, posting) {
                continue;
            }
            let code = self
                .ledger
                .symbols
                .currency_code(posting.currency_id)
                .expect("interned currency");
            let delta = changes.entry(code).or_insert(ExactDecimal::ZERO);
            *delta = delta.checked_add(posting.amount.sum())?;
            visit(index as u32, code, posting)?;
        }
        Ok(changes)
    }

    /// Non-account queries only need to inspect the visible page.
    pub fn row_match(&self, tx: &Transaction) -> Result<RegisterMatch, DecimalError> {
        let mut indices = Vec::new();
        let changes = self.deltas(tx, |index, _, _| {
            indices.push(index);
            Ok(())
        })?;
        Ok(RegisterMatch {
            indices,
            net: amounts(&changes),
        })
    }
}

fn amounts(values: &BTreeMap<&str, ExactDecimal>) -> Vec<CurrencyAmount> {
    values
        .iter()
        .map(|(&code, total)| CurrencyAmount {
            currency: code.to_owned(),
            amount: total.to_wire(),
        })
        .collect()
}

pub struct RegisterMatch {
    pub indices: Vec<u32>,
    pub net: Vec<CurrencyAmount>,
}

#[derive(Default)]
pub struct RegisterAccountBalances {
    pub by_transaction: HashMap<EntityId, Vec<CurrencyAmount>>,
    pub final_balance: Vec<CurrencyAmount>,
    pub matches: HashMap<EntityId, RegisterMatch>,
    pub tx_count: u32,
    pub posting_count: u32,
    pub currencies: BTreeMap<String, RegisterCurrency>,
}

#[derive(Default)]
pub struct RegisterCurrency {
    pub posting_count: u32,
    pub net: ExactDecimal,
    pub inflow: ExactDecimal,
    pub outflow: ExactDecimal,
    pub refund: ExactDecimal,
    pub months: BTreeMap<YearMonth, ExactDecimal>,
    pub eod: BTreeMap<NaiveDate, RegisterDay>,
    pub payees: BTreeMap<String, (ExactDecimal, u32)>,
}

pub struct RegisterDay {
    pub balance: ExactDecimal,
    pub assertion_passed: Option<bool>,
    /// Assertion actuals are absolute and must not receive the opening balance again.
    pub assertion_only: bool,
}

impl RegisterAccountBalances {
    pub fn record_assertion(&mut self, assertion: &BalanceAssertionResult) {
        let currency = self
            .currencies
            .entry(assertion.currency_code.clone())
            .or_default();
        let day = currency.eod.entry(assertion.date).or_insert(RegisterDay {
            balance: assertion.actual,
            assertion_passed: None,
            assertion_only: true,
        });
        day.assertion_passed = Some(day.assertion_passed.unwrap_or(true) && assertion.passed);
    }
}

impl RegisterCurrency {
    // Preserve raw signs throughout. Classification uses the account's natural
    // sign even when the user opts to see the original bookkeeping amounts.
    fn record_posting(
        &mut self,
        root: AccountType,
        raw: ExactDecimal,
        label: &str,
    ) -> Result<(), DecimalError> {
        self.posting_count += 1;
        let natural = to_display_sign(root, raw)?;
        if natural.is_positive() {
            self.inflow = self.inflow.checked_add(raw)?;
            let entry = self.payees.entry(label.to_owned()).or_default();
            entry.0 = entry.0.checked_add(raw)?;
            entry.1 += 1;
        } else if natural.is_negative() {
            self.outflow = self.outflow.checked_add(raw)?;
            if root.is_pnl() {
                self.refund = self.refund.checked_add(raw)?;
            }
        }
        Ok(())
    }
}

impl Ledger {
    /// Accumulate all account matches in ascending register order, retaining
    /// individual changes and running balances only for requested transactions.
    pub fn register_account_balances<'a>(
        &self,
        filter: &RegisterFilter,
        ordered_matches: impl Iterator<Item = &'a Transaction>,
        page_ids: impl Iterator<Item = EntityId>,
    ) -> Result<Option<RegisterAccountBalances>, DecimalError> {
        self.register_account_balances_with_stats(filter, ordered_matches, page_ids, true)
    }

    /// Window reads can skip payee, month and daily series work while retaining
    /// the identical posting predicate and running balance calculation.
    pub fn register_account_balances_with_stats<'a>(
        &self,
        filter: &RegisterFilter,
        ordered_matches: impl Iterator<Item = &'a Transaction>,
        page_ids: impl Iterator<Item = EntityId>,
        include_stats: bool,
    ) -> Result<Option<RegisterAccountBalances>, DecimalError> {
        if filter.account_prefix.is_none() {
            return Ok(None);
        }
        let matcher = PostingSliceMatcher::new(self, Some(filter));
        let mut result = RegisterAccountBalances::default();
        let Some(account) = matcher.account else {
            return Ok(Some(result));
        };
        let page_ids: HashSet<_> = page_ids.collect();
        let mut currencies = BTreeMap::<&str, RegisterCurrency>::new();
        for tx in ordered_matches {
            let on_page = page_ids.contains(&tx.id);
            let mut indices = Vec::new();
            let changes = matcher.deltas(tx, |index, code, posting| {
                if on_page {
                    indices.push(index);
                }
                result.posting_count += 1;
                if !include_stats {
                    return Ok(());
                }
                let payee = posting
                    .payee_id
                    .and_then(|id| self.symbols.payee_name(id))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| tx.memo.trim());
                currencies.entry(code).or_default().record_posting(
                    account.root_type,
                    posting.amount.sum(),
                    payee,
                )
            })?;
            if changes.is_empty() {
                continue;
            }
            result.tx_count += 1;
            if on_page {
                result.matches.insert(
                    tx.id,
                    RegisterMatch {
                        indices,
                        net: amounts(&changes),
                    },
                );
            }
            let mut row = Vec::new();
            // Net same-currency legs before adding the transaction to the balance.
            for (code, delta) in changes {
                let currency = currencies.entry(code).or_default();
                currency.net = currency.net.checked_add(delta)?;
                if include_stats {
                    let month = currency
                        .months
                        .entry(YearMonth::from_date(tx.date))
                        .or_default();
                    *month = month.checked_add(delta)?;
                    currency.eod.insert(
                        tx.date,
                        RegisterDay {
                            balance: currency.net,
                            assertion_passed: None,
                            assertion_only: false,
                        },
                    );
                }
                if on_page {
                    row.push(CurrencyAmount {
                        currency: code.to_owned(),
                        amount: currency.net.to_wire(),
                    });
                }
            }
            if on_page {
                result.by_transaction.insert(tx.id, row);
            }
        }
        for (code, currency) in currencies {
            result.final_balance.push(CurrencyAmount {
                currency: code.to_owned(),
                amount: currency.net.to_wire(),
            });
            result.currencies.insert(code.to_owned(), currency);
        }
        Ok(Some(result))
    }
}
