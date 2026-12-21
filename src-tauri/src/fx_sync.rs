//! Live FX rate fetching and mapping for `prices/YYYY.toml`.
//!
//! Fetches today's latest quotes against the workspace's `display_currency` from public keyless
//! fiat FX endpoints (`open.er-api.com` primary, `frankfurter.dev` fallback). Any workspace
//! currency without a matching quote from the upstream provider is intentionally left empty
//! (never zeroed, never fabricated, and never causes the sync to fail).

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

use chrono::NaiveDate;
use ledger_core::{is_valid_currency_code, ExactDecimal, Ledger, RawFxRate, WireDecimal};
use serde::Deserialize;

use crate::dto::SyncedFxRateDto;

const PRIMARY_PROVIDER: &str = "open.er-api.com";
const FALLBACK_PROVIDER: &str = "frankfurter.dev";
const HTTP_TIMEOUT: Duration = Duration::from_secs(12);

/// Result of resolving latest FX rates from an upstream provider for `today`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedFxBatch {
    pub provider: Option<String>,
    /// Quotes ready to be persisted into `prices/YYYY.toml` (`1 base = rate display_currency`).
    pub quotes_to_write: Vec<RawFxRate>,
    /// Target currencies that had no corresponding rate from the provider (left blank).
    pub missing_currencies: Vec<String>,
    /// Per-currency summary in sorted order; unmatched currencies carry `rate: None`.
    pub rates: Vec<SyncedFxRateDto>,
}

/// Collect every foreign (non-display) currency currently used or configured in the workspace:
/// - live transaction postings
/// - balance assertions
/// - account `allowed_currencies`
pub fn collect_workspace_fx_currencies(ledger: &Ledger, display_currency: &str) -> Vec<String> {
    let display_trimmed = display_currency.trim();
    let mut currencies = BTreeSet::new();

    for cid in ledger.indexes().posting_currencies() {
        if let Some(code) = ledger.symbols.currency_code(cid) {
            if code != display_trimmed && is_valid_currency_code(code) {
                currencies.insert(code);
            }
        }
    }

    for ba in ledger.balance_assertions() {
        if let Some(code) = ledger.symbols.currency_code(ba.currency_id) {
            if code != display_trimmed && is_valid_currency_code(code) {
                currencies.insert(code);
            }
        }
    }

    for acc in ledger.accounts() {
        if acc.is_system_trading {
            continue;
        }
        if let Some(ref allowed) = acc.allowed_currencies {
            for &cid in allowed {
                if let Some(code) = ledger.symbols.currency_code(cid) {
                    if code != display_trimmed && is_valid_currency_code(code) {
                        currencies.insert(code);
                    }
                }
            }
        }
    }

    currencies.into_iter().map(str::to_owned).collect()
}

/// Convert a positive finite floating-point FX rate into a clean, exact `ExactDecimal`
/// without trailing fractional zeros while preserving precision for small-unit currencies.
pub fn format_positive_fx_rate(value: f64) -> Option<ExactDecimal> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let precision = if value >= 0.01 {
        6
    } else if value >= 0.0001 {
        8
    } else {
        12
    };
    let formatted = format!("{value:.precision$}");
    let trimmed = if formatted.contains('.') {
        formatted
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    } else {
        formatted
    };
    let parsed = ExactDecimal::parse(&trimmed).ok()?;
    if parsed.is_positive() {
        Some(parsed)
    } else {
        None
    }
}

