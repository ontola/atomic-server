//! Values computed from a row rather than stored on it: a duration, an amount,
//! a days-since, a next-due date, "birthday within two weeks".
//!
//! The data-browser shows these as *computed columns*, but the store has to know
//! them too, so a total can sum one and a filter can narrow by one. An
//! [`Expression`] is a formula (parsed and evaluated by the `evalexpr` crate; we
//! have no parser of our own) plus a `vars` map binding the identifiers the
//! formula uses to property subjects:
//!
//! ```json
//! {"kind":"formula","formula":"coalesce(until, now()) - start",
//!  "vars":{"start":"https://…/start","until":"https://…/until"}}
//! ```
//!
//! Every variable is read as a number with [`value_as_number`] (a DATE is
//! midnight UTC in milliseconds). A property the row lacks is an *empty* value,
//! not an error, and any arithmetic on it makes the whole expression `None`: the
//! row contributes nothing, as a row without a stored value does. `coalesce`
//! is how a formula opts into a default. Variables are floats, but integer
//! literals stay integers, so write `1.0 / 2` rather than `1 / 2`.
//!
//! A variable can also read *through a reference*: `{"path": [project, rate]}`
//! reads `project` off the row, follows the resource it points to and reads
//! `rate` there ([`Binding::Path`], resolved by [`follow`]). And it can be
//! another formula over the same row ([`Binding::Formula`]), which is how one
//! computed column uses another without the store knowing about columns. A path
//! that cannot be followed (no value, a list of references, a resource the store
//! does not have or the reader may not see) is empty, like a missing property.
//!
//! Functions on top of evalexpr's builtins: `now()`, `coalesce(a, b, ..)`,
//! `if(test, a, b)` (where the test may also be a checkbox, read as a number),
//! `days(ms)` (whole days, floored), `addDays(ms, n)` and
//! `daysUntilAnniversary(date_ms)` (UTC; a Feb 29 date falls on Mar 1 in
//! non-leap years). The five original fixed kinds (`difference`, `elapsed`,
//! `daysSince`, `product`, `offset`) still deserialize, into the equivalent
//! formula, so stored Views keep working; see [`ExpressionSpec`].

use std::collections::BTreeMap;

use evalexpr::{
    ContextWithMutableFunctions, ContextWithMutableVariables, EvalexprError, Function,
    HashMapContext, Node, Value as EvalValue,
};

use crate::{
    aggregate::{civil_from_days, days_from_civil, value_as_number},
    Resource,
};

const DAY_MS: f64 = 86_400_000.0;

/// One side of a legacy expression: a property to read off the row, or a fixed
/// number so a rate needs no column of its own.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum Operand {
    Property(String),
    Literal(f64),
}

/// The wire form of an [`Expression`]: the formula, or one of the five fixed
/// kinds it replaced, which convert to a formula.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExpressionSpec {
    Formula {
        formula: String,
        #[serde(default)]
        vars: BTreeMap<String, Binding>,
    },
    /// `to - from`
    Difference { from: Operand, to: Operand },
    /// `(until ?? now) - from`
    Elapsed {
        from: Operand,
        #[serde(default)]
        until: Option<Operand>,
    },
    /// Whole days between `from` and now, floored.
    DaysSince { from: Operand },
    /// `a * b`
    Product { a: Operand, b: Operand },
    /// `from + days` days
    Offset { from: Operand, days: Operand },
}

/// The most properties one path may read, the row's own included: three
/// references followed. A longer one is rejected by [`Expression::validate`].
pub const MAX_PATH_LEN: usize = 4;

/// How deep formulas may use formulas, so a hand-written view cannot make
/// evaluation recurse without bound.
pub const MAX_NESTING: usize = 8;

/// The longest formula, in bytes. Formulas people write are a line or two.
pub const MAX_FORMULA_LEN: usize = 4096;

/// The most tokens (names, numbers, operators, brackets) in one formula.
///
/// `evalexpr` builds, evaluates and drops its operator tree recursively, one
/// stack frame per level, and a tree is never deeper than its formula has
/// tokens. So this bounds the recursion whatever the formula's shape: nested
/// brackets, a run of unary operators, or a long chain of binary ones. On a
/// 2 MiB stack (test profile) every shape still passes at 2048 levels and the
/// first one fails between 2048 and 4096, so 512 leaves a factor of four.
pub const MAX_FORMULA_TOKENS: usize = 512;

/// Parses `formula`, refusing one that is too long or has too many tokens
/// before `evalexpr` sees it.
fn parse_formula(formula: &str) -> Result<Node, String> {
    if formula.len() > MAX_FORMULA_LEN {
        return Err(format!(
            "The formula is too long (at most {MAX_FORMULA_LEN} characters)"
        ));
    }
    if count_tokens(formula) > MAX_FORMULA_TOKENS {
        return Err(format!(
            "The formula is too complex (at most {MAX_FORMULA_TOKENS} names, numbers and operators)"
        ));
    }
    evalexpr::build_operator_tree(formula).map_err(|e| e.to_string())
}

/// An upper bound on the tokens `evalexpr` makes of `formula`: a run of name
/// or number characters is one, every other character that is not white space
/// is one of its own.
fn count_tokens(formula: &str) -> usize {
    let mut tokens = 0;
    let mut in_word = false;
    for c in formula.chars() {
        let word = c.is_alphanumeric() || c == '_' || c == '.';
        if c.is_whitespace() {
            in_word = false;
        } else if !word {
            tokens += 1;
            in_word = false;
        } else if !in_word {
            tokens += 1;
            in_word = true;
        }
    }
    tokens
}

/// What a variable of a formula reads.
#[derive(Debug, Clone, PartialEq)]
pub enum Binding {
    /// Properties to read in turn: the first off the row, every next one off
    /// the resource the previous one refers to. One property is the common
    /// case, and is written as a plain string.
    Path(Vec<String>),
    /// Another formula over the same row: a computed column used by another.
    Formula(Box<Expression>),
}

impl Binding {
    pub fn property(property: impl Into<String>) -> Self {
        Binding::Path(vec![property.into()])
    }

