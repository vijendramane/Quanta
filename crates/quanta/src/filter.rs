//! Metadata filters with a MongoDB-style JSON syntax.
//!
//! ```json
//! { "category": "docs" }                                  // equality
//! { "year": { "$gte": 2020, "$lt": 2025 } }               // ranges
//! { "tags": "rust" }                                      // array contains
//! { "lang": { "$in": ["en", "de"] } }                     // membership
//! { "author.name": "Ada" }                                // nested fields
//! { "$or": [ {"a": 1}, {"b": {"$exists": true}} ] }       // logic
//! { "$not": { "draft": true } }
//! ```
//!
//! Several keys in one object are combined with AND.
//! Supported operators: `$eq $ne $gt $gte $lt $lte $in $nin $exists $and $or $not`.
//! Comparisons only succeed between values of the same kind (numbers with
//! numbers, strings with strings); a missing field never matches anything but
//! `$ne`, `$nin` and `$exists: false`.

use serde_json::{Map, Value};

use crate::error::{Error, Result};

/// A parsed, ready-to-evaluate filter.
#[derive(Clone, Debug, PartialEq)]
pub enum Filter {
    /// Matches everything.
    All,
    /// Field equals value (or, for arrays, contains it).
    Eq(String, Value),
    /// Negation of [`Filter::Eq`].
    Ne(String, Value),
    /// Field greater than value.
    Gt(String, Value),
    /// Field greater than or equal to value.
    Gte(String, Value),
    /// Field less than value.
    Lt(String, Value),
    /// Field less than or equal to value.
    Lte(String, Value),
    /// Field equals one of the values.
    In(String, Vec<Value>),
    /// Field equals none of the values.
    Nin(String, Vec<Value>),
    /// Field presence.
    Exists(String, bool),
    /// All sub-filters match.
    And(Vec<Filter>),
    /// At least one sub-filter matches.
    Or(Vec<Filter>),
    /// Sub-filter does not match.
    Not(Box<Filter>),
}

impl Filter {
    /// Parse a filter from JSON text.
    pub fn parse_str(text: &str) -> Result<Self> {
        let v: Value =
            serde_json::from_str(text).map_err(|e| Error::InvalidFilter(e.to_string()))?;
        Self::parse(&v)
    }

    /// Parse a filter from a JSON value. `null` and `{}` match everything.
    pub fn parse(v: &Value) -> Result<Self> {
        match v {
            Value::Null => Ok(Filter::All),
            Value::Object(obj) => parse_object(obj),
            other => Err(Error::InvalidFilter(format!(
                "filter must be a JSON object, got {other}"
            ))),
        }
    }

    /// Evaluate against a record's metadata (`None` = record has no metadata).
    pub fn matches(&self, meta: Option<&Value>) -> bool {
        match self {
            Filter::All => true,
            Filter::Eq(path, v) => lookup(meta, path).is_some_and(|f| equals(f, v)),
            Filter::Ne(path, v) => !lookup(meta, path).is_some_and(|f| equals(f, v)),
            Filter::Gt(path, v) => compare_field(meta, path, v, |o| o.is_gt()),
            Filter::Gte(path, v) => compare_field(meta, path, v, |o| o.is_ge()),
            Filter::Lt(path, v) => compare_field(meta, path, v, |o| o.is_lt()),
            Filter::Lte(path, v) => compare_field(meta, path, v, |o| o.is_le()),
            Filter::In(path, vs) => {
                lookup(meta, path).is_some_and(|f| vs.iter().any(|v| equals(f, v)))
            }
            Filter::Nin(path, vs) => {
                !lookup(meta, path).is_some_and(|f| vs.iter().any(|v| equals(f, v)))
            }
            Filter::Exists(path, want) => lookup(meta, path).is_some() == *want,
            Filter::And(fs) => fs.iter().all(|f| f.matches(meta)),
            Filter::Or(fs) => fs.iter().any(|f| f.matches(meta)),
            Filter::Not(f) => !f.matches(meta),
        }
    }

    /// `true` when the filter accepts every record.
    pub fn is_all(&self) -> bool {
        matches!(self, Filter::All)
    }
}

