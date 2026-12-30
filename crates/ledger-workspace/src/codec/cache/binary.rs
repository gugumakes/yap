//! Private payload format. Integers are little-endian, lengths are u32, and
//! flags occupy one byte. Bump the cache version when changing this layout.

use chrono::{Datelike, NaiveDate};
use ledger_core::{is_valid_persisted_date, ExactDecimal, PostingAmount, MAX_POSTINGS_PER_TX};

use crate::codec::{validate_balance_record_for_codec, validate_tx_record_for_codec};
use crate::schema::{
    EntityId, JournalFile, RawBalanceAssertion, RawPosting, RawTransaction, TransactionKind,
    TransactionStatus, CURRENT_SCHEMA_VERSION,
};

pub(super) fn encode(journal: &JournalFile) -> Option<Vec<u8>> {
    let mut out = Writer(journal.schema_version.to_le_bytes().to_vec());
    out.len(journal.transactions.len())?;
    for tx in &journal.transactions {
        out.header(tx.id, tx.date);
        out.0.push(match tx.kind {
            TransactionKind::Standard => 0,
            TransactionKind::Exchange => 1,
        });
        out.0.push(match tx.status {
            TransactionStatus::Cleared => 0,
            TransactionStatus::Pending => 1,
        });
        out.0.push(tx.seq.is_some() as u8);
        if let Some(seq) = tx.seq {
            out.0.extend_from_slice(&seq.to_le_bytes());
        }
        out.optional(tx.project.as_deref())?;
        out.strings(&tx.tags)?;
        out.string(&tx.memo)?;
        out.len(tx.postings.len())?;
        for p in &tx.postings {
            out.string(&p.account)?;
            out.len(p.amount.terms().len())?;
            for &term in p.amount.terms() {
                out.decimal(term);
            }
            out.string(&p.currency)?;
            out.optional(p.payee.as_deref())?;
            out.strings(&p.tags)?;
            out.strings(&p.links)?;
            out.optional(p.memo.as_deref())?;
            out.0.push(p.auto_trading as u8);
        }
    }
    out.len(journal.balances.len())?;
    for b in &journal.balances {
        out.header(b.id, b.date);
        out.string(&b.account)?;
        out.decimal(b.amount);
        out.string(&b.currency)?;
    }
    Some(out.0)
}

struct Writer(Vec<u8>);

impl Writer {
    fn header(&mut self, id: EntityId, date: NaiveDate) {
        self.0.extend_from_slice(&id.raw().to_le_bytes());
        self.0
            .extend_from_slice(&date.num_days_from_ce().to_le_bytes());
    }

    fn decimal(&mut self, d: ExactDecimal) {
        self.0.extend_from_slice(&d.mantissa().to_le_bytes());
        self.0.push(d.scale());
    }

    fn len(&mut self, n: usize) -> Option<()> {
        self.0
            .extend_from_slice(&u32::try_from(n).ok()?.to_le_bytes());
        Some(())
    }

    fn string(&mut self, s: &str) -> Option<()> {
        self.len(s.len())?;
        self.0.extend_from_slice(s.as_bytes());
        Some(())
    }

    fn optional(&mut self, s: Option<&str>) -> Option<()> {
        self.0.push(s.is_some() as u8);
        if let Some(s) = s {
            self.string(s)?;
        }
        Some(())
    }

    fn strings(&mut self, strings: &[String]) -> Option<()> {
        self.len(strings.len())?;
        strings.iter().try_for_each(|s| self.string(s))
    }
}