    /// The key a caller that reads values itself (`evaluateFormula`) files a
    /// path's value under: the property subjects joined by a space, so a single
    /// property is keyed by its own subject.
    pub fn path_key(path: &[String]) -> String {
        path.join(" ")
    }
}

/// The stored forms of a [`Binding`]: a string (one property), `{"path": [..]}`,
/// or a nested expression.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
enum BindingWire {
    Property(String),
    Path { path: Vec<String> },
    Formula(Box<Expression>),
}

impl serde::Serialize for Binding {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            // A one-property path is written as the plain string it always was.
            Binding::Path(path) if path.len() == 1 => {
                BindingWire::Property(path[0].clone()).serialize(serializer)
            }
            Binding::Path(path) => BindingWire::Path { path: path.clone() }.serialize(serializer),
            Binding::Formula(expression) => {
                BindingWire::Formula(expression.clone()).serialize(serializer)
            }
        }
    }
}

impl<'de> serde::Deserialize<'de> for Binding {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match BindingWire::deserialize(deserializer)? {
            BindingWire::Property(property) => Binding::Path(vec![property]),
            BindingWire::Path { path } => Binding::Path(path),
            BindingWire::Formula(expression) => Binding::Formula(expression),
        })
    }
}

impl From<&str> for Binding {
    fn from(property: &str) -> Self {
        Binding::property(property)
    }
}

impl From<String> for Binding {
    fn from(property: String) -> Self {
        Binding::property(property)
    }
}

/// A value computed from a row. Always a formula plus its variable bindings.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(from = "ExpressionSpec", into = "ExpressionSpec")]
pub struct Expression {
    pub formula: String,
    /// Identifier used in the formula → what it reads.
    pub vars: BTreeMap<String, Binding>,
}

/// Reads `path` starting at `row`: every property but the last must hold a
/// single reference, which `load` turns into the next resource. `None` when a
/// hop has no value, holds a list or anything else that is not one reference,
/// or names a resource `load` does not give.
pub fn follow(
    row: &Resource,
    path: &[String],
    load: &dyn Fn(&str) -> Option<Resource>,
) -> Option<crate::Value> {
    let (last, hops) = path.split_last()?;
    let mut owned: Option<Resource> = None;

    for property in hops {
        let current = owned.as_ref().unwrap_or(row);
        let subject = match current.get(property).ok()? {
            crate::Value::AtomicUrl(subject) => subject.to_string(),
            crate::Value::NestedResource(crate::values::SubResource::Subject(subject)) => {
                subject.to_string()
            }
            crate::Value::String(s) | crate::Value::Uri(s) => s.clone(),
            // A list of references has no single next resource. Rollups over
            // one are a later step (planning/table-formulas.md).
            _ => return None,
        };
        owned = Some(load(&subject)?);
    }

    owned.as_ref().unwrap_or(row).get(last).ok().cloned()
}

impl From<Expression> for ExpressionSpec {
    fn from(e: Expression) -> Self {
        ExpressionSpec::Formula {
            formula: e.formula,
            vars: e.vars,
        }
    }
}

impl From<ExpressionSpec> for Expression {
    fn from(spec: ExpressionSpec) -> Self {
        let mut vars = BTreeMap::new();
        // Operands become `v0`, `v1`…, or a literal in the formula text.
        let mut operand = |op: Operand| match op {
            Operand::Literal(number) => format!("({number:?})"),
            Operand::Property(property) => {
                let name = format!("v{}", vars.len());
                vars.insert(name.clone(), Binding::property(property));
                name
            }
        };
        let formula = match spec {
            ExpressionSpec::Formula { formula, vars } => return Expression { formula, vars },
            ExpressionSpec::Difference { from, to } => {
                let (from, to) = (operand(from), operand(to));
                format!("{to} - {from}")
            }
            ExpressionSpec::Elapsed { from, until } => {
                let from = operand(from);
                match until {
                    Some(until) => format!("coalesce({}, now()) - {from}", operand(until)),
                    None => format!("now() - {from}"),
                }
            }
            ExpressionSpec::DaysSince { from } => format!("days(now() - {})", operand(from)),
            ExpressionSpec::Product { a, b } => {
                let (a, b) = (operand(a), operand(b));
                format!("{a} * {b}")
            }
            ExpressionSpec::Offset { from, days } => {
                let (from, days) = (operand(from), operand(days));
                format!("{from} + {days} * {DAY_MS:?}")
            }
        };

        Expression { formula, vars }
    }
}

/// A formula parsed once, to evaluate against many rows at one instant.
pub struct Compiled {
    tree: Node,
    vars: Vec<(String, Input)>,
    base: HashMapContext,
    tz_ms: f64,
}

/// A compiled [`Binding`].
enum Input {
    Read(Vec<String>),
    Formula(Box<Compiled>),
}

/// A function over numbers. An empty argument makes the result empty.
fn numeric(arity: usize, f: impl Fn(&[f64]) -> f64 + Clone + Send + Sync + 'static) -> Function {
    Function::new(move |argument| {
        let args: Vec<&EvalValue> = match argument {
            EvalValue::Tuple(items) => items.iter().collect(),
            single => vec![single],
        };
        if args.len() != arity {
            return Err(EvalexprError::CustomMessage(format!(
                "expected {arity} arguments, got {}",
                args.len()
            )));
        }
        let mut numbers = Vec::with_capacity(arity);
        for arg in args {
            match arg {
                EvalValue::Empty => return Ok(EvalValue::Empty),
                EvalValue::Int(i) => numbers.push(*i as f64),
                EvalValue::Float(f) => numbers.push(*f),
                EvalValue::Boolean(b) => numbers.push(f64::from(*b)),
                other => return Err(EvalexprError::expected_number(other.clone())),
            }
        }
        Ok(EvalValue::Float(f(&numbers)))
    })
}

