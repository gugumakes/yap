//! NSH 0.11.1 adapters for the few shapes that cannot derive JsObject.
//! Keep runtime keys, presence rules and declared TypeScript in one place.

use ledger_app::dto::{JS_MAX_SAFE_INTEGER, validate_safe_int};
use ledger_core::EntityId;
use nsh_core::element::{JsHost, JsIn, JsKind, JsOwned, JsValue, PropError, TsTypes};

/// Non-negative integer strictly bounded by `JS_MAX_SAFE_INTEGER` (`2^53 - 1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SafeU64(pub u64);

impl SafeU64 {
    pub fn new(value: u64, field: &str) -> Result<Self, String> {
        validate_safe_int(value, field).map(Self)
    }

    pub(crate) fn entity(self, field: &str) -> Result<EntityId, String> {
        validate_safe_int(self.0, field)?;
        EntityId::try_from(self.0).map_err(|e| e.to_string())
    }

    // Absent IDs create records. Supplied IDs, including zero, retain their
    // existing EntityId semantics.
    pub(crate) fn entity_or_new(id: Option<Self>, field: &str) -> Result<EntityId, String> {
        id.unwrap_or(Self(0)).entity(field)
    }

    pub(crate) fn list<T: Into<u64>>(ids: Vec<T>, field: &str) -> Result<Vec<Self>, String> {
        ids.into_iter()
            .map(|id| Self::new(id.into(), field))
            .collect()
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

// NSH's 64-bit types accept integers that would round on return to JS.
// Check both directions, including writes of directly constructed values.
macro_rules! safe_integer {
    ($name:ident, $int:ty, $min:expr, $expected:literal) => {
        impl JsValue for $name {
            fn ts_type(_: &mut TsTypes) -> String {
                "number".into()
            }

            fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
                let n = value.as_number().ok_or_else(|| value.expected($expected))?;
                let bound = JS_MAX_SAFE_INTEGER as f64;
                if n.fract() != 0.0 || !($min..=bound).contains(&n) {
                    return Err(value
                        .expected(&format!("{} ({}..={JS_MAX_SAFE_INTEGER})", $expected, $min)));
                }
                Self::new(n as $int, "integer").map_err(PropError)
            }

            fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
                Self::new(self.0, "integer").map_err(PropError)?;
                Ok(JsOwned::new(host, host.new_number(self.0 as f64)))
            }
        }
    };
}
safe_integer!(SafeU64, u64, 0.0, "a safe non-negative integer");
safe_integer!(
    SafeI64,
    i64,
    -(JS_MAX_SAFE_INTEGER as f64),
    "a safe integer"
);

// NSH defaults normally treat null like undefined. Only an omitted key
// (or undefined) can use a default here. T decides if null is allowed.
pub(crate) fn read_field<T: JsValue>(
    value: JsIn<'_>,
    key: &str,
    default: impl FnOnce() -> Option<T>,
) -> Result<T, PropError> {
    let field = value.field(key)?;
    if field.get().kind() == JsKind::Undefined {
        return default().ok_or_else(|| PropError(format!("`{key}` is missing")));
    }
    T::from_js(field.get()).map_err(|e| PropError(format!("`{key}`: {e}")))
}

pub(crate) fn check_object(value: JsIn<'_>, allowed: &[&str]) -> Result<(), PropError> {
    if value.kind() != JsKind::Object {
        return Err(value.expected("an object"));
    }
    for key in value.keys()? {
        if !allowed.contains(&key.as_str()) {
            return Err(PropError(format!("unknown field `{key}`")));
        }
    }
    Ok(())
}

