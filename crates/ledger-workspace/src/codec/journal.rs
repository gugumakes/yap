//! Decode the layout emitted by `format_journal_records` directly into ledger
//! records. Only return a complete, validated journal. On *any* mismatch,
//! including a validation error, the full TOML path supplies the diagnostics.

use std::str::Lines;

use super::{
    parse_tx_kind, parse_tx_status, validate_balance_record_for_codec, validate_exact_decimal_str,
    validate_persisted_date_for_codec, validate_posting_amount_str, validate_schema_version,
    validate_tx_record_for_codec, EntityId, ExactDecimal, JournalFile, NaiveDate,
    RawBalanceAssertion, RawPosting, RawTransaction, TransactionKind,
};

pub(super) fn parse(content: &str, file: &str) -> Option<JournalFile> {
    let mut lines = content.lines();
    if lines.next()? != "schema_version = 1" {
        return None;
    }
    validate_schema_version(1, file).ok()?;
    let mut journal = JournalFile::default();
    while let Some(header) = lines.next() {
        match header {
            "" => continue,
            "[[tx]]" => {
                let tx = transaction(&mut lines, file)?;
                validate_tx_record_for_codec(&tx, file).ok()?;
                journal.transactions.push(tx);
            }
            "[[balance]]" => {
                let balance = balance(&mut lines, file)?;
                validate_balance_record_for_codec(&balance, file).ok()?;
                journal.balances.push(balance);
            }
            _ => return None,
        }
    }
    Some(journal)
}

fn integer(text: &str) -> Option<i64> {
    if text.starts_with('+') || text.starts_with("-0") || (text.starts_with('0') && text != "0") {
        return None;
    }
    text.parse().ok()
}

fn id_and_date(lines: &mut Lines<'_>, file: &str) -> Option<(EntityId, NaiveDate)> {
    let raw = integer(lines.next()?.strip_prefix("id = ")?)?;
    let id = EntityId::new(raw.try_into().ok()?).ok()?;
    let text = lines.next()?.strip_prefix("date = ")?;
    if text.len() != 10 {
        return None;
    }
    let d = text.parse::<toml::value::Datetime>().ok()?.date?;
    let date = NaiveDate::from_ymd_opt(d.year.into(), d.month.into(), d.day.into())?;
    validate_persisted_date_for_codec(date, file, "date").ok()?;
    Some((id, date))
}

fn transaction(lines: &mut Lines<'_>, file: &str) -> Option<RawTransaction> {
    let (id, date) = id_and_date(lines, file)?;
    let mut status = None;
    let mut kind = None;
    let mut seq = None;
    let mut project = None;
    let mut tags = None;
    let mut memo = None;
    loop {
        let (key, mut value) = lines.next()?.split_once(" = ")?;
        match key {
            "status" if status.is_none() => {
                status = Some(parse_tx_status(string(value)?, file).ok()?)
            }
            "kind" if kind.is_none() => kind = Some(parse_tx_kind(string(value)?, file).ok()?),
            "seq" if seq.is_none() => seq = Some(integer(value)?),
            "project" if project.is_none() => project = Some(string(value)?.to_owned()),
            "tags" if tags.is_none() => {
                tags = Some(strings(&mut value)?);
                if !value.is_empty() {
                    return None;
                }
            }
            "memo" if memo.is_none() => memo = Some(string(value)?.to_owned()),
            "postings" if value == "[" => break,
            _ => return None,
        }
    }
    let mut postings = Vec::with_capacity(2);
    loop {
        let line = lines.next()?;
        if line == "]" {
            break;
        }
        postings.push(posting(line, file)?);
    }
    Some(RawTransaction {
        id,
        date,
        status: status?,
        kind: kind.unwrap_or(TransactionKind::Standard),
        seq,
        project,
        tags: tags.unwrap_or_default(),
        memo: memo.unwrap_or_default(),
        postings,
    })
}

fn posting(line: &str, file: &str) -> Option<RawPosting> {
    let mut rest = line.strip_prefix("  { account = ")?.strip_suffix(" },")?;
    let account = quoted(&mut rest)?.to_owned();
    rest = rest.strip_prefix(", amount = ")?;
    let amount = validate_posting_amount_str(quoted(&mut rest)?, file, "amount").ok()?;
    rest = rest.strip_prefix(", currency = ")?;
    let currency = quoted(&mut rest)?.to_owned();

    let mut payee = None;
    let mut tags = None;
    let mut links = None;
    let mut memo = None;
    let mut auto_trading = false;
    while !rest.is_empty() {
        let (key, value) = rest.strip_prefix(", ")?.split_once(" = ")?;
        rest = value;
        match key {
            "payee" if payee.is_none() => payee = Some(quoted(&mut rest)?.to_owned()),
            "tags" if tags.is_none() => tags = Some(strings(&mut rest)?),
            "links" if links.is_none() => links = Some(strings(&mut rest)?),
            "memo" if memo.is_none() => memo = Some(quoted(&mut rest)?.to_owned()),
            "auto" if !auto_trading => {
                rest = rest.strip_prefix("true")?;
                auto_trading = true;
            }
            _ => return None,
        }
    }
    Some(RawPosting {
        account,
        amount,
        currency,
        payee,
        tags: tags.unwrap_or_default(),
        links: links.unwrap_or_default(),
        memo,
        auto_trading,
    })
}