fn is_leap(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Whole days from today to the next occurrence of `date_ms`'s month and day;
/// 0 when that is today. Days are the caller's: both the date and today are
/// placed in the zone `tz_ms` east of UTC, so a birthday does not move a day when
/// the clock passes UTC midnight.
fn days_until_anniversary(date_ms: f64, now_ms: f64, tz_ms: f64) -> f64 {
    let today = ((now_ms + tz_ms) / DAY_MS).floor() as i64;
    let (_, month, day) = civil_from_days(((date_ms + tz_ms) / DAY_MS).floor() as i64);
    let (year, _, _) = civil_from_days(today);
    let on = |y: i64| match (month, day) {
        (2, 29) if !is_leap(y) => days_from_civil(y, 3, 1),
        _ => days_from_civil(y, i64::from(month), i64::from(day)),
    };
    let mut next = on(year);

    if next < today {
        next = on(year + 1);
    }

    (next - today) as f64
}

/// The caller's clock: the instant "now" is, and the zone its calendar days are
/// in. A DATE has no zone; it is read as midnight in this one, so "today" and a
/// date stamped today agree on what day it is. A bare instant is UTC.
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    pub now_ms: i64,
    /// Minutes east of UTC, as `-new Date().getTimezoneOffset()` gives them.
    pub tz_offset_minutes: i64,
}

impl From<i64> for Clock {
    fn from(now_ms: i64) -> Self {
        Self {
            now_ms,
            tz_offset_minutes: 0,
        }
    }
}

fn base_context(clock: Clock) -> HashMapContext {
    let now = clock.now_ms as f64;
    let tz_ms = (clock.tz_offset_minutes * 60_000) as f64;
    let mut ctx = HashMapContext::new();
    let mut set = |name: &str, function: Function| {
        ctx.set_function(name.to_string(), function)
            .expect("functions can be set on a HashMapContext")
    };

    set("now", Function::new(move |_| Ok(EvalValue::Float(now))));
    set(
        "coalesce",
        Function::new(|argument| {
            Ok(match argument {
                EvalValue::Tuple(items) => items
                    .iter()
                    .find(|item| !matches!(item, EvalValue::Empty))
                    .cloned()
                    .unwrap_or(EvalValue::Empty),
                single => single.clone(),
            })
        }),
    );
    // evalexpr's own `if` takes only a boolean, but a checkbox is read as 1 or 0,
    // and as empty when nobody ticked it yet.
    set(
        "if",
        Function::new(|argument| {
            let mut args = argument.as_fixed_len_tuple(3)?;
            let holds = match &args[0] {
                EvalValue::Boolean(b) => *b,
                EvalValue::Float(f) => *f != 0.0,
                EvalValue::Int(i) => *i != 0,
                EvalValue::Empty => false,
                other => return Err(EvalexprError::expected_boolean(other.clone())),
            };
            Ok(args.swap_remove(if holds { 1 } else { 2 }))
        }),
    );
    set("days", numeric(1, |a| (a[0] / DAY_MS).floor()));
    set("addDays", numeric(2, |a| a[0] + a[1] * DAY_MS));
    set(
        "daysUntilAnniversary",
        numeric(1, move |a| days_until_anniversary(a[0], now, tz_ms)),
    );

    ctx
}

impl Compiled {
    /// A stored value as a number, with a DATE placed at midnight in the clock's
    /// zone rather than in UTC.
    pub fn instant(&self, value: &crate::Value) -> Option<f64> {
        let number = value_as_number(value)?;

        Some(match value {
            crate::Value::Date(_) => number - self.tz_ms,
            _ => number,
        })
    }

    /// This row's value; `read` reads a path of property subjects (usually
    /// just one) as a number. `None` for a missing input, an evaluation error,
    /// or a non-numeric result.
    pub fn evaluate(&self, read: &dyn Fn(&[String]) -> Option<f64>) -> Option<f64> {
        // A fresh context per row: evalexpr refuses to change a variable's type,
        // and a variable is `Empty` on one row and a float on the next.
        let mut ctx = self.base.clone();

        for (name, input) in &self.vars {
            let value = match input {
                Input::Read(path) => read(path),
                Input::Formula(compiled) => compiled.evaluate(read),
            };
            let value = value.map_or(EvalValue::Empty, EvalValue::Float);
            ctx.set_value(name.clone(), value).ok()?;
        }

        let number = match self.tree.eval_with_context(&ctx).ok()? {
            EvalValue::Int(i) => i as f64,
            EvalValue::Float(f) => f,
            EvalValue::Boolean(b) => f64::from(b),
            _ => return None,
        };

        number.is_finite().then_some(number)
    }

    /// This row's value, reading every path from the row itself; `load` gives
    /// the resource a reference points to, or `None` when it is not available.
    pub fn evaluate_row(
        &self,
        row: &Resource,
        load: &dyn Fn(&str) -> Option<Resource>,
    ) -> Option<f64> {
        self.evaluate(&|path| self.instant(&follow(row, path, load)?))
    }
}

impl Expression {
    /// Parse the formula for repeated evaluation at `clock` (a bare `now_ms` is
    /// UTC).
    pub fn compile(&self, clock: impl Into<Clock>) -> Result<Compiled, String> {
        self.compile_at(clock.into(), 0)
    }

    fn compile_at(&self, clock: Clock, depth: usize) -> Result<Compiled, String> {
        if depth > MAX_NESTING {
            return Err(format!("Formulas nest more than {MAX_NESTING} deep"));
        }

        let tree = parse_formula(&self.formula)?;
        let mut vars = Vec::with_capacity(self.vars.len());

        for (name, binding) in &self.vars {
            let input = match binding {
                Binding::Path(path) => Input::Read(path.clone()),
                Binding::Formula(expression) => {
                    Input::Formula(Box::new(expression.compile_at(clock, depth + 1)?))
                }
            };
            vars.push((name.clone(), input));
        }

        Ok(Compiled {
            tree,
            vars,
            base: base_context(clock),
            tz_ms: (clock.tz_offset_minutes * 60_000) as f64,
        })
    }