fn parse_object(obj: &Map<String, Value>) -> Result<Filter> {
    let mut parts = Vec::new();
    for (key, val) in obj {
        match key.as_str() {
            "$and" | "$or" => {
                let arr = val.as_array().ok_or_else(|| {
                    Error::InvalidFilter(format!("{key} expects an array of filters"))
                })?;
                let subs = arr.iter().map(Filter::parse).collect::<Result<Vec<_>>>()?;
                parts.push(if key == "$and" {
                    Filter::And(subs)
                } else {
                    Filter::Or(subs)
                });
            }
            "$not" => parts.push(Filter::Not(Box::new(Filter::parse(val)?))),
            k if k.starts_with('$') => {
                return Err(Error::InvalidFilter(format!(
                    "unknown top-level operator {k}"
                )));
            }
            field => parts.push(parse_field(field, val)?),
        }
    }
    Ok(match parts.len() {
        0 => Filter::All,
        1 => parts.pop().expect("one element"),
        _ => Filter::And(parts),
    })
}

fn parse_field(field: &str, val: &Value) -> Result<Filter> {
    if field.is_empty() {
        return Err(Error::InvalidFilter("empty field name".into()));
    }
    let f = field.to_string();
    let Value::Object(ops) = val else {
        return Ok(Filter::Eq(f, val.clone()));
    };
    // An object whose keys are not operators is matched literally.
    if !ops.keys().any(|k| k.starts_with('$')) {
        return Ok(Filter::Eq(f, val.clone()));
    }
    let mut parts = Vec::new();
    for (op, arg) in ops {
        let list = || {
            arg.as_array()
                .cloned()
                .ok_or_else(|| Error::InvalidFilter(format!("{op} on {field:?} expects an array")))
        };
        parts.push(match op.as_str() {
            "$eq" => Filter::Eq(f.clone(), arg.clone()),
            "$ne" => Filter::Ne(f.clone(), arg.clone()),
            "$gt" => Filter::Gt(f.clone(), comparable(op, field, arg)?),
            "$gte" => Filter::Gte(f.clone(), comparable(op, field, arg)?),
            "$lt" => Filter::Lt(f.clone(), comparable(op, field, arg)?),
            "$lte" => Filter::Lte(f.clone(), comparable(op, field, arg)?),
            "$in" => Filter::In(f.clone(), list()?),
            "$nin" => Filter::Nin(f.clone(), list()?),
            "$exists" => Filter::Exists(
                f.clone(),
                arg.as_bool().ok_or_else(|| {
                    Error::InvalidFilter(format!("$exists on {field:?} expects true or false"))
                })?,
            ),
            other => {
                return Err(Error::InvalidFilter(format!(
                    "unknown operator {other} on {field:?}"
                )));
            }
        });
    }
    Ok(if parts.len() == 1 {
        parts.pop().expect("one element")
    } else {
        Filter::And(parts)
    })
}

fn comparable(op: &str, field: &str, v: &Value) -> Result<Value> {
    match v {
        Value::Number(_) | Value::String(_) => Ok(v.clone()),
        _ => Err(Error::InvalidFilter(format!(
            "{op} on {field:?} expects a number or string, got {v}"
        ))),
    }
}

/// Resolve a dotted path. A literal key containing dots wins over nesting.
fn lookup<'a>(meta: Option<&'a Value>, path: &str) -> Option<&'a Value> {
    let obj = meta?.as_object()?;
    if let Some(v) = obj.get(path) {
        return (!v.is_null()).then_some(v);
    }
    let mut cur = meta?;
    for part in path.split('.') {
        cur = cur.as_object()?.get(part)?;
    }
    (!cur.is_null()).then_some(cur)
}

/// Equality with numeric normalisation (1 == 1.0) and array containment.
fn equals(field: &Value, v: &Value) -> bool {
    if scalar_eq(field, v) {
        return true;
    }
    match field {
        Value::Array(items) if !v.is_array() => items.iter().any(|x| scalar_eq(x, v)),
        _ => false,
    }
}

fn scalar_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

fn compare_field(
    meta: Option<&Value>,
    path: &str,
    v: &Value,
    pred: impl Fn(std::cmp::Ordering) -> bool,
) -> bool {
    let Some(field) = lookup(meta, path) else {
        return false;
    };
    let cmp_one = |x: &Value| order(x, v).is_some_and(&pred);
    match field {
        Value::Array(items) => items.iter().any(cmp_one),
        other => cmp_one(other),
    }
}