fn balance(lines: &mut Lines<'_>, file: &str) -> Option<RawBalanceAssertion> {
    let (id, date) = id_and_date(lines, file)?;
    let account = string(lines.next()?.strip_prefix("account = ")?)?;
    let amount = string(lines.next()?.strip_prefix("amount = ")?)?;
    validate_exact_decimal_str(amount, file, "amount").ok()?;
    let currency = string(lines.next()?.strip_prefix("currency = ")?)?;
    Some(RawBalanceAssertion {
        id,
        date,
        account: account.to_owned(),
        amount: ExactDecimal::parse(amount).ok()?,
        currency: currency.to_owned(),
    })
}

fn string(mut text: &str) -> Option<&str> {
    let value = quoted(&mut text)?;
    text.is_empty().then_some(value)
}

// Consume one unescaped string. Delimiters inside it are ordinary data.
fn quoted<'a>(input: &mut &'a str) -> Option<&'a str> {
    let (value, rest) = input.strip_prefix('"')?.split_once('"')?;
    if value.bytes().any(|b| b == b'\\' || b.is_ascii_control()) {
        return None;
    }
    *input = rest;
    Some(value)
}

fn strings(input: &mut &str) -> Option<Vec<String>> {
    *input = input.strip_prefix('[')?;
    let mut items = Vec::new();
    loop {
        items.push(quoted(input)?.to_owned());
        if let Some(rest) = input.strip_prefix(']') {
            *input = rest;
            return Some(items);
        }
        *input = input.strip_prefix(", ")?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{format_journal_file, parse_journal_file, parse_journal_toml};

    const PATH: &str = "journals/2024-02.toml";
    const JOURNAL: &str = r#"schema_version = 1

[[tx]]
id = 7
date = 2024-02-29
status = "pending"
kind = "exchange"
seq = -2
project = "旅行"
tags = ["one", "two, three"]
memo = "a = b # [optional]"
postings = [
  { account = "Assets:Cash", amount = "1.20 + 3", currency = "CNY", payee = "A, B", tags = ["food"], links = ["rf-1"], memo = " }, x = [" },
  { account = "Equity:Trading:CNY", amount = "-4.20", currency = "CNY", auto = true },
]

[[tx]]
id = 8
date = 2024-02-29
status = "cleared"
postings = [
]

[[balance]]
id = 9
date = 2024-02-29
account = "Assets:Cash"
amount = "4.20"
currency = "CNY"
"#;

    #[test]
    fn writer_output_matches_general_toml_parser() {
        let journal = parse_journal_toml(JOURNAL, PATH).unwrap();
        let written = format_journal_file(&journal);
        for text in [written.clone(), written.replace('\n', "\r\n")] {
            assert_eq!(
                parse(&text, PATH).unwrap(),
                parse_journal_toml(&text, PATH).unwrap()
            );
            assert_eq!(parse_journal_file(&text, PATH).unwrap(), journal);
        }
    }

    #[test]
    fn kind_before_status_and_boundary_integers_match_toml() {
        let text = JOURNAL
            .replace(
                "status = \"cleared\"",
                "kind = \"standard\"\nstatus = \"cleared\"",
            )
            .replace("id = 8", "id = 9007199254740991")
            .replace("seq = -2", "seq = -9223372036854775808");
        assert_eq!(
            parse(&text, PATH).unwrap(),
            parse_journal_toml(&text, PATH).unwrap()
        );
    }

    #[test]
    fn hand_edited_toml_falls_back_without_changing_records() {
        let expected = parse_journal_toml(JOURNAL, PATH).unwrap();
        for edited in [
            JOURNAL.replace("旅行", r#"\u65C5\u884C"#),
            JOURNAL.replace("id = 7", "id = 7 # note"),
            JOURNAL.replace("id = 7\ndate = 2024-02-29", "date = 2024-02-29\nid = 7"),
        ] {
            assert!(parse(&edited, PATH).is_none());
            assert_eq!(parse_journal_file(&edited, PATH).unwrap(), expected);
        }
    }

    #[test]
    fn malformed_records_fall_back_to_original_diagnostics() {
        for (from, to) in [
            ("id = 7", "id = 07"),
            ("id = 7", "id = 0"),
            ("id = 7", "id = 9007199254740992"),
            ("2024-02-29", "0000-02-29"),
            ("2024-02-29", "2023-02-29"),
            ("pending", "unknown"),
            ("status = \"pending\"\n", ""),
            (
                "status = \"pending\"",
                "status = \"pending\"\nstatus = \"pending\"",
            ),
            (
                "kind = \"exchange\"",
                "kind = \"standard\"\nkind = \"exchange\"",
            ),
            ("seq = -2", "seq = -02"),
            ("seq = -2", "seq = -2\nseq = 2"),
            ("seq = -2", "other = 2"),
            ("one", " one"),
            ("1.20 + 3", "+1.20"),
            ("rf-1", "bad link"),
            ("CNY", "cny"),
            ("payee = \"A, B\"", "payee = \"\", payee = \"B\""),
            ("amount = \"4.20\"", "amount = \"4 + 0.20\""),
            ("id = 9", "id = 9\nother = 9"),
            ("id = 7", "id = 7\nid = 8"),
            ("旅行", "ab\x7f"),
            ("旅行", r#"\q"#),
            ("tags = [\"one\"", "tags = [\"one\" junk"),
            ("auto = true", "auto = true, auto = true"),
            ("auto = true", "auto = true, "),
            ("auto = true", "auto = true garbage"),
            ("postings = [", "postings = []\npostings = ["),
            ("]\n\n[[tx]]", "\n[[tx]]"),
        ] {
            let broken = JOURNAL.replacen(from, to, 1);
            assert!(parse(&broken, PATH).is_none(), "{to}");
            let expected = parse_journal_toml(&broken, PATH).unwrap_err();
            let actual = parse_journal_file(&broken, PATH).unwrap_err();
            assert_eq!(actual.to_string(), expected.to_string());
        }
    }
}