    /// This row's value, or `None` when an input it needs is missing — the same
    /// "doesn't contribute" a row without a stored value gets. Paths through a
    /// reference are empty here; see [`Expression::evaluate_with`].
    ///
    /// `now_ms` is passed in rather than read here so every row in one pass
    /// measures against the same instant, and so a caller (a browser, a test)
    /// can supply its own clock.
    pub fn evaluate(&self, resource: &Resource, clock: impl Into<Clock>) -> Option<f64> {
        self.evaluate_with(resource, clock, &|_| None)
    }

    /// [`Expression::evaluate`], following references with `load`.
    pub fn evaluate_with(
        &self,
        resource: &Resource,
        clock: impl Into<Clock>,
        load: &dyn Fn(&str) -> Option<Resource>,
    ) -> Option<f64> {
        self.compile(clock).ok()?.evaluate_row(resource, load)
    }

    /// Every path this expression reads, those of nested formulas included.
    pub fn paths(&self) -> Vec<&[String]> {
        let mut paths = Vec::new();

        for binding in self.vars.values() {
            match binding {
                Binding::Path(path) => paths.push(path.as_slice()),
                Binding::Formula(expression) => paths.extend(expression.paths()),
            }
        }

        paths
    }

    /// Whether this expression can measure against the present, so its value may
    /// keep changing on its own. Such a value can never be indexed — a filter on
    /// one has to be evaluated per query.
    ///
    /// `elapsed` counts even when it names an end column: whether a *row* uses
    /// the clock depends on whether that row has an end yet, which is the whole
    /// point of it (a timer entry that is still running).
    pub fn depends_on_now(&self) -> bool {
        let compact: String = self.formula.split_whitespace().collect();
        compact.contains("now(")
            || compact.contains("daysUntilAnniversary(")
            || self.vars.values().any(|binding| match binding {
                Binding::Formula(expression) => expression.depends_on_now(),
                Binding::Path(_) => false,
            })
    }

    /// Checks that the formula parses and uses only declared variables and known
    /// functions, with a message fit to show the person who wrote it.
    pub fn validate(&self) -> Result<(), String> {
        self.validate_at(0)
    }

    fn validate_at(&self, depth: usize) -> Result<(), String> {
        if depth > MAX_NESTING {
            return Err(format!(
                "Computed columns use each other more than {MAX_NESTING} deep"
            ));
        }

        let tree = parse_formula(&self.formula)?;
        let probe = base_context(0.into());

        for name in tree.iter_variable_identifiers() {
            if !self.vars.contains_key(name) {
                return Err(format!(
                    "Unknown name `{name}`: it is not one of the columns"
                ));
            }
        }

        for (name, binding) in &self.vars {
            // `project.rate` reads through a reference: evalexpr takes the dots
            // as part of one identifier.
            let valid = name.split('.').all(|part| {
                !part.is_empty()
                    && part
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
                    && !part.starts_with(|c: char| c.is_ascii_digit())
            });
            if !valid {
                return Err(format!(
                    "`{name}` is not a valid column name (use a-z, 0-9, _, and . to read through a reference)"
                ));
            }

            match binding {
                Binding::Path(path) if path.is_empty() => {
                    return Err(format!("`{name}` reads nothing"));
                }
                Binding::Path(path) if path.len() > MAX_PATH_LEN => {
                    return Err(format!(
                        "`{name}` follows {} references; at most {} are allowed",
                        path.len() - 1,
                        MAX_PATH_LEN - 1
                    ));
                }
                Binding::Path(_) => {}
                Binding::Formula(expression) => expression
                    .validate_at(depth + 1)
                    .map_err(|e| format!("In `{name}`: {e}"))?,
            }
        }

        // evalexpr accepts some incomplete input (`a +`) at parse time and finds
        // unknown functions only when calling them, so run it once with every
        // column at 1.
        let mut ctx = probe;
        for name in self.vars.keys() {
            ctx.set_value(name.clone(), EvalValue::Float(1.0))
                .map_err(|e| e.to_string())?;
        }
        tree.eval_with_context(&ctx).map_err(|e| e.to_string())?;

        Ok(())
    }
}

/// A constraint on a computed value: "logged more than an hour", "overdue by at
/// least a day".
///
/// The comparison is numeric, against the expression's own unit — milliseconds
/// for a duration, days for a days-since, an instant for a next-due date. A row
/// whose value can't be computed never matches: "overdue" is not a claim you can
/// make about a plant with no last-watered date.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ExpressionFilter {
    pub expression: Expression,
    #[serde(default)]
    pub operator: crate::storelike::FilterOperator,
    pub value: f64,
    /// The instant to measure "now" against, for the expressions that do. Set by
    /// the caller so a filter agrees with the cells it is filtering; every filter
    /// in one query should carry the same one.
    #[serde(default)]
    pub now_ms: Option<i64>,
    /// Minutes east of UTC the caller's calendar days are in; see [`Clock`].
    #[serde(default)]
    pub tz_offset_minutes: i64,
}

impl ExpressionFilter {
    /// Whether this row satisfies the constraint. Paths through a reference
    /// read as empty; see [`ExpressionFilter::matches_with`].
    pub fn matches(&self, resource: &Resource) -> bool {
        self.matches_with(resource, &|_| None)
    }

