//! Zero-rounding exact decimal arithmetic (`ExactDecimal`) and IPC wire representation (`WireDecimal`).
//!
//! Architectural invariant (§1.1, §3.1):
//! - `ExactDecimal` stores `(mantissa: i128, scale: u8)` with `scale <= 18`.
//! - Recording and balance layers ONLY expose exact addition, subtraction, negation,
//!   zero/sign checks, and mathematical numeric equality/ordering.
//! - Multiplication and division are intentionally ABSENT from `ExactDecimal`.
//! - Silent rounding is impossible: scale alignment uses `i128::checked_mul`, and any
//!   overflow returns `Err(DecimalError::ArithmeticOverflow)`.

use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::str::FromStr;

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

/// Maximum supported decimal places (`0..=18`), covering fiat (0-2), funds (4), and crypto (18).
pub const MAX_SCALE: u8 = 18;

const POW10_I128: [i128; 19] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
    1_000_000_000,
    10_000_000_000,
    100_000_000_000,
    1_000_000_000_000,
    10_000_000_000_000,
    100_000_000_000_000,
    1_000_000_000_000_000,
    10_000_000_000_000_000,
    100_000_000_000_000_000,
    1_000_000_000_000_000_000,
];

const POW10_U128: [u128; 19] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
    1_000_000_000,
    10_000_000_000,
    100_000_000_000,
    1_000_000_000_000,
    10_000_000_000_000,
    100_000_000_000_000,
    1_000_000_000_000_000,
    10_000_000_000_000_000,
    100_000_000_000_000_000,
    1_000_000_000_000_000_000,
];

/// Errors returned by `ExactDecimal` construction, parsing, and arithmetic.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum DecimalError {
    #[error("decimal scale {scale} exceeds maximum allowed scale {max}")]
    ScaleExceedsMax { scale: usize, max: u8 },

    #[error("arithmetic overflow in ExactDecimal operation")]
    ArithmeticOverflow,

    #[error("invalid decimal string: {0:?}")]
    InvalidFormat(String),
}

/// Zero-rounding exact decimal number for double-entry accounting records.
///
/// Represents `mantissa * 10^(-scale)` where `0 <= scale <= 18`.
/// Intentionally exposes ONLY exact addition, subtraction, negation, sign/zero checks,
/// and semantic numeric comparison (`100 == 100.00`). No multiplication or division.
#[derive(Clone, Copy, Debug)]
pub struct ExactDecimal {
    mantissa: i128,
    scale: u8,
}

impl ExactDecimal {
    /// Exact zero with scale 0.
    pub const ZERO: Self = Self {
        mantissa: 0,
        scale: 0,
    };

    /// Construct from raw `(mantissa, scale)` validating `scale <= MAX_SCALE`.
    #[inline]
    pub const fn new(mantissa: i128, scale: u8) -> Result<Self, DecimalError> {
        if scale > MAX_SCALE {
            return Err(DecimalError::ScaleExceedsMax {
                scale: scale as usize,
                max: MAX_SCALE,
            });
        }
        Ok(Self { mantissa, scale })
    }

    /// Construct an integer `ExactDecimal` (scale 0) from `i64`.
    #[inline]
    pub const fn from_i64(value: i64) -> Self {
        Self {
            mantissa: value as i128,
            scale: 0,
        }
    }

    /// Construct an integer `ExactDecimal` (scale 0) from `i128`.
    #[inline]
    pub const fn from_i128(value: i128) -> Self {
        Self {
            mantissa: value,
            scale: 0,
        }
    }

    /// Raw unscaled mantissa.
    #[inline]
    pub const fn mantissa(self) -> i128 {
        self.mantissa
    }

    /// Decimal scale in `0..=18`.
    #[inline]
    pub const fn scale(self) -> u8 {
        self.scale
    }

    /// Returns `true` iff the numeric value is strictly zero (regardless of scale).
    #[inline]
    pub const fn is_zero(self) -> bool {
        self.mantissa == 0
    }

    /// Returns `true` iff the numeric value is strictly greater than zero.
    #[inline]
    pub const fn is_positive(self) -> bool {
        self.mantissa > 0
    }