/// Map `1 display_currency = r foreign_currency` provider quotes into `RawFxRate` records
/// (`1 foreign_currency = (1 / r) display_currency`).
///
/// Any currency absent from `rates_from_display` (or with a non-positive/non-finite value) is
/// omitted from `quotes_to_write`, recorded in `missing_currencies`, and given `rate: None`.
pub fn build_quotes_from_base_rates(
    today: NaiveDate,
    display_currency: &str,
    target_currencies: &[String],
    provider: Option<&str>,
    rates_from_display: &HashMap<String, f64>,
) -> FetchedFxBatch {
    let mut quotes_to_write = Vec::new();
    let mut missing_currencies = Vec::new();
    let mut rates = Vec::with_capacity(target_currencies.len());
    let provider_owned = provider.map(str::to_owned);

    for ccy in target_currencies {
        if ccy == display_currency || !is_valid_currency_code(ccy) {
            continue;
        }
        let inverted = rates_from_display
            .get(ccy)
            .copied()
            .filter(|&r| r.is_finite() && r > 0.0)
            .and_then(|r| format_positive_fx_rate(1.0 / r));

        match inverted {
            Some(rate) => {
                quotes_to_write.push(RawFxRate {
                    date: today,
                    base: ccy.clone(),
                    quote: display_currency.to_owned(),
                    rate,
                    source: provider_owned.clone(),
                });
                rates.push(SyncedFxRateDto {
                    currency: ccy.clone(),
                    rate: Some(WireDecimal(rate.to_string())),
                    source: provider_owned.clone(),
                });
            }
            None => {
                missing_currencies.push(ccy.clone());
                rates.push(SyncedFxRateDto {
                    currency: ccy.clone(),
                    rate: None,
                    source: None,
                });
            }
        }
    }

    FetchedFxBatch {
        provider: provider_owned,
        quotes_to_write,
        missing_currencies,
        rates,
    }
}

#[derive(Debug, Deserialize)]
struct OpenErApiResponse {
    result: String,
    #[serde(default)]
    rates: Option<HashMap<String, f64>>,
    #[serde(rename = "error-type", default)]
    error_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FrankfurterResponse {
    #[serde(default)]
    rates: HashMap<String, f64>,
}

#[derive(Debug, PartialEq)]
enum ProviderFetchOutcome {
    Rates(HashMap<String, f64>),
    UnsupportedBaseCurrency,
}

fn parse_open_er_api_body(body: &str) -> Result<ProviderFetchOutcome, String> {
    let parsed: OpenErApiResponse =
        serde_json::from_str(body).map_err(|e| format!("{PRIMARY_PROVIDER}: invalid JSON: {e}"))?;
    if parsed.result == "success" {
        let rates = parsed
            .rates
            .ok_or_else(|| format!("{PRIMARY_PROVIDER}: missing rates map"))?;
        return Ok(ProviderFetchOutcome::Rates(rates));
    }
    if parsed.error_type.as_deref() == Some("unsupported-code") {
        return Ok(ProviderFetchOutcome::UnsupportedBaseCurrency);
    }
    Err(format!(
        "{PRIMARY_PROVIDER}: API error ({})",
        parsed.error_type.as_deref().unwrap_or("unknown")
    ))
}

fn parse_frankfurter_body(body: &str) -> Result<ProviderFetchOutcome, String> {
    let parsed: FrankfurterResponse = serde_json::from_str(body)
        .map_err(|e| format!("{FALLBACK_PROVIDER}: invalid JSON: {e}"))?;
    Ok(ProviderFetchOutcome::Rates(parsed.rates))
}

async fn fetch_open_er_api(
    client: &reqwest::Client,
    display_currency: &str,
) -> Result<ProviderFetchOutcome, String> {
    let url = format!("https://open.er-api.com/v6/latest/{display_currency}");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("{PRIMARY_PROVIDER}: request failed: {e}"))?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("{PRIMARY_PROVIDER}: failed to read response body: {e}"))?;
    if !status.is_success() {
        // open.er-api.com may return 404/400 with JSON error-type for unsupported codes
        if let Ok(ProviderFetchOutcome::UnsupportedBaseCurrency) = parse_open_er_api_body(&body) {
            return Ok(ProviderFetchOutcome::UnsupportedBaseCurrency);
        }
        return Err(format!("{PRIMARY_PROVIDER}: HTTP {status}"));
    }
    parse_open_er_api_body(&body)
}

async fn fetch_frankfurter(
    client: &reqwest::Client,
    display_currency: &str,
) -> Result<ProviderFetchOutcome, String> {
    let url = format!("https://api.frankfurter.dev/v1/latest?base={display_currency}");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("{FALLBACK_PROVIDER}: request failed: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 404 || status.as_u16() == 422 {
        return Ok(ProviderFetchOutcome::UnsupportedBaseCurrency);
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("{FALLBACK_PROVIDER}: failed to read response body: {e}"))?;
    if !status.is_success() {
        return Err(format!("{FALLBACK_PROVIDER}: HTTP {status}"));
    }
    parse_frankfurter_body(&body)
}