    /// Whether this row satisfies the constraint, following references with
    /// `load`.
    pub fn matches_with(
        &self,
        resource: &Resource,
        load: &dyn Fn(&str) -> Option<Resource>,
    ) -> bool {
        use crate::storelike::FilterOperator;

        let clock = Clock {
            now_ms: self.now_ms.unwrap_or_else(crate::utils::now),
            tz_offset_minutes: self.tz_offset_minutes,
        };

        let Some(value) = self.expression.evaluate_with(resource, clock, load) else {
            return false;
        };

        match self.operator {
            FilterOperator::GreaterThan => value > self.value,
            FilterOperator::GreaterThanOrEqual => value >= self.value,
            FilterOperator::LessThan => value < self.value,
            FilterOperator::LessThanOrEqual => value <= self.value,
            // Equality on a float is a trap, and a duration in milliseconds is
            // never typed exactly: treat it as "the same to the unit given".
            FilterOperator::Equal => (value - self.value).abs() < 1.0,
            // String operators mean nothing here. Matching everything would
            // silently widen a view the user thought they had narrowed.
            FilterOperator::StartsWith | FilterOperator::Contains => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{urls, Value};

    #[test]
    fn expression_filter_accepts_browser_operator_names() {
        use crate::storelike::FilterOperator;
        for (wire, expected) in [
            ("eq", FilterOperator::Equal),
            ("gt", FilterOperator::GreaterThan),
            ("gte", FilterOperator::GreaterThanOrEqual),
            ("lt", FilterOperator::LessThan),
            ("lte", FilterOperator::LessThanOrEqual),
        ] {
            let filter: ExpressionFilter = serde_json::from_value(serde_json::json!({
                "expression": {"kind": "difference", "from": START, "to": END},
                "operator": wire,
                "value": 1000
            }))
            .unwrap();
            assert_eq!(filter.operator, expected);
        }
    }

    /// A row with the given values, keyed by throwaway property subjects.
    fn row(values: &[(&str, Value)]) -> Resource {
        let mut resource = Resource::new("https://example.com/row".into());

        for (property, value) in values {
            resource
                .set_unsafe((*property).to_string(), value.clone())
                .unwrap();
        }

        resource
    }

    const START: &str = "https://example.com/start";
    const END: &str = "https://example.com/end";
    const QTY: &str = "https://example.com/qty";
    const PRICE: &str = "https://example.com/price";

    #[test]
    fn difference_is_the_span_between_two_instants() {
        let resource = row(&[
            (START, Value::Timestamp(1_000)),
            (END, Value::Timestamp(61_000)),
        ]);
        let expression = Expression::from(ExpressionSpec::Difference {
            from: Operand::Property(START.into()),
            to: Operand::Property(END.into()),
        });

        assert_eq!(expression.evaluate(&resource, 0), Some(60_000.0));
    }

    #[test]
    fn elapsed_runs_until_an_end_is_stamped() {
        let running = row(&[(START, Value::Timestamp(1_000))]);
        let stopped = row(&[
            (START, Value::Timestamp(1_000)),
            (END, Value::Timestamp(4_000)),
        ]);
        let expression = Expression::from(ExpressionSpec::Elapsed {
            from: Operand::Property(START.into()),
            until: Some(Operand::Property(END.into())),
        });

        // Still running: measured against the caller's clock...
        assert_eq!(expression.evaluate(&running, 6_000), Some(5_000.0));
        // ...and once stopped, the clock is irrelevant.
        assert_eq!(expression.evaluate(&stopped, 999_999), Some(3_000.0));
        assert!(expression.depends_on_now());
    }

    #[test]
    fn a_row_missing_an_argument_has_no_value() {
        let resource = row(&[(END, Value::Timestamp(61_000))]);
        let expression = Expression::from(ExpressionSpec::Difference {
            from: Operand::Property(START.into()),
            to: Operand::Property(END.into()),
        });

        // Not zero: a row that can't be computed must not add 0 to a sum.
        assert_eq!(expression.evaluate(&resource, 0), None);
    }

    #[test]
    fn product_multiplies_a_column_by_a_literal() {
        let resource = row(&[(QTY, Value::Integer(3))]);
        let expression = Expression::from(ExpressionSpec::Product {
            a: Operand::Property(QTY.into()),
            b: Operand::Literal(85.0),
        });

        assert_eq!(expression.evaluate(&resource, 0), Some(255.0));
        assert!(!expression.depends_on_now());
    }

    #[test]
    fn product_multiplies_two_columns() {
        let resource = row(&[(QTY, Value::Integer(4)), (PRICE, Value::Float(0.3))]);
        let expression = Expression::from(ExpressionSpec::Product {
            a: Operand::Property(QTY.into()),
            b: Operand::Property(PRICE.into()),
        });

        let value = expression.evaluate(&resource, 0).unwrap();
        assert!((value - 1.2).abs() < 1e-9, "4 × 0.30 is 1.20, got {value}");
    }

    #[test]
    fn days_since_counts_whole_days_and_goes_negative_for_the_future() {
        let resource = row(&[(START, Value::Timestamp(0))]);
        let expression = Expression::from(ExpressionSpec::DaysSince {
            from: Operand::Property(START.into()),
        });

        assert_eq!(
            expression.evaluate(&resource, 86_400_000 * 3 + 5_000),
            Some(3.0)
        );
        // A date in the future is "-1 days since", not 0: `floor`, never trunc.
        assert_eq!(expression.evaluate(&resource, -1_000), Some(-1.0));
        assert!(expression.depends_on_now());
    }

    #[test]
    fn offset_shifts_a_date_by_days() {
        // A DATE has no time of day, so it reads as midnight UTC.
        let resource = row(&[(START, Value::Date("2026-01-15".into()))]);
        let expression = Expression::from(ExpressionSpec::Offset {
            from: Operand::Property(START.into()),
            days: Operand::Literal(7.0),
        });

        let due = expression.evaluate(&resource, 0).unwrap() as i64;
        assert_eq!(due, days_to_millis("2026-01-22"));
    }

    #[test]
    fn a_date_column_can_be_a_durations_endpoint() {
        let resource = row(&[
            (START, Value::Date("2026-01-15".into())),
            (END, Value::Date("2026-01-17".into())),
        ]);
        let expression = Expression::from(ExpressionSpec::Difference {
            from: Operand::Property(START.into()),
            to: Operand::Property(END.into()),
        });

        assert_eq!(expression.evaluate(&resource, 0), Some(2.0 * 86_400_000.0));
    }

    #[test]
    fn legacy_shapes_convert_to_formulas() {
        let json = r#"{"kind":"elapsed","from":"https://example.com/start","until":null}"#;
        let expression: Expression = serde_json::from_str(json).unwrap();
        assert_eq!(expression.formula, "now() - v0");
        assert_eq!(expression.vars["v0"], Binding::property(START));

        // A literal number and a property subject share one field.
        let json = r#"{"kind":"product","a":"https://example.com/qty","b":85}"#;
        let expression: Expression = serde_json::from_str(json).unwrap();
        assert_eq!(expression.formula, "v0 * (85.0)");
        assert!(expression.validate().is_ok());
    }

    #[test]
    fn the_formula_shape_roundtrips() {
        let json = serde_json::json!({
            "kind": "formula",
            "formula": "coalesce(until, now()) - start",
            "vars": {"start": START, "until": END},
        });
        let expression: Expression = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&expression).unwrap(), json);
        assert!(expression.validate().is_ok());
        assert!(expression.depends_on_now());
    }

