//! Decode the simple layout emitted by `format_journal_records` without
//! constructing a second document tree for TOML comments and formatting.
//! Only recognize complete records. Any other spelling, including escapes,
//! comments and duplicate keys, falls back to the regular TOML parser.
//! Both paths feed the same schema checks and record validation.

use toml::{Table, Value};

pub(super) fn parse(content: &str) -> Option<Table> {
    let mut lines = content.lines();
    let mut root = Table::new();
    if lines.next()? != "schema_version = 1" {
        return None;
    }
    root.insert("schema_version".into(), Value::Integer(1));
    let mut record = None;
    while let Some(line) = lines.next() {
        match line {
            "" => continue,
            "[[tx]]" | "[[balance]]" => {
                let key = &line[2..line.len() - 2];
                let rows = root
                    .entry(key)
                    .or_insert_with(|| Value::Array(Vec::new()))
                    .as_array_mut()?;
                rows.push(Value::Table(Table::new()));
                record = rows.last_mut()?.as_table_mut();
            }
            "postings = [" => {
                if record
                    .as_deref_mut()?
                    .insert("postings".into(), postings(&mut lines)?)
                    .is_some()
                {
                    return None;
                }
            }
            _ => {
                if !field(record.as_deref_mut()?, line)?.is_empty() {
                    return None;
                }
            }
        }
    }
    Some(root)
}

fn postings(lines: &mut std::str::Lines<'_>) -> Option<Value> {
    let mut postings = Vec::new();
    loop {
        let line = lines.next()?;
        if line == "]" {
            return Some(Value::Array(postings));
        }
        let mut fields = line.strip_prefix("  { ")?.strip_suffix(" },")?;
        let mut posting = Table::new();
        loop {
            let tail = field(&mut posting, fields)?;
            if tail.is_empty() {
                break;
            }
            fields = tail.strip_prefix(", ")?;
        }
        postings.push(Value::Table(posting));
    }
}

fn quoted(input: &str) -> Option<(String, &str)> {
    let (value, rest) = input.strip_prefix('"')?.split_once('"')?;
    if value.bytes().any(|b| b == b'\\' || b.is_ascii_control()) {
        return None;
    }
    Some((value.to_owned(), rest))
}

// Consume exactly one field, leaving separators inside quoted strings alone.
fn field<'a>(table: &mut Table, input: &'a str) -> Option<&'a str> {
    let (key, text) = input.split_once(" = ")?;
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        return None;
    }
    let (value, rest) = if text.starts_with('"') {
        let (value, rest) = quoted(text)?;
        (Value::String(value), rest)
    } else if let Some(mut items) = text.strip_prefix('[') {
        let mut values = Vec::new();
        loop {
            let (item, tail) = quoted(items)?;
            values.push(Value::String(item));
            if let Some(rest) = tail.strip_prefix(']') {
                break (Value::Array(values), rest);
            }
            items = tail.strip_prefix(", ")?;
        }
    } else if let Some(rest) = text.strip_prefix("true") {
        (Value::Boolean(true), rest)
    } else if key == "date" && text.len() == 10 {
        (Value::Datetime(text.parse().ok()?), "")
    } else {
        let number: i64 = text.parse().ok()?;
        if number.to_string() != text {
            return None;
        }
        (Value::Integer(number), "")
    };
    table
        .insert(key.to_owned(), value)
        .is_none()
        .then_some(rest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{format_journal_file, parse_journal_file};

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
        let journal = parse_journal_file(JOURNAL, PATH).unwrap();
        let written = format_journal_file(&journal);
        for text in [written.clone(), written.replace('\n', "\r\n")] {
            assert_eq!(
                parse(&text).unwrap(),
                toml::from_str::<Table>(&text).unwrap()
            );
            assert_eq!(parse_journal_file(&text, PATH).unwrap(), journal);
        }
    }

    #[test]
    fn hand_edited_toml_keeps_its_escaping_and_comments() {
        let edited = JOURNAL
            .replace("旅行", r#"\u65C5\u884C"#)
            .replace("id = 7", "id = 7 # note");
        assert!(parse(&edited).is_none());
        assert_eq!(
            parse_journal_file(&edited, PATH).unwrap(),
            parse_journal_file(JOURNAL, PATH).unwrap()
        );
    }

    #[test]
    fn malformed_records_fall_back_to_original_diagnostics() {
        for (from, to) in [
            ("id = 7", "id = 07"),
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
            assert!(parse(&broken).is_none(), "{to}");
            let expected = super::super::parse_root_table(&broken, PATH).unwrap_err();
            let actual = parse_journal_file(&broken, PATH).unwrap_err();
            assert_eq!(actual.to_string(), expected.to_string());
        }
    }
}