    /// Returns `true` iff the numeric value is strictly less than zero.
    #[inline]
    pub const fn is_negative(self) -> bool {
        self.mantissa < 0
    }

    /// Strip lossless trailing fractional zeros (`100.00 -> 100`, `0.00 -> 0`).
    /// Never rounds or discards any non-zero digit.
    pub const fn normalize(self) -> Self {
        if self.mantissa == 0 {
            return Self::ZERO;
        }
        let mut m = self.mantissa;
        let mut s = self.scale;
        while s > 0 && m % 10 == 0 {
            m /= 10;
            s -= 1;
        }
        Self {
            mantissa: m,
            scale: s,
        }
    }

    /// Exact negation (`-self`), returning `Err(ArithmeticOverflow)` on `i128::MIN`.
    #[inline]
    pub fn checked_neg(self) -> Result<Self, DecimalError> {
        let mantissa = self
            .mantissa
            .checked_neg()
            .ok_or(DecimalError::ArithmeticOverflow)?;
        Ok(Self {
            mantissa,
            scale: self.scale,
        })
    }

    /// Exact absolute value, returning `Err(ArithmeticOverflow)` on `i128::MIN`.
    #[inline]
    pub fn checked_abs(self) -> Result<Self, DecimalError> {
        let mantissa: i128 = self
            .mantissa
            .checked_abs()
            .ok_or(DecimalError::ArithmeticOverflow)?;
        Ok(Self {
            mantissa,
            scale: self.scale,
        })
    }

    /// Align two decimals to `max(self.scale, rhs.scale)` without losing any digits.
    #[inline]
    fn align_pair(self, rhs: Self) -> Result<(i128, i128, u8), DecimalError> {
        let target_scale = if self.scale >= rhs.scale {
            self.scale
        } else {
            rhs.scale
        };
        let lhs_aligned = if self.scale == target_scale {
            self.mantissa
        } else {
            let factor = POW10_I128[(target_scale - self.scale) as usize];
            self.mantissa
                .checked_mul(factor)
                .ok_or(DecimalError::ArithmeticOverflow)?
        };
        let rhs_aligned = if rhs.scale == target_scale {
            rhs.mantissa
        } else {
            let factor = POW10_I128[(target_scale - rhs.scale) as usize];
            rhs.mantissa
                .checked_mul(factor)
                .ok_or(DecimalError::ArithmeticOverflow)?
        };
        Ok((lhs_aligned, rhs_aligned, target_scale))
    }

    /// Exact zero-rounding addition.
    ///
    /// Aligns to `max(self.scale, rhs.scale)` via `i128::checked_mul` and adds via `i128::checked_add`.
    /// Never discards low-order digits; overflows return `Err(DecimalError::ArithmeticOverflow)`.
    pub fn checked_add(self, rhs: Self) -> Result<Self, DecimalError> {
        let (a, b, scale) = self.align_pair(rhs)?;
        let mantissa = a
            .checked_add(b)
            .ok_or(DecimalError::ArithmeticOverflow)?;
        Ok(Self { mantissa, scale })
    }

    /// Exact zero-rounding subtraction.
    ///
    /// Aligns to `max(self.scale, rhs.scale)` via `i128::checked_mul` and subtracts via `i128::checked_sub`.
    /// Never discards low-order digits; overflows return `Err(DecimalError::ArithmeticOverflow)`.
    pub fn checked_sub(self, rhs: Self) -> Result<Self, DecimalError> {
        let (a, b, scale) = self.align_pair(rhs)?;
        let mantissa = a
            .checked_sub(b)
            .ok_or(DecimalError::ArithmeticOverflow)?;
        Ok(Self { mantissa, scale })
    }