    fn formula(formula: &str, vars: &[(&str, &str)]) -> Expression {
        Expression {
            formula: formula.into(),
            vars: vars
                .iter()
                .map(|(k, v)| (k.to_string(), Binding::property(*v)))
                .collect(),
        }
    }

    fn day_ms(y: i64, m: i64, d: i64) -> i64 {
        crate::aggregate::days_from_civil(y, m, d) * 86_400_000
    }

    #[test]
    fn if_chooses_by_a_checkbox_or_a_comparison() {
        const DONE: &str = "https://example.com/done";
        let vars = [("done", DONE), ("qty", QTY)];
        let by_checkbox = formula("if(done, 0, qty * 2.0)", &vars);
        let by_comparison = formula("if(qty > 2.0, 1, 0)", &vars);
        assert!(by_checkbox.validate().is_ok());

        for (done, expected) in [
            (Some(true), 0.0),
            (Some(false), 6.0),
            // Never ticked: the row has no value for it.
            (None, 6.0),
        ] {
            let mut values = vec![(QTY, Value::Integer(3))];
            values.extend(done.map(|done| (DONE, Value::Boolean(done))));
            let resource = row(&values);
            assert_eq!(by_checkbox.evaluate(&resource, 0), Some(expected));
            assert_eq!(by_comparison.evaluate(&resource, 0), Some(1.0));
        }
    }

    #[test]
    fn coalesce_defaults_a_missing_end_to_now() {
        let expression = formula(
            "coalesce(until, now()) - start",
            &[("start", START), ("until", END)],
        );
        let running = row(&[(START, Value::Timestamp(1_000))]);
        assert_eq!(expression.evaluate(&running, 6_000), Some(5_000.0));
        assert_eq!(expression.evaluate(&row(&[]), 6_000), None);
    }

    #[test]
    fn birthdays_within_two_weeks() {
        let expression = formula("daysUntilAnniversary(birth) <= 14", &[("birth", START)]);
        let dec28 = row(&[(START, Value::Timestamp(day_ms(1990, 12, 28)))]);
        let jan5 = row(&[(START, Value::Timestamp(day_ms(1985, 1, 5)))]);
        let dec20 = day_ms(2026, 12, 20) + 5_000;

        // Dec 28 is 8 days after Dec 20; Jan 5 is 16 days after it (year wrap).
        assert_eq!(expression.evaluate(&dec28, dec20), Some(1.0));
        assert_eq!(expression.evaluate(&jan5, dec20), Some(0.0));
        let days = formula("daysUntilAnniversary(birth)", &[("birth", START)]);
        assert_eq!(days.evaluate(&dec28, dec20), Some(8.0));
        assert_eq!(days.evaluate(&jan5, dec20), Some(16.0));
        // Today is 0; the day after it is almost a year away.
        assert_eq!(days.evaluate(&dec28, day_ms(2026, 12, 28)), Some(0.0));
        assert_eq!(days.evaluate(&dec28, day_ms(2026, 12, 29)), Some(364.0));
        assert_eq!(days.evaluate(&row(&[]), dec20), None);
    }

    #[test]
    fn days_are_the_callers_not_utcs() {
        // Dec 28 00:30 in UTC+2 is still Dec 27 22:30 in UTC.
        let east = Clock {
            now_ms: day_ms(2026, 12, 27) + 22 * 3_600_000 + 30 * 60_000,
            tz_offset_minutes: 120,
        };
        let days = formula("daysUntilAnniversary(birth)", &[("birth", START)]);
        let date = row(&[(START, Value::Date("1990-12-28".into()))]);
        let late_utc = row(&[(
            START,
            Value::Timestamp(day_ms(1990, 12, 28) + 14 * 3_600_000),
        )]);

        // Today is Dec 28 there: a DATE birthday is today (the UTC reading says 1).
        assert_eq!(days.evaluate(&date, east), Some(0.0));
        assert_eq!(days.evaluate(&date, east.now_ms), Some(1.0));
        // A timestamp at 14:00 UTC is Dec 28 16:00 there, and 14:00 UTC is still
        // Dec 28 in UTC: floor, not round, so it is the same day both ways.
        assert_eq!(days.evaluate(&late_utc, east), Some(0.0));
        assert_eq!(days.evaluate(&late_utc, day_ms(2026, 12, 20)), Some(8.0));

        // A date stamped today is not "in a day" at 00:30 local.
        let since = formula("days(now() - d)", &[("d", START)]);
        assert_eq!(since.evaluate(&date_today_east(), east), Some(0.0));
    }

    /// 2026-12-28 as a DATE, read in UTC+2.
    fn date_today_east() -> Resource {
        row(&[(START, Value::Date("2026-12-28".into()))])
    }

    #[test]
    fn a_leap_day_falls_on_march_first_in_other_years() {
        let days = formula("daysUntilAnniversary(birth)", &[("birth", START)]);
        let leap = row(&[(START, Value::Timestamp(day_ms(2000, 2, 29)))]);

        assert_eq!(days.evaluate(&leap, day_ms(2027, 2, 20)), Some(9.0));
        assert_eq!(days.evaluate(&leap, day_ms(2028, 2, 20)), Some(9.0));
        // After Mar 1, the next one is the real Feb 29 in 2028.
        assert_eq!(days.evaluate(&leap, day_ms(2027, 3, 2)), Some(364.0));
    }

