//! Immutable creation integer IDs (`EntityId(u64) <= 2^53 - 1`) and dense 4-byte hot-path indexes.
//!
//! Architectural invariant (§3.1):
//! - `EntityId(u64)` is strictly `<= 2^53 - 1` (JS `Number.MAX_SAFE_INTEGER`), human-readable in TOML,
//!   immutable across business date edits, and treated as an opaque unique `u64` on load (never parsed
//!   back as a business date).
//! - Default generator format: `YYYYMMDD` (8 digits) + `SSSSS` (day seconds `00000..=86399`, 5 digits)
//!   + `RRR` (random/monotonic `000..=999`, 3 digits), e.g. `2026051451234829`.
//! - Hot-path memory references use compact 4-byte `u32` newtypes (`TxIdx`, `PostingIdx`, `AccountId`, etc.).

use std::fmt;

use chrono::{Datelike, NaiveDate, Timelike, Utc};
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

/// Maximum JavaScript safe integer (`2^53 - 1 = 9_007_199_254_740_991`).
pub const MAX_SAFE_JS_INT: u64 = (1u64 << 53) - 1;

/// Errors returned by ID validation and generation.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum IdError {
    #[error("entity id {0} exceeds maximum safe JS integer (2^53 - 1 = {MAX_SAFE_JS_INT})")]
    ExceedsMaxSafeInt(u64),

    #[error("invalid creation year {0} for YYYYMMDDSSSSSRRR id format (must be in 1000..=9006)")]
    InvalidYear(i32),

    #[error("seconds since midnight {0} out of range (must be < 86400)")]
    InvalidDaySeconds(u32),
}

/// Immutable persistent entity identifier (`<= 2^53 - 1`), shared across transactions and balance assertions.
///
/// Treated strictly as an opaque unique `u64` on load — never parsed back into a business date.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[cfg_attr(feature = "specta", specta(transparent))]
#[repr(transparent)]
pub struct EntityId(u64);

/// Alias for transaction persistent ID.
pub type TxId = EntityId;
/// Alias for balance assertion persistent ID.
pub type BalanceId = EntityId;

impl EntityId {
    /// Sentinel value (`0`) representing an unassigned ID to be generated on create.
    pub const UNASSIGNED: Self = Self(0);

    /// Construct a validated `EntityId` ensuring `raw <= MAX_SAFE_JS_INT`.
    #[inline]
    pub const fn new(raw: u64) -> Result<Self, IdError> {
        if raw > MAX_SAFE_JS_INT {
            return Err(IdError::ExceedsMaxSafeInt(raw));
        }
        Ok(Self(raw))
    }

    /// Returns `true` if this is the unassigned (`0`) sentinel.
    #[inline]
    pub const fn is_unassigned(self) -> bool {
        self.0 == 0
    }

    /// Return the underlying raw `u64`.
    #[inline]
    pub const fn raw(self) -> u64 {
        self.0
    }
}

impl fmt::Display for EntityId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl TryFrom<u64> for EntityId {
    type Error = IdError;

    #[inline]
    fn try_from(value: u64) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<EntityId> for u64 {
    #[inline]
    fn from(value: EntityId) -> Self {
        value.0
    }
}

impl Serialize for EntityId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(self.0)
    }
}

impl<'de> Deserialize<'de> for EntityId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = u64::deserialize(deserializer)?;
        EntityId::new(raw).map_err(de::Error::custom)
    }
}

/// Deserializes `null` (or `0`) as [`EntityId::UNASSIGNED`], otherwise validates `<= MAX_SAFE_JS_INT`.
pub fn deserialize_entity_id_or_unassigned<'de, D>(deserializer: D) -> Result<EntityId, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<EntityId>::deserialize(deserializer)?.unwrap_or(EntityId::UNASSIGNED))
}