/// Fetch today's latest FX quotes for all `target_currencies` against `display_currency`.
///
/// If `target_currencies` is empty, succeeds immediately without making any network requests.
pub async fn fetch_latest_fx_rates(
    display_currency: &str,
    target_currencies: &[String],
    today: NaiveDate,
) -> Result<FetchedFxBatch, String> {
    if target_currencies.is_empty() {
        return Ok(FetchedFxBatch {
            provider: None,
            quotes_to_write: Vec::new(),
            missing_currencies: Vec::new(),
            rates: Vec::new(),
        });
    }

    if !is_valid_currency_code(display_currency) {
        return Ok(build_quotes_from_base_rates(
            today,
            display_currency,
            target_currencies,
            None,
            &HashMap::new(),
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(concat!("YAP/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize HTTP client: {e}"))?;

    let primary_res = fetch_open_er_api(&client, display_currency).await;
    match primary_res {
        Ok(ProviderFetchOutcome::Rates(rates)) => {
            return Ok(build_quotes_from_base_rates(
                today,
                display_currency,
                target_currencies,
                Some(PRIMARY_PROVIDER),
                &rates,
            ));
        }
        Ok(ProviderFetchOutcome::UnsupportedBaseCurrency) => {
            // Try fallback in case it supports the base currency; if also unsupported, leave all blank.
            match fetch_frankfurter(&client, display_currency).await {
                Ok(ProviderFetchOutcome::Rates(rates)) => {
                    return Ok(build_quotes_from_base_rates(
                        today,
                        display_currency,
                        target_currencies,
                        Some(FALLBACK_PROVIDER),
                        &rates,
                    ));
                }
                Ok(ProviderFetchOutcome::UnsupportedBaseCurrency) | Err(_) => {
                    return Ok(build_quotes_from_base_rates(
                        today,
                        display_currency,
                        target_currencies,
                        None,
                        &HashMap::new(),
                    ));
                }
            }
        }
        Err(primary_err) => match fetch_frankfurter(&client, display_currency).await {
            Ok(ProviderFetchOutcome::Rates(rates)) => {
                return Ok(build_quotes_from_base_rates(
                    today,
                    display_currency,
                    target_currencies,
                    Some(FALLBACK_PROVIDER),
                    &rates,
                ));
            }
            Ok(ProviderFetchOutcome::UnsupportedBaseCurrency) => {
                return Ok(build_quotes_from_base_rates(
                    today,
                    display_currency,
                    target_currencies,
                    None,
                    &HashMap::new(),
                ));
            }
            Err(fallback_err) => Err(format!(
                "failed to fetch latest FX rates ({primary_err}; {fallback_err})"
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    #[test]
    fn fx_currencies_follow_live_postings_assertions_and_account_rules() {
        use ledger_core::{EntityId, LedgerDelta};
        use serde_json::json;

        let data = serde_json::from_value(json!({
            "accounts": [
                {"name":"Assets:Cash","rootType":"assets","openDate":"2025-01-01"},
                {"name":"Expenses:Food","rootType":"expenses","openDate":"2025-01-01"},
                {"name":"Assets:Bank","rootType":"assets","openDate":"2025-01-01",
                 "allowedCurrencies":["JPY","USD"]}
            ],
            "balance_assertions":[
                {"id":1,"date":"2025-01-01","amount":"0","currency":"CAD","account":"Assets:Cash"}
            ],
            "transactions":[
                {"id":2,"date":"2030-01-01","postings":[
                    {"account":"Assets:Cash","amount":"-1","currency":"CNY"},
                    {"account":"Expenses:Food","amount":"1","currency":"CNY"}
                ]}
            ],
            "budget_resolutions":[]
        })).unwrap();
        let mut ledger = Ledger::build(data).unwrap();
        let currencies = |ledger: &Ledger| collect_workspace_fx_currencies(ledger, " USD ");
        assert_eq!(currencies(&ledger), ["CAD", "CNY", "JPY"]);
        let removed = ledger
            .apply_delta(LedgerDelta::DeleteTransaction(EntityId::new(2).unwrap()))
            .unwrap();
        // CNY remains interned, but no active posting uses it anymore.
        assert_eq!(currencies(&ledger), ["CAD", "JPY"]);
        ledger.toggle_tx_change(None, removed.removed_tx_idx).unwrap();
        assert_eq!(currencies(&ledger), ["CAD", "CNY", "JPY"]);
    }

    #[test]
    fn format_positive_fx_rate_handles_normal_and_small_units() {
        assert_eq!(
            format_positive_fx_rate(1.0 / 0.138).unwrap().to_string(),
            "7.246377"
        );
        assert_eq!(
            format_positive_fx_rate(7.25).unwrap().to_string(),
            "7.25"
        );
        assert_eq!(
            format_positive_fx_rate(1.0 / 3500.0).unwrap().to_string(),
            "0.00028571"
        );
        assert!(format_positive_fx_rate(0.0).is_none());
        assert!(format_positive_fx_rate(-1.5).is_none());
        assert!(format_positive_fx_rate(f64::NAN).is_none());
        assert!(format_positive_fx_rate(f64::INFINITY).is_none());
    }

    #[test]
    fn build_quotes_leaves_missing_currencies_blank() {
        let mut api_rates = HashMap::new();
        api_rates.insert("USD".to_string(), 0.14);
        api_rates.insert("JPY".to_string(), 21.0);
        api_rates.insert("BADZERO".to_string(), 0.0);

        let targets = vec![
            "EUR".to_string(),
            "JPY".to_string(),
            "USD".to_string(),
            "XYZ".to_string(),
        ];

        let batch = build_quotes_from_base_rates(
            d(2026, 12, 7),
            "CNY",
            &targets,
            Some(PRIMARY_PROVIDER),
            &api_rates,
        );

        assert_eq!(batch.provider.as_deref(), Some(PRIMARY_PROVIDER));
        assert_eq!(batch.quotes_to_write.len(), 2);
        assert_eq!(batch.quotes_to_write[0].base, "JPY");
        assert_eq!(batch.quotes_to_write[0].quote, "CNY");
        assert_eq!(batch.quotes_to_write[0].source.as_deref(), Some(PRIMARY_PROVIDER));
        assert_eq!(batch.quotes_to_write[1].base, "USD");
        assert_eq!(batch.quotes_to_write[1].quote, "CNY");
        assert_eq!(batch.missing_currencies, vec!["EUR", "XYZ"]);
        assert_eq!(batch.rates.len(), 4);
        assert_eq!(batch.rates[0].currency, "EUR");
        assert_eq!(batch.rates[0].rate, None);
        assert_eq!(batch.rates[3].currency, "XYZ");
        assert_eq!(batch.rates[3].rate, None);
    }

    #[test]
    fn parses_open_er_api_and_frankfurter_payloads() {
        let ok = r#"{"result":"success","base_code":"CNY","rates":{"CNY":1,"USD":0.138,"EUR":0.129}}"#;
        let parsed = parse_open_er_api_body(ok).unwrap();
        match parsed {
            ProviderFetchOutcome::Rates(map) => {
                assert_eq!(map.get("USD"), Some(&0.138));
                assert_eq!(map.get("EUR"), Some(&0.129));
            }
            other => panic!("expected Rates, got {other:?}"),
        }

        let unsupported = r#"{"result":"error","error-type":"unsupported-code"}"#;
        assert_eq!(
            parse_open_er_api_body(unsupported).unwrap(),
            ProviderFetchOutcome::UnsupportedBaseCurrency
        );

        let ff = r#"{"amount":1.0,"base":"CNY","date":"2026-12-04","rates":{"USD":0.14991,"AUD":0.22823}}"#;
        match parse_frankfurter_body(ff).unwrap() {
            ProviderFetchOutcome::Rates(map) => {
                assert_eq!(map.get("USD"), Some(&0.14991));
                assert_eq!(map.get("AUD"), Some(&0.22823));
            }
            other => panic!("expected Rates, got {other:?}"),
        }
    }
}