    #[test]
    fn validate_names_what_is_wrong() {
        let unknown = formula("nope + 1", &[("start", START)]);
        assert!(unknown.validate().unwrap_err().contains("nope"));
        let function = formula("frobnicate(start)", &[("start", START)]);
        assert!(function.validate().unwrap_err().contains("frobnicate"));
        assert!(formula("start +", &[("start", START)]).validate().is_err());
        let r = formula("min(start, 3.0) + days(start)", &[("start", START)]).validate();
        assert!(r.is_ok(), "{r:?}");
    }

    #[test]
    fn an_unknown_kind_is_rejected_rather_than_guessed() {
        let json = r#"{"kind":"regression","from":"x"}"#;
        assert!(serde_json::from_str::<Expression>(json).is_err());
        // Sanity: the property URL constant is a real one, so this test file
        // fails loudly if `urls` ever stops exporting it.
        assert!(!urls::DESCRIPTION.is_empty());
    }

    const PROJECT: &str = "https://example.com/project";
    const CLIENT: &str = "https://example.com/client";
    const RATE: &str = "https://example.com/rate";
    const HOURS: &str = "https://example.com/hours";

    /// A store of two resources a row can point at: a project, and its client.
    fn load(subject: &str) -> Option<Resource> {
        let mut resource = Resource::new(subject.into());
        match subject {
            "https://example.com/p1" => {
                resource
                    .set_unsafe(
                        CLIENT.into(),
                        Value::AtomicUrl("https://example.com/c1".into()),
                    )
                    .unwrap();
                resource
                    .set_unsafe(RATE.into(), Value::Integer(80))
                    .unwrap();
            }
            "https://example.com/c1" => {
                resource
                    .set_unsafe(RATE.into(), Value::Float(100.0))
                    .unwrap();
            }
            _ => return None,
        }
        Some(resource)
    }

    fn path(properties: &[&str]) -> Binding {
        Binding::Path(properties.iter().map(|p| p.to_string()).collect())
    }

    #[test]
    fn a_path_binding_roundtrips_and_a_plain_string_stays_one() {
        let json = serde_json::json!({
            "kind": "formula",
            "formula": "hours * project.client.rate",
            "vars": {
                "hours": HOURS,
                "project.client.rate": {"path": [PROJECT, CLIENT, RATE]},
            },
        });
        let expression: Expression = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(expression.vars["hours"], Binding::property(HOURS));
        assert_eq!(
            expression.vars["project.client.rate"],
            path(&[PROJECT, CLIENT, RATE])
        );
        assert_eq!(serde_json::to_value(&expression).unwrap(), json);
        assert!(expression.validate().is_ok());

        // A one-property path is written as the string older readers expect.
        let one = formula("a", &[]);
        let one = Expression {
            vars: [("a".to_string(), path(&[HOURS]))].into(),
            ..one
        };
        assert_eq!(
            serde_json::to_value(&one).unwrap()["vars"]["a"],
            serde_json::json!(HOURS)
        );
    }

    #[test]
    fn a_path_reads_through_references() {
        let row = row(&[
            (HOURS, Value::Integer(3)),
            (PROJECT, Value::AtomicUrl("https://example.com/p1".into())),
        ]);
        let expression = Expression {
            formula: "hours * project.client.rate + project.rate".into(),
            vars: [
                ("hours".to_string(), Binding::property(HOURS)),
                (
                    "project.client.rate".to_string(),
                    path(&[PROJECT, CLIENT, RATE]),
                ),
                ("project.rate".to_string(), path(&[PROJECT, RATE])),
            ]
            .into(),
        };

        assert_eq!(expression.evaluate_with(&row, 0, &load), Some(380.0));
        // Without a store to follow references in, the path is empty.
        assert_eq!(expression.evaluate(&row, 0), None);
    }

    #[test]
    fn a_path_that_cannot_be_followed_is_empty() {
        let expression = Expression {
            formula: "coalesce(project.rate, -1.0)".into(),
            vars: [("project.rate".to_string(), path(&[PROJECT, RATE]))].into(),
        };
        let gone = row(&[(PROJECT, Value::AtomicUrl("https://example.com/gone".into()))]);
        let none = row(&[]);
        let list = row(&[(
            PROJECT,
            Value::ResourceArray(vec![crate::values::SubResource::Subject(
                "https://example.com/p1".into(),
            )]),
        )]);

        for row in [gone, none, list] {
            assert_eq!(expression.evaluate_with(&row, 0, &load), Some(-1.0));
        }
    }

    /// A formula's size is bounded before it is parsed, whatever its shape,
    /// so parsing and evaluating one never runs out of stack. Checked on a
    /// thread with the stack a server worker has.
    #[test]
    fn a_formula_is_bounded_before_it_is_parsed() {
        let run = |formula: String| {
            std::thread::Builder::new()
                .stack_size(2 * 1024 * 1024)
                .spawn(move || {
                    let expression = Expression {
                        formula,
                        vars: BTreeMap::new(),
                    };
                    let valid = expression.validate();
                    let compiled = expression.compile(0).map(|c| c.evaluate(&|_| None));
                    assert_eq!(valid.is_ok(), compiled.is_ok());
                    compiled.map_err(|e| e.to_string())
                })
                .unwrap()
                .join()
                .expect("the thread finished")
        };

        // Far past any limit, in every shape that nests: refused, not parsed.
        let n = 200_000;
        for formula in [
            format!("{}1{}", "(".repeat(n), ")".repeat(n)),
            format!("{}1", "-".repeat(n)),
            format!("1{}", "+1".repeat(n)),
            format!("{}1{}", "abs(".repeat(n), ")".repeat(n)),
        ] {
            assert!(run(formula).unwrap_err().contains("too long"));
        }
        // Short enough, but more tokens than allowed.
        let n = MAX_FORMULA_TOKENS;
        for formula in [
            format!("{}1{}", "(".repeat(n), ")".repeat(n)),
            format!("{}1", "-".repeat(n)),
            format!("1{}", "+1".repeat(n)),
            format!("{}1", "a ".repeat(n)),
        ] {
            assert!(formula.len() <= MAX_FORMULA_LEN);
            assert!(run(formula).unwrap_err().contains("too complex"));
        }

        // At the limit it still works, with stack to spare.
        let n = MAX_FORMULA_TOKENS - 1;
        assert_eq!(run(format!("1{}", "+1".repeat(n / 2))), Ok(Some(256.0)));
        assert_eq!(run(format!("{}1", "-".repeat(n))), Ok(Some(-1.0)));
        let n = (MAX_FORMULA_TOKENS - 1) / 2;
        assert_eq!(
            run(format!("{}1{}", "(".repeat(n), ")".repeat(n))),
            Ok(Some(1.0))
        );

        assert_eq!(count_tokens("coalesce(until, now()) - start"), 10);
    }