    /// Parse an exact decimal string without any floating-point intermediates.
    ///
    /// Accepted syntax: `^[+-]?[0-9]+(\.[0-9]+)?$` (and `^[+-]?\.[0-9]+$`).
    /// Rejects whitespace, scientific notation, trailing dot (`"1."`), and scale > 18.
    pub fn parse(input: &str) -> Result<Self, DecimalError> {
        if input.is_empty() {
            return Err(DecimalError::InvalidFormat(input.to_string()));
        }

        let bytes = input.as_bytes();
        let (negative, unsigned) = match bytes[0] {
            b'-' => (true, &input[1..]),
            b'+' => (false, &input[1..]),
            _ => (false, input),
        };

        Self::parse_unsigned_with_sign(negative, unsigned, input)
    }

    pub(crate) fn parse_unsigned_with_sign(
        negative: bool,
        unsigned: &str,
        full_input: &str,
    ) -> Result<Self, DecimalError> {
        let bytes = unsigned.as_bytes();
        if bytes.is_empty() {
            return Err(DecimalError::InvalidFormat(full_input.to_string()));
        }

        let mut idx = 0usize;
        let mut seen_dot = false;
        let mut int_digits = 0usize;
        let mut frac_digits = 0usize;
        let mut mantissa: i128 = 0;

        while idx < bytes.len() {
            let b = bytes[idx];
            idx += 1;
            match b {
                b'0'..=b'9' => {
                    let digit = (b - b'0') as i128;
                    if seen_dot {
                        frac_digits += 1;
                        if frac_digits > MAX_SCALE as usize {
                            return Err(DecimalError::ScaleExceedsMax {
                                scale: frac_digits,
                                max: MAX_SCALE,
                            });
                        }
                    } else {
                        int_digits += 1;
                    }
                    mantissa = mantissa
                        .checked_mul(10)
                        .ok_or(DecimalError::ArithmeticOverflow)?;
                    mantissa = if negative {
                        mantissa
                            .checked_sub(digit)
                            .ok_or(DecimalError::ArithmeticOverflow)?
                    } else {
                        mantissa
                            .checked_add(digit)
                            .ok_or(DecimalError::ArithmeticOverflow)?
                    };
                }
                b'.' => {
                    if seen_dot {
                        return Err(DecimalError::InvalidFormat(full_input.to_string()));
                    }
                    seen_dot = true;
                }
                _ => {
                    return Err(DecimalError::InvalidFormat(full_input.to_string()));
                }
            }
        }

        if (int_digits == 0 && frac_digits == 0) || (seen_dot && frac_digits == 0) {
            return Err(DecimalError::InvalidFormat(full_input.to_string()));
        }

        Ok(Self {
            mantissa,
            scale: frac_digits as u8,
        })
    }

    pub(crate) fn fmt_unsigned_abs(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let abs_val: u128 = self.mantissa.unsigned_abs();
        if self.scale == 0 {
            return write!(f, "{abs_val}");
        }

        let divisor = POW10_U128[self.scale as usize];
        let int_part = abs_val / divisor;
        let frac_part = abs_val % divisor;
        let width = self.scale as usize;
        write!(f, "{int_part}.{frac_part:0width$}")
    }

    /// Convert to `WireDecimal` string representation for IPC serialization.
    #[inline]
    pub fn to_wire(self) -> WireDecimal {
        WireDecimal(self.to_string())
    }
}

impl Default for ExactDecimal {
    fn default() -> Self {
        Self::ZERO
    }
}