pub(super) fn decode(bytes: &[u8]) -> Option<JournalFile> {
    let mut input = Reader(bytes);
    let schema_version = u32::from_le_bytes(input.read()?);
    if schema_version != CURRENT_SCHEMA_VERSION {
        return None;
    }
    let transactions = input.list(Reader::transaction)?;
    let balances = input.list(Reader::balance)?;
    input.0.is_empty().then_some(JournalFile {
        schema_version,
        transactions,
        balances,
    })
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn read<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (bytes, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(*bytes)
    }

    fn flag(&mut self) -> Option<bool> {
        match self.read()? {
            [0] => Some(false),
            [1] => Some(true),
            _ => None,
        }
    }

    fn len(&mut self) -> Option<usize> {
        Some(u32::from_le_bytes(self.read()?) as usize)
    }

    fn list<T>(&mut self, item: fn(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let n = self.len()?;
        self.items(n, item)
    }

    fn items<T>(&mut self, n: usize, item: fn(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        // Each item occupies at least a u32, even an empty string. Limit
        // speculative allocation until records have actually been consumed.
        if n > self.0.len() / 4 {
            return None;
        }
        let mut result = Vec::with_capacity(n.min(1024));
        for _ in 0..n {
            result.push(item(self)?);
        }
        Some(result)
    }

    fn string(&mut self) -> Option<String> {
        let n = self.len()?;
        let (bytes, rest) = self.0.split_at_checked(n)?;
        self.0 = rest;
        Some(std::str::from_utf8(bytes).ok()?.to_owned())
    }

    fn optional(&mut self) -> Option<Option<String>> {
        Some(if self.flag()? {
            Some(self.string()?)
        } else {
            None
        })
    }

    fn header(&mut self) -> Option<(EntityId, NaiveDate)> {
        let id = EntityId::new(u64::from_le_bytes(self.read()?)).ok()?;
        let date = NaiveDate::from_num_days_from_ce_opt(i32::from_le_bytes(self.read()?))?;
        is_valid_persisted_date(date).then_some((id, date))
    }

    fn decimal(&mut self) -> Option<ExactDecimal> {
        ExactDecimal::new(i128::from_le_bytes(self.read()?), self.read::<1>()?[0]).ok()
    }

    fn amount(&mut self) -> Option<PostingAmount> {
        match self.len()? {
            0 => None,
            1 => Some(PostingAmount::from_single(self.decimal()?)),
            n => PostingAmount::from_terms(self.items(n, Self::decimal)?).ok(),
        }
    }

    fn posting(&mut self) -> Option<RawPosting> {
        Some(RawPosting {
            account: self.string()?,
            amount: self.amount()?,
            currency: self.string()?,
            payee: self.optional()?,
            tags: self.list(Self::string)?,
            links: self.list(Self::string)?,
            memo: self.optional()?,
            auto_trading: self.flag()?,
        })
    }

    fn transaction(&mut self) -> Option<RawTransaction> {
        let (id, date) = self.header()?;
        let tx = RawTransaction {
            id,
            date,
            kind: if self.flag()? {
                TransactionKind::Exchange
            } else {
                TransactionKind::Standard
            },
            status: if self.flag()? {
                TransactionStatus::Pending
            } else {
                TransactionStatus::Cleared
            },
            seq: if self.flag()? {
                Some(i64::from_le_bytes(self.read()?))
            } else {
                None
            },
            project: self.optional()?,
            tags: self.list(Self::string)?,
            memo: self.string()?,
            postings: {
                let n = self.len()?;
                if n > MAX_POSTINGS_PER_TX {
                    return None;
                }
                self.items(n, Self::posting)?
            },
        };
        validate_tx_record_for_codec(&tx, "cache").ok()?;
        Some(tx)
    }

    fn balance(&mut self) -> Option<RawBalanceAssertion> {
        let (id, date) = self.header()?;
        let balance = RawBalanceAssertion {
            id,
            date,
            account: self.string()?,
            amount: self.decimal()?,
            currency: self.string()?,
        };
        validate_balance_record_for_codec(&balance, "cache").ok()?;
        Some(balance)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::parse_journal_file;

    fn sample() -> JournalFile {
        parse_journal_file(
            r#"schema_version = 1
[[tx]]
id = 9007199254740991
date = 2024-02-29
kind = "exchange"
status = "pending"
seq = -9223372036854775808
project = "旅行"
tags = ["a", "b"]
memo = "one\ntwo"
postings = [
  { account = "Assets:Cash", currency = "CNY", amount = "1.20 - 0.000000000000000001", payee = "", tags = ["a"], links = ["rf-1"], memo = "费用" },
  { account = "Equity:Trading:CNY", currency = "CNY", amount = "-3.20", auto = true },
]
[[tx]]
id = 1
date = 2024-02-01
status = "cleared"
postings = []
[[balance]]
id = 2
date = 2024-02-29
account = "Assets:Cash"
currency = "CNY"
amount = "0.00"
"#,
            "journals/2024-02.toml",
        )
        .unwrap()
    }

    #[test]
    fn preserves_journal_and_original_decimal_scales() {
        let journal = sample();
        let read = decode(&encode(&journal).unwrap()).unwrap();
        assert_eq!(read, journal);
        // Decimal equality alone does not distinguish trailing zeros.
        let terms = read.transactions[0].postings[0].amount.terms();
        assert_eq!((terms[0].mantissa(), terms[0].scale()), (120, 2));
        assert_eq!((terms[1].mantissa(), terms[1].scale()), (-1, 18));
        assert_eq!(read.balances[0].amount.scale(), 2);
    }

    #[test]
    fn rejects_partial_trailing_and_invalid_data() {
        let mut bytes = encode(&sample()).unwrap();
        for end in 0..bytes.len() {
            assert!(decode(&bytes[..end]).is_none());
        }
        bytes.push(0);
        assert!(decode(&bytes).is_none());
        assert!(Reader(&u32::MAX.to_le_bytes())
            .list(Reader::transaction)
            .is_none());
        assert!(Reader(&[1, 0, 0, 0, 0xff]).string().is_none());
        assert!(Reader(&[2]).flag().is_none());
        assert!(Reader(&[0xff; 17]).decimal().is_none());
        assert!(Reader(&[0xff; 12]).header().is_none());
    }

    #[test]
    fn rejects_bad_dates_records_and_overflowing_terms() {
        let mut journal = sample();
        journal.transactions[0].date = NaiveDate::MIN;
        assert!(decode(&encode(&journal).unwrap()).is_none());
        let mut journal = sample();
        journal.balances[0].id = EntityId::UNASSIGNED;
        assert!(decode(&encode(&journal).unwrap()).is_none());

        assert!(Reader(&[0; 4]).amount().is_none());
        let mut terms = Writer(Vec::new());
        terms.len(2).unwrap();
        terms.decimal(ExactDecimal::from_i128(i128::MAX));
        terms.decimal(ExactDecimal::from_i64(1));
        assert!(Reader(&terms.0).amount().is_none());
    }
}