/// Default human-readable creation-timestamp ID generator (`YYYYMMDD` + `SSSSS` + `RRR`).
///
/// Guarantees monotonic uniqueness within the same process/second and strictly `<= 2^53 - 1`.
/// On high-frequency bursts (>1000 IDs in the same second, even at 23:59:59), cleanly rolls
/// seconds into the next valid calendar second/day so encoded timestamps remain valid.
#[derive(Clone, Debug)]
pub struct IdGenerator {
    last_date: Option<NaiveDate>,
    last_sec: u32,
    last_rrr: u16,
    prng_state: u64,
}

impl Default for IdGenerator {
    fn default() -> Self {
        Self::new()
    }
}

impl IdGenerator {
    /// Create a generator seeded from current clock nanoseconds (pure std, zero IO).
    pub fn new() -> Self {
        let seed = Utc::now()
            .timestamp_nanos_opt()
            .map(|n| n as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15);
        Self::with_seed(seed)
    }

    /// Create a deterministic generator with an explicit seed (useful for reproducible tests).
    pub const fn with_seed(seed: u64) -> Self {
        let initial = if seed == 0 {
            0x9E37_79B9_7F4A_7C15
        } else {
            seed
        };
        Self {
            last_date: None,
            last_sec: 0,
            last_rrr: 0,
            prng_state: initial,
        }
    }

    #[inline]
    fn next_rand_u64(&mut self) -> u64 {
        // SplitMix64 step — fast, tiny, zero extra deps.
        self.prng_state = self.prng_state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.prng_state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Generate the next `EntityId` for a specific creation date and day-seconds (`0..=86399`).
    ///
    /// Format: `YYYYMMDD * 100_000_000 + SSSSS * 1_000 + RRR`.
    /// Within the same second (or if clock moves backwards), monotonically increments `RRR`,
    /// rolling into the next valid second and calendar day on overflow past `86399_999`.
    pub fn next_at(
        &mut self,
        creation_date: NaiveDate,
        seconds_since_midnight: u32,
    ) -> Result<EntityId, IdError> {
        let year = creation_date.year();
        if !(1000..=9006).contains(&year) {
            return Err(IdError::InvalidYear(year));
        }
        if seconds_since_midnight >= 86_400 {
            return Err(IdError::InvalidDaySeconds(seconds_since_midnight));
        }

        let (eff_date, eff_sec, eff_rrr) = match self.last_date {
            Some(prev_date) if (creation_date, seconds_since_midnight) <= (prev_date, self.last_sec) => {
                let next_rrr = self.last_rrr + 1;
                if next_rrr < 1_000 {
                    (prev_date, self.last_sec, next_rrr)
                } else if self.last_sec + 1 < 86_400 {
                    (prev_date, self.last_sec + 1, 0)
                } else {
                    let next_day = prev_date
                        .succ_opt()
                        .ok_or(IdError::InvalidYear(prev_date.year()))?;
                    if next_day.year() > 9006 {
                        return Err(IdError::InvalidYear(next_day.year()));
                    }
                    (next_day, 0, 0)
                }
            }
            _ => {
                let rrr = (self.next_rand_u64() % 900) as u16;
                (creation_date, seconds_since_midnight, rrr)
            }
        };

        let yyyymmdd = (eff_date.year() as u64) * 10_000
            + (eff_date.month() as u64) * 100
            + (eff_date.day() as u64);
        let candidate = yyyymmdd * 100_000_000 + (eff_sec as u64) * 1_000 + (eff_rrr as u64);
        let id = EntityId::new(candidate)?;

        self.last_date = Some(eff_date);
        self.last_sec = eff_sec;
        self.last_rrr = eff_rrr;
        Ok(id)
    }

    /// Generate the next `EntityId` using the current UTC wall clock.
    pub fn next_now(&mut self) -> EntityId {
        let now = Utc::now();
        let date = now.date_naive();
        let secs = now.num_seconds_from_midnight().min(86_399);
        self.next_at(date, secs)
            .expect("current wall clock date is within 1000..=9006")
    }
}

macro_rules! define_u32_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[repr(transparent)]
        pub struct $name(pub u32);