impl PartialEq for ExactDecimal {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for ExactDecimal {}

impl PartialOrd for ExactDecimal {
    #[inline]
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ExactDecimal {
    /// Total exact mathematical ordering (so `100 == 100.00`, `-0.00 == 0`, etc.).
    ///
    /// Uses fast aligned `i128::checked_mul` comparison when it fits, and falls back
    /// to exact quotient + remainder comparison (guaranteed overflow-free since
    /// `|remainder| < 10^scale <= 10^18 << i128::MAX`) for extreme mantissas.
    fn cmp(&self, other: &Self) -> Ordering {
        if self.scale == other.scale {
            return self.mantissa.cmp(&other.mantissa);
        }

        // Fast sign comparison handles opposite signs and zero immediately.
        let s1 = self.mantissa.signum();
        let s2 = other.mantissa.signum();
        if s1 != s2 {
            return s1.cmp(&s2);
        }
        if s1 == 0 {
            return Ordering::Equal;
        }

        // Fast path: align via checked_mul.
        if let Ok((a, b, _)) = self.align_pair(*other) {
            return a.cmp(&b);
        }

        // Overflow-free exact fallback: split into integer part and fractional remainder.
        // Because both operands have the same non-zero sign and Rust `/` and `%` truncate
        // toward zero, `m = q * 10^s + r` with `|r| < 10^s` and `r` sharing the sign of `m`.
        let div1 = POW10_I128[self.scale as usize];
        let div2 = POW10_I128[other.scale as usize];
        let q1 = self.mantissa / div1;
        let q2 = other.mantissa / div2;
        match q1.cmp(&q2) {
            Ordering::Equal => {
                let r1 = self.mantissa % div1;
                let r2 = other.mantissa % div2;
                let max_scale = self.scale.max(other.scale);
                let r1_scaled = r1 * POW10_I128[(max_scale - self.scale) as usize];
                let r2_scaled = r2 * POW10_I128[(max_scale - other.scale) as usize];
                r1_scaled.cmp(&r2_scaled)
            }
            non_eq => non_eq,
        }
    }
}

impl Hash for ExactDecimal {
    /// Hash is consistent with numeric `Eq`: `100` and `100.00` hash identically.
    fn hash<H: Hasher>(&self, state: &mut H) {
        let norm = self.normalize();
        norm.mantissa.hash(state);
        norm.scale.hash(state);
    }
}

impl fmt::Display for ExactDecimal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.scale == 0 {
            return write!(f, "{}", self.mantissa);
        }

        let negative = self.mantissa < 0;
        let abs_val: u128 = self.mantissa.unsigned_abs();
        let divisor = POW10_U128[self.scale as usize];
        let int_part = abs_val / divisor;
        let frac_part = abs_val % divisor;
        let width = self.scale as usize;

        if negative {
            write!(f, "-{int_part}.{frac_part:0width$}")
        } else {
            write!(f, "{int_part}.{frac_part:0width$}")
        }
    }
}

impl FromStr for ExactDecimal {
    type Err = DecimalError;

    #[inline]
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl Serialize for ExactDecimal {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for ExactDecimal {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        ExactDecimal::parse(&s).map_err(de::Error::custom)
    }
}

/// Exact posting amount represented as a non-empty list of signed `ExactDecimal` terms
/// whose effective accounting value is always their exact checked sum.
///
/// Single-term postings store inline without heap allocation; multi-term expressions
/// (e.g. `"22.3 + 22.4"` or `"100 - 12.50 - 3.20"`) preserve their exact `Vec<ExactDecimal>`
/// terms across memory, IPC, and canonical TOML disk storage while caching the validated sum.
#[derive(Clone, Debug)]
pub struct PostingAmount {
    storage: PostingAmountStorage,
}

#[derive(Clone, Debug)]
enum PostingAmountStorage {
    Single(ExactDecimal),
    Multi(Box<(ExactDecimal, Vec<ExactDecimal>)>),
}

impl PostingAmount {
    /// Exact zero single-term posting amount.
    pub const ZERO: Self = Self {
        storage: PostingAmountStorage::Single(ExactDecimal::ZERO),
    };

    /// Construct a single-term posting amount without heap allocation.
    #[inline]
    pub const fn from_single(value: ExactDecimal) -> Self {
        Self {
            storage: PostingAmountStorage::Single(value),
        }
    }

    /// Construct a posting amount from a non-empty `Vec<ExactDecimal>` of signed terms.
    ///
    /// Computes and validates the exact left-to-right `checked_add` sum of all terms.
    /// Returns `Err(DecimalError::InvalidFormat)` if `terms` is empty, or
    /// `Err(DecimalError::ArithmeticOverflow)` if summing overflows `i128`.
    pub fn from_terms(terms: Vec<ExactDecimal>) -> Result<Self, DecimalError> {
        if terms.is_empty() {
            return Err(DecimalError::InvalidFormat(String::new()));
        }
        if terms.len() == 1 {
            return Ok(Self::from_single(terms[0]));
        }
        let mut sum = terms[0];
        for &term in &terms[1..] {
            sum = sum.checked_add(term)?;
        }
        Ok(Self {
            storage: PostingAmountStorage::Multi(Box::new((sum, terms))),
        })
    }