fn order(a: &Value, b: &Value) -> Option<std::cmp::Ordering> {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64()?.partial_cmp(&y.as_f64()?),
        (Value::String(x), Value::String(y)) => Some(x.cmp(y)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn m(filter: Value, meta: Value) -> bool {
        Filter::parse(&filter).unwrap().matches(Some(&meta))
    }

    #[test]
    fn equality_and_implicit_and() {
        let doc = json!({"category": "docs", "year": 2024, "draft": false});
        assert!(m(json!({"category": "docs"}), doc.clone()));
        assert!(!m(json!({"category": "blog"}), doc.clone()));
        assert!(m(json!({"category": "docs", "year": 2024}), doc.clone()));
        assert!(!m(json!({"category": "docs", "year": 2023}), doc.clone()));
        assert!(m(json!({"year": 2024.0}), doc.clone()));
        assert!(m(json!({"draft": false}), doc));
    }

    #[test]
    fn ranges() {
        let doc = json!({"year": 2021, "name": "beta"});
        assert!(m(json!({"year": {"$gte": 2020, "$lt": 2022}}), doc.clone()));
        assert!(!m(json!({"year": {"$gt": 2021}}), doc.clone()));
        assert!(m(json!({"year": {"$lte": 2021}}), doc.clone()));
        assert!(m(json!({"name": {"$gt": "alpha"}}), doc.clone()));
        // Type mismatch never matches.
        assert!(!m(json!({"name": {"$gt": 5}}), doc));
    }

    #[test]
    fn membership_and_arrays() {
        let doc = json!({"lang": "en", "tags": ["rust", "db"], "scores": [3, 9]});
        assert!(m(json!({"lang": {"$in": ["de", "en"]}}), doc.clone()));
        assert!(!m(json!({"lang": {"$nin": ["de", "en"]}}), doc.clone()));
        assert!(m(json!({"tags": "rust"}), doc.clone()));
        assert!(!m(json!({"tags": "go"}), doc.clone()));
        assert!(m(json!({"tags": {"$in": ["go", "db"]}}), doc.clone()));
        assert!(m(json!({"scores": {"$gt": 5}}), doc.clone()));
        assert!(m(json!({"tags": ["rust", "db"]}), doc));
    }

    #[test]
    fn missing_fields_and_exists() {
        let doc = json!({"a": 1, "n": null});
        assert!(!m(json!({"b": 1}), doc.clone()));
        assert!(m(json!({"b": {"$ne": 1}}), doc.clone()));
        assert!(m(json!({"b": {"$exists": false}}), doc.clone()));
        assert!(m(json!({"a": {"$exists": true}}), doc.clone()));
        assert!(m(json!({"n": {"$exists": false}}), doc));
        assert!(!Filter::parse(&json!({"a": 1})).unwrap().matches(None));
        assert!(
            Filter::parse(&json!({"a": {"$exists": false}}))
                .unwrap()
                .matches(None)
        );
    }

    #[test]
    fn nested_paths() {
        let doc = json!({"author": {"name": "Ada", "age": 36}, "x.y": 5});
        assert!(m(json!({"author.name": "Ada"}), doc.clone()));
        assert!(m(json!({"author.age": {"$gt": 30}}), doc.clone()));
        assert!(m(json!({"x.y": 5}), doc.clone()));
        assert!(m(json!({"author": {"name": "Ada", "age": 36}}), doc));
    }

    #[test]
    fn logic() {
        let doc = json!({"a": 1, "b": 2});
        assert!(m(json!({"$or": [{"a": 5}, {"b": 2}]}), doc.clone()));
        assert!(!m(json!({"$and": [{"a": 1}, {"b": 3}]}), doc.clone()));
        assert!(m(json!({"$not": {"a": 5}}), doc.clone()));
        assert!(m(json!({}), doc.clone()));
        assert!(Filter::parse(&Value::Null).unwrap().is_all());
    }

    #[test]
    fn parse_errors() {
        for bad in [
            json!(5),
            json!({"$xor": []}),
            json!({"a": {"$regex": "x"}}),
            json!({"a": {"$in": 5}}),
            json!({"a": {"$gt": true}}),
            json!({"a": {"$exists": "yes"}}),
            json!({"$or": {"a": 1}}),
        ] {
            assert!(Filter::parse(&bad).is_err(), "{bad}");
        }
        assert!(Filter::parse_str("{not json").is_err());
    }
}