    #[test]
    fn validate_limits_paths() {
        let long = Expression {
            formula: "a.b.c.d.e".into(),
            vars: [("a.b.c.d.e".to_string(), path(&[PROJECT; 5]))].into(),
        };
        assert!(long.validate().unwrap_err().contains("at most 3"));
        let dotted = Expression {
            formula: "a.b + 1".into(),
            vars: [("a.b".to_string(), path(&[PROJECT, RATE]))].into(),
        };
        assert!(dotted.validate().is_ok());
    }

    #[test]
    fn a_formula_can_use_another_formula() {
        let line = formula("hours * project.rate", &[("hours", HOURS)]);
        let line = Expression {
            vars: [
                ("hours".to_string(), Binding::property(HOURS)),
                ("project.rate".to_string(), path(&[PROJECT, RATE])),
            ]
            .into(),
            ..line
        };
        let with_vat = Expression {
            formula: "line_total * 1.21".into(),
            vars: [("line_total".to_string(), Binding::Formula(Box::new(line)))].into(),
        };
        let row = row(&[
            (HOURS, Value::Integer(2)),
            (PROJECT, Value::AtomicUrl("https://example.com/p1".into())),
        ]);

        let value = with_vat.evaluate_with(&row, 0, &load).unwrap();
        assert!((value - 193.6).abs() < 1e-9, "{value}");
        assert!(with_vat.validate().is_ok());
        assert!(!with_vat.depends_on_now());
        assert_eq!(with_vat.paths().len(), 2);

        // It roundtrips as a nested expression.
        let json = serde_json::to_value(&with_vat).unwrap();
        assert_eq!(json["vars"]["line_total"]["kind"], "formula");
        let back: Expression = serde_json::from_value(json).unwrap();
        assert_eq!(back, with_vat);

        // A nested formula that is wrong names the variable it sits in.
        let broken = Expression {
            formula: "x * 2".into(),
            vars: [(
                "x".to_string(),
                Binding::Formula(Box::new(formula("nope", &[]))),
            )]
            .into(),
        };
        assert!(broken.validate().unwrap_err().contains("In `x`"));
    }

    #[test]
    fn a_filter_reads_through_a_reference() {
        use crate::storelike::FilterOperator;
        let filter = ExpressionFilter {
            expression: Expression {
                formula: "project.rate".into(),
                vars: [("project.rate".to_string(), path(&[PROJECT, RATE]))].into(),
            },
            operator: FilterOperator::GreaterThan,
            value: 50.0,
            now_ms: Some(0),
            tz_offset_minutes: 0,
        };
        let row = row(&[(PROJECT, Value::AtomicUrl("https://example.com/p1".into()))]);
        assert!(filter.matches_with(&row, &load));
        assert!(!filter.matches(&row));
    }

    /// Stored formulas rely on how the formula engine reads them, so changing
    /// its version must not change any of these.
    #[test]
    fn formula_language_results_are_pinned() {
        let resource = row(&[(START, Value::Float(7.0)), (QTY, Value::Float(2.5))]);
        let vars = [("a", START), ("b", QTY), ("missing", END)];
        let table: &[(&str, Option<f64>)] = &[
            ("7 / 2", Some(3.0)),
            ("-7 / 2", Some(-3.0)),
            ("7.0 / 2", Some(3.5)),
            ("a / 2", Some(3.5)),
            ("7 % 3", Some(1.0)),
            ("-7 % 3", Some(-1.0)),
            ("a % b", Some(2.0)),
            ("2 ^ 3", Some(8.0)),
            ("2 ^ 3 ^ 2", Some(64.0)),
            ("-2 ^ 2", Some(-4.0)),
            ("2 ^ -1", Some(0.5)),
            ("-a + b", Some(-4.5)),
            ("2 + 3 * 4", Some(14.0)),
            ("a > b", Some(1.0)),
            ("a <= b", Some(0.0)),
            ("2 == 2.0", Some(0.0)),
            ("a != b && !(a < b)", Some(1.0)),
            ("a < b || false", Some(0.0)),
            ("min(3, 2.5, a)", Some(2.5)),
            ("max(3, 2.5, a)", Some(7.0)),
            ("min(3, 4) / 2", Some(1.0)),
            // `min` and `max` give back the winning argument, an int stays one.
            ("max(3, 2.5) / 2", Some(1.0)),
            ("floor(-b)", Some(-3.0)),
            ("round(b)", Some(3.0)),
            ("round(-b)", Some(-3.0)),
            ("ceil(b)", Some(3.0)),
            ("math::abs(-a)", Some(7.0)),
            ("math::sqrt(a + 2)", Some(3.0)),
            ("0x10 + 1", Some(17.0)),
            ("1e3", Some(1000.0)),
            ("1e3 / 3", Some(333.3333333333333)),
            ("a /* per week */ * 2", Some(14.0)),
            ("9223372036854775807 + 1", None),
            ("9223372036854775807 * 2", None),
            ("1 / 0", None),
            ("1 % 0", None),
            ("a / 0", None),
            ("nope + 1", None),
            ("missing", None),
            ("missing + 1", None),
            ("-missing", None),
            ("missing > 1", None),
        ];

        let wrong: Vec<String> = table
            .iter()
            .filter_map(|(text, expected)| {
                let actual = formula(text, &vars).evaluate(&resource, 0);
                (actual != *expected)
                    .then(|| format!("{text}: expected {expected:?}, got {actual:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    fn days_to_millis(date: &str) -> i64 {
        let value = Value::Date(date.into());
        value_as_number(&value).unwrap() as i64
    }
}