    /// Parse a single exact decimal or an addition/subtraction expression of signed exact decimals
    /// (e.g. `"-120.50"`, `"22.3 + 22.4"`, `"100 - 12.50 - 3.20"`, `"-22.3 - 22.4"`).
    ///
    /// Only exact `+` and `-` operators are allowed (never `*`, `/`, or parentheses).
    /// Horizontal ASCII spaces/tabs around operators are permitted; newlines are rejected.
    pub fn parse(input: &str) -> Result<Self, DecimalError> {
        let bytes = input.as_bytes();
        let mut idx = 0usize;
        let len = bytes.len();

        let skip_hws = |i: &mut usize| {
            while *i < len && matches!(bytes[*i], b' ' | b'\t') {
                *i += 1;
            }
        };

        skip_hws(&mut idx);
        if idx >= len {
            return Err(DecimalError::InvalidFormat(input.to_string()));
        }

        let mut terms: Vec<ExactDecimal> = Vec::new();

        loop {
            let negative = if terms.is_empty() {
                match bytes[idx] {
                    b'-' => {
                        idx += 1;
                        skip_hws(&mut idx);
                        true
                    }
                    b'+' => {
                        idx += 1;
                        skip_hws(&mut idx);
                        false
                    }
                    _ => false,
                }
            } else {
                match bytes[idx] {
                    b'+' => {
                        idx += 1;
                        skip_hws(&mut idx);
                        false
                    }
                    b'-' => {
                        idx += 1;
                        skip_hws(&mut idx);
                        true
                    }
                    _ => return Err(DecimalError::InvalidFormat(input.to_string())),
                }
            };

            if idx >= len || !matches!(bytes[idx], b'0'..=b'9' | b'.') {
                return Err(DecimalError::InvalidFormat(input.to_string()));
            }

            let start = idx;
            while idx < len && matches!(bytes[idx], b'0'..=b'9' | b'.') {
                idx += 1;
            }
            let token = &input[start..idx];
            let term = ExactDecimal::parse_unsigned_with_sign(negative, token, input)?;
            terms.push(term);

            skip_hws(&mut idx);
            if idx >= len {
                break;
            }
        }

        Self::from_terms(terms)
    }

    /// Borrow the underlying signed `ExactDecimal` terms (always length >= 1).
    #[inline]
    pub fn terms(&self) -> &[ExactDecimal] {
        match &self.storage {
            PostingAmountStorage::Single(d) => std::slice::from_ref(d),
            PostingAmountStorage::Multi(boxed) => &boxed.1,
        }
    }

    /// Consume and return the underlying `Vec<ExactDecimal>` terms.
    #[inline]
    pub fn into_terms(self) -> Vec<ExactDecimal> {
        match self.storage {
            PostingAmountStorage::Single(d) => vec![d],
            PostingAmountStorage::Multi(boxed) => boxed.1,
        }
    }

    /// Return the pre-validated exact sum of all terms in O(1).
    #[inline]
    pub fn sum(&self) -> ExactDecimal {
        match &self.storage {
            PostingAmountStorage::Single(d) => *d,
            PostingAmountStorage::Multi(boxed) => boxed.0,
        }
    }

    /// Returns `true` iff this posting amount has more than one term.
    #[inline]
    pub fn is_multi(&self) -> bool {
        matches!(self.storage, PostingAmountStorage::Multi(_))
    }

    /// Convert to canonical `WireDecimal` string representation for IPC serialization.
    #[inline]
    pub fn to_wire(&self) -> WireDecimal {
        WireDecimal(self.to_string())
    }
}

impl Default for PostingAmount {
    fn default() -> Self {
        Self::ZERO
    }
}

impl PartialEq for PostingAmount {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.terms() == other.terms()
    }
}