// Reuse native_objects! conversions. try_from is output-only. On input,
// a default makes a key optional, but only Option<T> accepts null.
// skip_none omits missing values when writing. On output-only shapes this
// also removes null from the field type, without losing nested declarations.
macro_rules! wire_object {
    (
        #[doc = $doc:literal]
        $(#[derive($extra:ident)])?
        $mode:ident $name:ident ($source:ident $dir:tt $dto:ty) {
            $( $(#[$skip:ident])? $field:ident $(as $key:literal)? : $ty:ty $(= $default:expr)? $(=> $expr:expr)?, )*
        }
    ) => {
        wire_object! {
            #[doc = $doc]
            $(#[derive($extra)])?
            $mode $name { $($(#[$skip])? $field $(as $key)? : $ty $(= $default)?,)* }
        }
        native_objects!(@convert $mode $name ($source $dir $dto) Self {
            $($field: native_objects!(@value $source.$field $(= $expr)?),)*
        });
    };

    (
        #[doc = $doc:literal]
        $(#[derive($($extra:ident),*)])?
        $mode:ident $name:ident {
            $( $(#[$skip:ident])? $field:ident $(as $key:literal)? : $ty:ty $(= $default:expr)?, )*
        }
    ) => {
        #[doc = $doc]
        #[derive(Debug, Clone, PartialEq, Eq $(, $($extra),*)?)]
        pub struct $name { $(pub $field: $ty,)* }

        impl JsValue for $name {
            fn ts_type(types: &mut TsTypes) -> String {
                if !nsh_core::element::DECLARATIONS {
                    return String::new();
                }
                types.declare(stringify!($name), |types| {
                    let mut declaration = format!("/** {} */\nexport interface {} {{\n", $doc.trim(), stringify!($name));
                    $(
                        let key = wire_object!(@key $field $($key)?);
                        let ty = <$ty>::ts_type(types);
                        let (suffix, ty) = wire_object!(@field $mode ty $($skip)? $(= $default)?);
                        declaration.push_str(&format!("  {key}{suffix}: {ty};\n"));
                    )*
                    declaration.push('}');
                    declaration
                })
            }

            fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
                wire_object!(@decode $mode $name value { $($field $(as $key)? $(= $default)?,)* })
            }

            fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
                let owned = JsOwned::new(host, host.new_object()?);
                let obj = owned.get().raw();
                $(
                    let key = wire_object!(@key $field $($key)?);
                    wire_object!(@write host obj key self.$field $($skip)?);
                )*
                Ok(owned)
            }
        }
    };

    (@key $field:ident) => { stringify!($field) };
    (@key $field:ident $key:literal) => { $key };
    (@field try_from $ty:ident skip_none) => { ("?", $ty.strip_suffix(" | null").unwrap_or(&$ty)) };
    (@field $mode:ident $ty:ident $($skip:ident)? = $default:expr) => { ("?", $ty) };
    (@field $mode:ident $ty:ident) => { ("", $ty) };

    (@decode try_from $name:ident $value:ident $fields:tt) => {
        Err($value.expected(concat!(stringify!($name), " is output-only")))
    };
    (@decode $mode:ident $name:ident $value:ident { $($field:ident $(as $key:literal)? $(= $default:expr)?,)* }) => {{
        crate::wire::check_object($value, &[$(wire_object!(@key $field $($key)?)),*])?;
        Ok(Self {
            $($field: wire_object!(@read $value (wire_object!(@key $field $($key)?)) $(= $default)? )?,)*
        })
    }};
    (@read $value:ident ($key:expr) = $default:expr) => {
        crate::wire::read_field($value, $key, || Some($default))
    };
    (@read $value:ident ($key:expr)) => { crate::wire::read_field($value, $key, || None) };
    (@write $host:ident $obj:ident $key:ident $this:ident.$field:ident skip_none) => {
        if let Some(item) = &$this.$field {
            $host.set_field($obj, $key, item.to_js($host)?.into_raw())?;
        }
    };
    (@write $host:ident $obj:ident $key:ident $this:ident.$field:ident) => {
        $host.set_field($obj, $key, $this.$field.to_js($host)?.into_raw())?;
    };
}

// The Rust DTO and the NSH enum have identical variants. Both directions
// are exhaustive, so adding a variant requires updating the declaration.
macro_rules! native_enums {
    ($(
        $(#[$meta:meta])*
        $name:ident ($dto:path) { $( $(#[$attr:meta])* $variant:ident ),+ $(,)? }
    )*) => {
        $(
            $(#[$meta])*
            #[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum)]
            pub enum $name { $($(#[$attr])* $variant),* }

            impl From<$dto> for $name {
                fn from(value: $dto) -> Self {
                    use $dto as Source;
                    match value { $(Source::$variant => Self::$variant,)* }
                }
            }
            impl From<$name> for $dto {
                fn from(value: $name) -> Self {
                    match value { $($name::$variant => Self::$variant,)* }
                }
            }
        )*
    };
}

// Ordinary inputs and outputs derive JsObject, including NSH's field metadata.
// By default, use Into on a field or the elements of its Option or Vec.
// A fallible mapping is explicit at the call site (safe integers, dates).
// All DTO-bound inputs have exact keys. Only reports containing floats
// opt out of Eq, like the underlying ledger DTOs.
macro_rules! native_objects {
    // These commands must always supply a checked snapshot version. Keep
    // Option<T> visible to JsObject for genuinely optional request fields.
    (writes { $(#[doc = $doc:literal] $name:ident {
        $($key:ident : $ty:ident $(<$inner:ty>)?),+ $(,)?
    })* }) => {
        native_objects! { requests { $(
            #[doc = $doc]
            pub struct $name {
                pub expected_version: SafeU64,
                $(pub $key: $ty $(<$inner>)?,)+
            }
        )* } }
    };
    // Request envelopes with no second DTO use the same exact decoder.
    (requests { $($item:item)* }) => {
        $(native_objects!(@struct => { $item });)*
    };
    ($(
        $(#[$meta:meta])*
        $mode:ident $name:ident ($source:ident $dir:tt $dto:ty) $([$float:ident])? {
            $( $(#[$prop:meta])* $field:ident : $ty:ident $(< $($param:ty),+ >)? $(= $expr:expr)?, )*
        }
    )*) => {
        $(
            native_objects!(@struct $dir $([$float])? {
                $(#[$meta])*
                pub struct $name { $($(#[$prop])* pub $field: $ty $(< $($param),+ >)?,)* }
            });

            native_objects!(@convert $mode $name ($source $dir $dto) Self {
                $($field: native_objects!(@value $source.$field : $ty $(= $expr)?),)*
            });
        )*
    };
    (@struct => { $($fields:tt)* }) => {
        #[derive(Debug, Clone, PartialEq, Eq, JsObject)]
        #[prop(exact)]
        $($fields)*
    };
    (@struct : { $($fields:tt)* }) => {
        #[derive(Debug, Clone, PartialEq, Eq, JsObject)]
        $($fields)*
    };
    (@struct : [float] { $($fields:tt)* }) => {
        #[derive(Debug, Clone, PartialEq, JsObject)]
        $($fields)*
    };
    (@value $source:ident.$field:ident $(: $ty:ident)? = $expr:expr) => { $expr };
    (@value $source:ident.$field:ident : Option) => { $source.$field.map(Into::into) };
    (@value $source:ident.$field:ident : Vec) => { crate::wire::map_all($source.$field) };
    (@value $source:ident.$field:ident $(: $ty:ident)?) => { $source.$field.into() };
    (@convert into $name:ident ($source:ident => $dto:ty) $body:expr) => {
        impl From<$name> for $dto {
            fn from($source: $name) -> Self { $body }
        }
    };
    (@convert try_into $name:ident ($source:ident => $dto:ty) $body:expr) => {
        impl TryFrom<$name> for $dto {
            type Error = String;
            fn try_from($source: $name) -> Result<Self, Self::Error> { Ok($body) }
        }
    };
    (@convert from $name:ident ($source:ident: $dto:ty) $body:expr) => {
        impl From<$dto> for $name {
            fn from($source: $dto) -> Self { $body }
        }
    };
    (@convert try_from $name:ident ($source:ident: $dto:ty) $body:expr) => {
        impl TryFrom<$dto> for $name {
            type Error = String;
            fn try_from($source: $dto) -> Result<Self, Self::Error> { Ok($body) }
        }
    };
}

pub(crate) fn map_all<T, U: From<T>>(items: Vec<T>) -> Vec<U> {
    items.into_iter().map(Into::into).collect()
}

pub(crate) fn try_all<T, U: TryFrom<T, Error = String>>(items: Vec<T>) -> Result<Vec<U>, String> {
    items.into_iter().map(TryInto::try_into).collect()
}
