//! Values as Kotlin sees them: a sealed class per datatype.

use atomic_lib::values::SubResource;
use atomic_lib::Value;

/// A property value. Links are subjects (strings).
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum AtomicValue {
    String {
        value: String,
    },
    Markdown {
        value: String,
    },
    Slug {
        value: String,
    },
    Uri {
        value: String,
    },
    /// `YYYY-MM-DD`.
    Date {
        value: String,
    },
    Integer {
        value: i64,
    },
    Float {
        value: f64,
    },
    Boolean {
        value: bool,
    },
    /// Unix milliseconds.
    Timestamp {
        value: i64,
    },
    /// A link to one resource.
    AtomicUrl {
        value: String,
    },
    /// Links to resources. Nested (anonymous) resources come back as JSON-AD.
    ResourceArray {
        value: Vec<String>,
    },
    /// JSON, as text.
    Json {
        value: String,
    },
    /// A datatype this binding does not model (yet), as text. Written back as
    /// a plain string.
    Other {
        value: String,
    },
}

/// One property and its value.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PropertyValue {
    pub property: String,
    pub value: AtomicValue,
}

impl AtomicValue {
    pub fn from_value(v: &Value) -> Self {
        match v {
            Value::String(s) => AtomicValue::String { value: s.clone() },
            Value::Markdown(s) => AtomicValue::Markdown { value: s.clone() },
            Value::Slug(s) => AtomicValue::Slug { value: s.clone() },
            Value::Uri(s) => AtomicValue::Uri { value: s.clone() },
            Value::Date(s) => AtomicValue::Date { value: s.clone() },
            Value::Integer(i) => AtomicValue::Integer { value: *i },
            Value::Float(f) => AtomicValue::Float { value: *f },
            Value::Boolean(b) => AtomicValue::Boolean { value: *b },
            Value::Timestamp(t) => AtomicValue::Timestamp { value: *t },
            Value::AtomicUrl(s) => AtomicValue::AtomicUrl {
                value: s.to_string(),
            },
            Value::ResourceArray(items) => AtomicValue::ResourceArray {
                value: items
                    .iter()
                    .map(|i| match i {
                        SubResource::Subject(s) => s.to_string(),
                        other => Value::NestedResource(other.clone()).to_string(),
                    })
                    .collect(),
            },
            Value::Json(j) => AtomicValue::Json {
                value: j.to_string(),
            },
            other => AtomicValue::Other {
                value: other.to_string(),
            },
        }
    }

    pub fn into_value(self) -> Value {
        match self {
            AtomicValue::String { value } | AtomicValue::Other { value } => Value::String(value),
            AtomicValue::Markdown { value } => Value::Markdown(value),
            AtomicValue::Slug { value } => Value::Slug(value),
            AtomicValue::Uri { value } => Value::Uri(value),
            AtomicValue::Date { value } => Value::Date(value),
            AtomicValue::Integer { value } => Value::Integer(value),
            AtomicValue::Float { value } => Value::Float(value),
            AtomicValue::Boolean { value } => Value::Boolean(value),
            AtomicValue::Timestamp { value } => Value::Timestamp(value),
            AtomicValue::AtomicUrl { value } => Value::AtomicUrl(value.into()),
            AtomicValue::ResourceArray { value } => Value::ResourceArray(
                value
                    .into_iter()
                    .map(|s| SubResource::Subject(s.into()))
                    .collect(),
            ),
            AtomicValue::Json { value } => serde_json::from_str(&value)
                .map(Value::Json)
                .unwrap_or(Value::String(value)),
        }
    }
}