impl Eq for PostingAmount {}

impl Hash for PostingAmount {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.terms().hash(state);
    }
}

impl fmt::Display for PostingAmount {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let terms = self.terms();
        write!(f, "{}", terms[0])?;
        for term in &terms[1..] {
            if term.is_negative() {
                f.write_str(" - ")?;
                term.fmt_unsigned_abs(f)?;
            } else {
                f.write_str(" + ")?;
                write!(f, "{term}")?;
            }
        }
        Ok(())
    }
}

impl FromStr for PostingAmount {
    type Err = DecimalError;

    #[inline]
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl From<ExactDecimal> for PostingAmount {
    #[inline]
    fn from(value: ExactDecimal) -> Self {
        Self::from_single(value)
    }
}

impl TryFrom<Vec<ExactDecimal>> for PostingAmount {
    type Error = DecimalError;

    #[inline]
    fn try_from(terms: Vec<ExactDecimal>) -> Result<Self, Self::Error> {
        Self::from_terms(terms)
    }
}

impl Serialize for PostingAmount {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for PostingAmount {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        PostingAmount::parse(&s).map_err(de::Error::custom)
    }
}

/// Explicit string wrapper for Tauri IPC / wire boundary (`WireDecimal(String)`).
///
/// Guarantees decimal amounts cross Rust <-> TypeScript strictly as decimal strings
/// and never touch IEEE-754 `f64` / JS `Number`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(transparent)]
pub struct WireDecimal(pub String);

impl WireDecimal {
    pub fn new(s: impl Into<String>) -> Self {
        Self(s.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }

    pub fn to_exact(&self) -> Result<ExactDecimal, DecimalError> {
        ExactDecimal::parse(&self.0)
    }
}

impl fmt::Display for WireDecimal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<ExactDecimal> for WireDecimal {
    #[inline]
    fn from(value: ExactDecimal) -> Self {
        Self(value.to_string())
    }
}

impl From<&ExactDecimal> for WireDecimal {
    #[inline]
    fn from(value: &ExactDecimal) -> Self {
        Self(value.to_string())
    }
}

impl From<String> for WireDecimal {
    #[inline]
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<WireDecimal> for String {
    fn from(value: WireDecimal) -> Self {
        value.into_inner()
    }
}

impl From<&str> for WireDecimal {
    #[inline]
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl TryFrom<WireDecimal> for ExactDecimal {
    type Error = DecimalError;

    #[inline]
    fn try_from(value: WireDecimal) -> Result<Self, Self::Error> {
        ExactDecimal::parse(&value.0)
    }
}

impl TryFrom<&WireDecimal> for ExactDecimal {
    type Error = DecimalError;