        impl $name {
            #[inline]
            pub const fn new(raw: u32) -> Self {
                Self(raw)
            }

            #[inline]
            pub const fn as_u32(self) -> u32 {
                self.0
            }

            #[inline]
            pub const fn as_usize(self) -> usize {
                self.0 as usize
            }
        }

        impl From<u32> for $name {
            #[inline]
            fn from(value: u32) -> Self {
                Self(value)
            }
        }

        impl From<$name> for u32 {
            #[inline]
            fn from(value: $name) -> Self {
                value.0
            }
        }
    };
}

define_u32_id!(
    /// Dense 4-byte hot-path transaction array index (`TxIdx(u32)`).
    TxIdx
);
define_u32_id!(
    /// Dense 4-byte hot-path global posting index (`PostingIdx(u32)`).
    PostingIdx
);
define_u32_id!(
    /// Dense 4-byte hot-path balance assertion index (`BalanceIdx(u32)`).
    BalanceIdx
);
define_u32_id!(
    /// Interned 4-byte account identifier.
    AccountId
);
define_u32_id!(
    /// Interned 4-byte currency identifier.
    CurrencyId
);
define_u32_id!(
    /// Interned 4-byte payee identifier.
    PayeeId
);
define_u32_id!(
    /// Interned 4-byte tag identifier.
    TagId
);
define_u32_id!(
    /// Interned 4-byte project identifier.
    ProjectId
);
define_u32_id!(
    /// Interned 4-byte posting link identifier (`^rf-*`, `^inst-*`, etc.).
    LinkId
);

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::size_of;

    #[test]
    fn memory_sizes_match_spec() {
        assert_eq!(size_of::<EntityId>(), 8);
        assert_eq!(size_of::<TxIdx>(), 4);
        assert_eq!(size_of::<PostingIdx>(), 4);
        assert_eq!(size_of::<AccountId>(), 4);
        assert_eq!(size_of::<CurrencyId>(), 4);
        assert_eq!(size_of::<PayeeId>(), 4);
        assert_eq!(size_of::<TagId>(), 4);
        assert_eq!(size_of::<ProjectId>(), 4);
        assert_eq!(size_of::<LinkId>(), 4);
    }

    #[test]
    fn entity_id_safe_int_bounds() {
        assert!(EntityId::new(0).is_ok());
        assert!(EntityId::new(2026051451234829).is_ok());
        assert!(EntityId::new(MAX_SAFE_JS_INT).is_ok());
        assert_eq!(
            EntityId::new(MAX_SAFE_JS_INT + 1),
            Err(IdError::ExceedsMaxSafeInt(MAX_SAFE_JS_INT + 1))
        );

        // Serde rejects unsafe integers > 2^53 - 1
        let bad_json = format!("{}", MAX_SAFE_JS_INT + 1);
        assert!(serde_json::from_str::<EntityId>(&bad_json).is_err());
        let good_json = "2026051451234829";
        assert_eq!(
            serde_json::from_str::<EntityId>(good_json).unwrap().raw(),
            2026051451234829
        );
    }

    #[test]
    fn id_generator_format_and_monotonicity() {
        let mut gen = IdGenerator::with_seed(12345);
        let date = NaiveDate::from_ymd_opt(2026, 5, 14).unwrap();
        let id1 = gen.next_at(date, 51_234).unwrap();
        let id2 = gen.next_at(date, 51_234).unwrap();
        let id3 = gen.next_at(date, 51_235).unwrap();

        assert!(id1.raw() <= MAX_SAFE_JS_INT);
        assert!(id1.raw() >= 2_026_051_451_234_000 && id1.raw() <= 2_026_051_451_234_999);
        assert_eq!(id2.raw(), id1.raw() + 1);
        assert!(id3.raw() > id2.raw());
        assert!(id3.raw() >= 2_026_051_451_235_000 && id3.raw() <= 2_026_051_451_235_999);
    }
}