    #[inline]
    fn try_from(value: &WireDecimal) -> Result<Self, Self::Error> {
        ExactDecimal::parse(&value.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::hash_map::DefaultHasher;

    fn hash_of<T: Hash>(v: &T) -> u64 {
        let mut h = DefaultHasher::new();
        v.hash(&mut h);
        h.finish()
    }

    #[test]
    fn parse_and_display_exact() {
        let cases = [
            "0",
            "0.00",
            "-120.50",
            "40.00",
            "0.000000000000000001",
            "-0.000000000000000001",
            "999999999999999999.123456789012345678",
        ];
        for s in cases {
            let d = ExactDecimal::parse(s).unwrap();
            assert_eq!(d.to_string(), s);
        }
        assert_eq!(ExactDecimal::parse("+42.5").unwrap().to_string(), "42.5");
        assert_eq!(ExactDecimal::parse(".25").unwrap().to_string(), "0.25");
        assert_eq!(ExactDecimal::parse("-.25").unwrap().to_string(), "-0.25");
        assert_eq!(ExactDecimal::parse("-0.00").unwrap(), ExactDecimal::ZERO);
    }

    #[test]
    fn reject_invalid_and_scale_overflow() {
        assert!(matches!(
            ExactDecimal::parse("0.0000000000000000001"),
            Err(DecimalError::ScaleExceedsMax { scale: 19, max: 18 })
        ));
        assert!(matches!(
            ExactDecimal::parse("1.0000000000000000000"),
            Err(DecimalError::ScaleExceedsMax { scale: 19, max: 18 })
        ));
        for bad in ["", "+", "-", ".", "1.", "1e5", " 10", "10 ", "1.2.3", "abc"] {
            assert!(
                matches!(ExactDecimal::parse(bad), Err(DecimalError::InvalidFormat(_))),
                "expected InvalidFormat for {bad:?}"
            );
        }
    }

    #[test]
    fn zero_silent_rounding_eight_plus_tiny() {
        // Explicit check from design §3.1: `8 + 10^-18` must never silently round!
        let eight = ExactDecimal::parse("8").unwrap();
        let tiny = ExactDecimal::parse("0.000000000000000001").unwrap();
        let sum = eight.checked_add(tiny).unwrap();
        assert_eq!(sum.to_string(), "8.000000000000000001");
        assert_eq!(sum.checked_sub(eight).unwrap(), tiny);
        assert_eq!(sum.checked_sub(tiny).unwrap(), eight);
    }

    #[test]
    fn semantic_equality_ordering_and_hash() {
        let a = ExactDecimal::parse("100").unwrap();
        let b = ExactDecimal::parse("100.00").unwrap();
        let c = ExactDecimal::parse("100.000000000000000000").unwrap();
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_eq!(a, c);
        assert_eq!(hash_of(&a), hash_of(&b));
        assert_eq!(hash_of(&b), hash_of(&c));

        assert_eq!(
            ExactDecimal::parse("0").unwrap(),
            ExactDecimal::parse("-0.0000").unwrap()
        );
        assert_eq!(
            hash_of(&ExactDecimal::parse("0").unwrap()),
            hash_of(&ExactDecimal::parse("-0.0000").unwrap())
        );

        assert!(ExactDecimal::parse("-1.5").unwrap() < ExactDecimal::parse("-1.25").unwrap());
        assert!(ExactDecimal::parse("-2.1").unwrap() < ExactDecimal::parse("-1.9").unwrap());

        // Extreme values where aligned checked_mul would overflow, ensuring Ord never panics.
        let huge_int = ExactDecimal::new(i128::MAX, 0).unwrap();
        let huge_frac = ExactDecimal::new(i128::MAX, 18).unwrap();
        assert!(huge_int > huge_frac);
        assert!(huge_frac < huge_int);

        let min_int = ExactDecimal::new(i128::MIN, 0).unwrap();
        let min_frac = ExactDecimal::new(i128::MIN, 18).unwrap();
        assert!(min_int < min_frac);
        assert_eq!(min_int.checked_sub(min_int).unwrap(), ExactDecimal::ZERO);
        assert_eq!(min_int.checked_neg(), Err(DecimalError::ArithmeticOverflow));
    }

    #[test]
    fn overflow_returns_error_never_rounds() {
        let huge = ExactDecimal::new(i128::MAX, 0).unwrap();
        let tiny = ExactDecimal::parse("0.000000000000000001").unwrap();
        // Cannot represent i128::MAX + 10^-18 at scale 18 without losing digits -> MUST error!
        assert_eq!(huge.checked_add(tiny), Err(DecimalError::ArithmeticOverflow));
        assert_eq!(huge.checked_sub(tiny), Err(DecimalError::ArithmeticOverflow));

        let max_s18 = ExactDecimal::new(i128::MAX, 18).unwrap();
        assert_eq!(
            max_s18.checked_add(tiny),
            Err(DecimalError::ArithmeticOverflow)
        );
    }

    #[test]
    fn wire_decimal_and_serde_roundtrip() {
        let d = ExactDecimal::parse("-120.50").unwrap();
        let w: WireDecimal = d.into();
        assert_eq!(w.as_str(), "-120.50");
        assert_eq!(serde_json::to_string(&w).unwrap(), "\"-120.50\"");
        assert_eq!(serde_json::to_string(&d).unwrap(), "\"-120.50\"");

        let parsed: ExactDecimal = serde_json::from_str("\"-120.50\"").unwrap();
        assert_eq!(parsed, d);
        // Reject raw JSON numbers (floats/ints) to enforce string-only wire contract!
        assert!(serde_json::from_str::<ExactDecimal>("-120.50").is_err());
    }

    #[test]
    fn posting_amount_parse_sum_display_and_serde_roundtrip() {
        let single = PostingAmount::parse("-120.50").unwrap();
        assert!(!single.is_multi());
        assert_eq!(single.terms(), &[ExactDecimal::parse("-120.50").unwrap()]);
        assert_eq!(single.sum(), ExactDecimal::parse("-120.50").unwrap());
        assert_eq!(single.to_string(), "-120.50");

        let add = PostingAmount::parse("22.3 + 22.4").unwrap();
        assert!(add.is_multi());
        assert_eq!(
            add.terms(),
            &[
                ExactDecimal::parse("22.3").unwrap(),
                ExactDecimal::parse("22.4").unwrap(),
            ]
        );
        assert_eq!(add.sum(), ExactDecimal::parse("44.7").unwrap());
        assert_eq!(add.to_string(), "22.3 + 22.4");
        assert_ne!(add, PostingAmount::parse("44.7").unwrap());

        let compact = PostingAmount::parse("22.3+22.4-10.20").unwrap();
        assert_eq!(compact.to_string(), "22.3 + 22.4 - 10.20");
        assert_eq!(compact.sum().to_string(), "34.50");

        let neg_chain = PostingAmount::parse(" -22.3 - 22.4 + 5 ").unwrap();
        assert_eq!(neg_chain.to_string(), "-22.3 - 22.4 + 5");
        assert_eq!(neg_chain.sum().to_string(), "-39.7");

        let tiny = PostingAmount::parse("8 + 0.000000000000000001").unwrap();
        assert_eq!(tiny.sum().to_string(), "8.000000000000000001");
        assert_eq!(tiny.to_string(), "8 + 0.000000000000000001");

        // Extreme i128::MIN works both as leading term and subtracted term without overflow.
        let min_str = i128::MIN.to_string();
        let min_plus_one = PostingAmount::parse(&format!("{min_str} + 1")).unwrap();
        assert_eq!(min_plus_one.sum().mantissa(), i128::MIN + 1);
        assert_eq!(min_plus_one.to_string(), format!("{min_str} + 1"));

        let abs_min = min_str.strip_prefix('-').unwrap();
        let one_minus_abs_min = PostingAmount::parse(&format!("1 - {abs_min}")).unwrap();
        assert_eq!(one_minus_abs_min.sum().mantissa(), i128::MIN + 1);
        assert_eq!(one_minus_abs_min.to_string(), format!("1 - {abs_min}"));

        // Serde roundtrip preserves multi-term string and rejects raw JSON numbers.
        assert_eq!(serde_json::to_string(&add).unwrap(), "\"22.3 + 22.4\"");
        let rt: PostingAmount = serde_json::from_str("\"22.3 + 22.4\"").unwrap();
        assert_eq!(rt, add);
        assert!(serde_json::from_str::<PostingAmount>("44.7").is_err());

        // Reject invalid syntax, unsupported ops, and overflow.
        for bad in [
            "",
            "   ",
            "+",
            "-",
            "22.3 +",
            "22.3 -",
            "22.3 + -22.4",
            "22.3 -- 22.4",
            "22.3 ++ 22.4",
            "22.3 22.4",
            "22.3 * 2",
            "22.3 / 2",
            "(22.3 + 1)",
            "22.3\n+ 1",
            "1.",
            "1 + 2.",
        ] {
            assert!(
                matches!(PostingAmount::parse(bad), Err(DecimalError::InvalidFormat(_))),
                "expected InvalidFormat for {bad:?}"
            );
        }
        assert_eq!(
            PostingAmount::parse(&format!("{} + 1", i128::MAX)),
            Err(DecimalError::ArithmeticOverflow)
        );
        assert!(matches!(
            PostingAmount::from_terms(vec![]),
            Err(DecimalError::InvalidFormat(_))
        ));
    }
}
