//! Shell arithmetic: `$(( ))`, `(( ))` and `let`. 64-bit integers, the C
//! operators, variables by name, and assignment.

// Numbers here come from the script: nothing may wrap or panic.
#![deny(clippy::arithmetic_side_effects)]

use std::cell::Cell;

/// Where arithmetic reads and writes variables.
pub trait Vars {
    fn get(&self, name: &str) -> Option<String>;
    fn set(&mut self, name: &str, value: String) -> Result<(), String>;
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(i64),
    Name(String),
    Op(&'static str),
}

const OPS: [&str; 37] = [
    "<<=", ">>=", "**", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+=", "-=",
    "*=", "/=", "%=", "&=", "|=", "^=", "+", "-", "*", "/", "%", "<", ">", "!", "~", "&", "|", "^",
    "?", ":", "=", ",",
];

fn lex(expr: &str) -> Result<Vec<Tok>, String> {
    // Counted in bytes first, so a huge value is not even walked.
    if expr.len() > MAX_CHARS.saturating_mul(4) || expr.chars().count() > MAX_CHARS {
        return Err(format!(
            "arithmetic: the expression is too long (more than {MAX_CHARS} characters)"
        ));
    }
    let chars: Vec<char> = expr.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    'outer: while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i = i.saturating_add(1);
            continue;
        }
        if c.is_ascii_digit() {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '#') {
                i = i.saturating_add(1);
            }
            let text: String = chars[start..i].iter().collect();
            out.push(Tok::Num(number(&text)?));
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i = i.saturating_add(1);
            }
            out.push(Tok::Name(chars[start..i].iter().collect()));
            continue;
        }
        if c == '(' || c == ')' {
            out.push(Tok::Op(if c == '(' { "(" } else { ")" }));
            i = i.saturating_add(1);
            continue;
        }
        for op in OPS {
            // The operators are ASCII, so their length in bytes is in chars.
            let end = i.saturating_add(op.len());
            if chars
                .get(i..end)
                .is_some_and(|found| found.iter().copied().eq(op.chars()))
            {
                out.push(Tok::Op(op));
                i = end;
                continue 'outer;
            }
        }
        return Err(format!("arithmetic: unexpected `{c}` in `{}`", shown(expr)));
    }
    Ok(out)
}

fn number(text: &str) -> Result<i64, String> {
    let bad = || format!("arithmetic: `{text}` is not a number");
    if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return i64::from_str_radix(hex, 16).map_err(|_| bad());
    }
    if let Some((base, digits)) = text.split_once('#') {
        let base: u32 = base.parse().map_err(|_| bad())?;
        if !(2..=36).contains(&base) {
            return Err(bad());
        }
        return i64::from_str_radix(digits, base).map_err(|_| bad());
    }
    // A leading zero is octal in bash; `08` and `09` (dates) are read as decimal here.
    if text.len() > 1 && text.starts_with('0') && text.chars().all(|c| ('0'..='7').contains(&c)) {
        return i64::from_str_radix(text, 8).map_err(|_| bad());
    }
    text.parse().map_err(|_| bad())
}

struct Eval<'a> {
    toks: Vec<Tok>,
    pos: usize,
    vars: &'a mut dyn Vars,
    /// How deep the evaluator has called itself, counted across the
    /// expressions that variables hold: one limit for all of it.
    depth: usize,
    /// How many variables deep this expression is (`a` holds `b + 1`).
    refs: usize,
    /// Characters of expressions that may still be read.
    work: &'a Cell<usize>,
}

/// How many characters of expressions one evaluation may read, with the
/// expressions its variables hold.
const MAX_WORK: usize = 1_000_000;

/// How many variables may refer to each other (`a='b+1' b='c+1'`).
const MAX_REFS: usize = 16;

/// The longest expression, in characters. A whole expression is one step of
/// the shell, so its size bounds how long that step takes.
pub const MAX_CHARS: usize = 10_000;

/// Why an expression has no value.
#[derive(Debug, PartialEq)]
pub enum Error {
    /// The expression is wrong (`1 +`, `1 / 0`): the command fails and the
    /// script goes on, as in bash.
    Bad(String),
    /// The expression is over a limit of the shell: the script stops.
    Limit(String),
}

/// Evaluates an expression; an empty one is 0.
pub fn eval(expr: &str, vars: &mut dyn Vars) -> Result<i64, Error> {
    let work = Cell::new(MAX_WORK);
    eval_at(expr, vars, 0, 0, &work).map_err(|message| {
        if message.contains(&super::too_deep()) || message.contains("too long") {
            Error::Limit(message)
        } else {
            Error::Bad(message)
        }
    })
}

fn eval_at(
    expr: &str,
    vars: &mut dyn Vars,
    depth: usize,
    refs: usize,
    work: &Cell<usize>,
) -> Result<i64, String> {
    if refs > MAX_REFS {
        return Err("arithmetic: variables refer to each other too deeply".into());
    }
    // Every expression that is read counts, the ones in variables as well:
    // `a='b+b+b'`, `b='c+c+c'`, ... is three times the work at every level.
    let Some(left) = work.get().checked_sub(expr.len().saturating_add(1)) else {
        return Err(format!(
            "arithmetic: too long: `{}` and the variables it reads hold more than {MAX_WORK} characters of expressions",
            shown(expr)
        ));
    };
    work.set(left);
    let toks = lex(expr)?;
    if toks.is_empty() {
        return Ok(0);
    }
    let mut eval = Eval {
        toks,
        pos: 0,
        vars,
        depth,
        refs,
        work,
    };
    let value = eval.comma()?;
    if eval.pos < eval.toks.len() {
        return Err(format!("arithmetic: syntax error in `{}`", shown(expr)));
    }
    Ok(value)
}

/// The start of an expression, for an error message.
fn shown(expr: &str) -> String {
    let mut text: String = expr.chars().take(60).collect();
    if text.len() < expr.len() {
        text.push_str("...");
    }
    text
}

impl Eval<'_> {
    fn peek_op(&self) -> Option<&'static str> {
        match self.toks.get(self.pos) {
            Some(Tok::Op(op)) => Some(op),
            _ => None,
        }
    }

    fn eat(&mut self, op: &str) -> bool {
        if self.peek_op() == Some(op) {
            self.pos = self.pos.saturating_add(1);
            true
        } else {
            false
        }
    }

    fn value_of(&mut self, name: &str) -> Result<i64, String> {
        match self.vars.get(name) {
            None => Ok(0),
            Some(text) if text.trim().is_empty() => Ok(0),
            Some(text) => match text.trim().parse::<i64>() {
                Ok(n) => Ok(n),
                Err(_) => eval_at(
                    &text,
                    self.vars,
                    self.depth,
                    self.refs.saturating_add(1),
                    self.work,
                ),
            },
        }
    }

    /// One level deeper: `assign`, `binary` and `unary` are how the evaluator
    /// calls itself (`a=a=1`, `2**2**2`, `!!1`, and `(` through all three).
    fn enter(&mut self) -> Result<(), String> {
        self.depth = self.depth.saturating_add(1);
        if self.depth > super::MAX_DEPTH {
            return Err(format!("arithmetic: {}", super::too_deep()));
        }
        Ok(())
    }

    fn comma(&mut self) -> Result<i64, String> {
        let mut value = self.assign()?;
        while self.eat(",") {
            value = self.assign()?;
        }
        Ok(value)
    }

    fn assign(&mut self) -> Result<i64, String> {
        self.enter()?;
        let value = self.assign_inner();
        self.depth = self.depth.saturating_sub(1);
        value
    }

    fn assign_inner(&mut self) -> Result<i64, String> {
        if let (Some(Tok::Name(name)), Some(Tok::Op(op))) = (
            self.toks.get(self.pos).cloned(),
            self.toks.get(self.pos.saturating_add(1)).cloned(),
        ) {
            let binary = match op {
                "=" => Some(""),
                "+=" | "-=" | "*=" | "/=" | "%=" | "<<=" | ">>=" | "&=" | "|=" | "^=" => {
                    Some(op.strip_suffix('=').unwrap_or(op))
                }
                _ => None,
            };
            if let Some(binary) = binary {
                self.pos = self.pos.saturating_add(2);
                let right = self.assign()?;
                let value = if binary.is_empty() {
                    right
                } else {
                    let left = self.value_of(&name)?;
                    apply(binary, left, right)?
                };
                self.vars.set(&name, value.to_string())?;
                return Ok(value);
            }
        }
        self.ternary()
    }

    fn ternary(&mut self) -> Result<i64, String> {
        let cond = self.binary(0)?;
        if self.eat("?") {
            let yes = self.assign()?;
            if !self.eat(":") {
                return Err("arithmetic: `?` without `:`".into());
            }
            let no = self.assign()?;
            return Ok(if cond != 0 { yes } else { no });
        }
        Ok(cond)
    }

    fn binary(&mut self, min: u8) -> Result<i64, String> {
        self.enter()?;
        let value = self.binary_inner(min);
        self.depth = self.depth.saturating_sub(1);
        value
    }

    fn binary_inner(&mut self, min: u8) -> Result<i64, String> {
        let mut left = self.unary()?;
        while let Some(op) = self.peek_op() {
            let Some(prec) = precedence(op) else { break };
            if prec < min {
                break;
            }
            self.pos = self.pos.saturating_add(1);
            // `**` binds to the right.
            let right = self.binary(if op == "**" {
                prec
            } else {
                prec.saturating_add(1)
            })?;
            left = apply(op, left, right)?;
        }
        Ok(left)
    }

    fn unary(&mut self) -> Result<i64, String> {
        self.enter()?;
        let value = self.unary_inner();
        self.depth = self.depth.saturating_sub(1);
        value
    }

    fn unary_inner(&mut self) -> Result<i64, String> {
        if self.eat("!") {
            return Ok(i64::from(self.unary()? == 0));
        }
        if self.eat("-") {
            return Ok(self.unary()?.wrapping_neg());
        }
        if self.eat("+") {
            return self.unary();
        }
        if self.eat("~") {
            return Ok(!self.unary()?);
        }
        for (op, delta) in [("++", 1), ("--", -1)] {
            if self.eat(op) {
                let Some(Tok::Name(name)) = self.toks.get(self.pos).cloned() else {
                    return Err(format!("arithmetic: `{op}` needs a variable"));
                };
                self.pos = self.pos.saturating_add(1);
                let value = self.value_of(&name)?.wrapping_add(delta);
                self.vars.set(&name, value.to_string())?;
                return Ok(value);
            }
        }
        self.primary()
    }

    fn primary(&mut self) -> Result<i64, String> {
        match self.toks.get(self.pos).cloned() {
            Some(Tok::Num(n)) => {
                self.pos = self.pos.saturating_add(1);
                Ok(n)
            }
            Some(Tok::Name(name)) => {
                self.pos = self.pos.saturating_add(1);
                let value = self.value_of(&name)?;
                for (op, delta) in [("++", 1), ("--", -1)] {
                    if self.eat(op) {
                        self.vars
                            .set(&name, value.wrapping_add(delta).to_string())?;
                    }
                }
                Ok(value)
            }
            Some(Tok::Op("(")) => {
                self.pos = self.pos.saturating_add(1);
                let value = self.comma()?;
                if !self.eat(")") {
                    return Err("arithmetic: `(` without `)`".into());
                }
                Ok(value)
            }
            _ => Err("arithmetic: an operand is missing".into()),
        }
    }
}

fn precedence(op: &str) -> Option<u8> {
    Some(match op {
        "||" => 1,
        "&&" => 2,
        "|" => 3,
        "^" => 4,
        "&" => 5,
        "==" | "!=" => 6,
        "<" | ">" | "<=" | ">=" => 7,
        "<<" | ">>" => 8,
        "+" | "-" => 9,
        "*" | "/" | "%" => 10,
        "**" => 11,
        _ => return None,
    })
}

fn apply(op: &str, a: i64, b: i64) -> Result<i64, String> {
    Ok(match op {
        "+" => a.wrapping_add(b),
        "-" => a.wrapping_sub(b),
        "*" => a.wrapping_mul(b),
        "/" | "%" => {
            if b == 0 {
                return Err("arithmetic: division by 0".into());
            }
            if op == "/" {
                // `MIN / -1` does not fit; like the other operators, it wraps.
                a.checked_div(b).unwrap_or(i64::MIN)
            } else {
                a.checked_rem(b).unwrap_or(0)
            }
        }
        "**" => {
            if b < 0 {
                return Err("arithmetic: exponent less than 0".into());
            }
            a.wrapping_pow(u32::try_from(b).unwrap_or(u32::MAX))
        }
        // The count wraps at 64, as the processor does it.
        "<<" => a.wrapping_shl(b.rem_euclid(64) as u32),
        ">>" => a.wrapping_shr(b.rem_euclid(64) as u32),
        "<" => i64::from(a < b),
        ">" => i64::from(a > b),
        "<=" => i64::from(a <= b),
        ">=" => i64::from(a >= b),
        "==" => i64::from(a == b),
        "!=" => i64::from(a != b),
        "&" => a & b,
        "|" => a | b,
        "^" => a ^ b,
        "&&" => i64::from(a != 0 && b != 0),
        "||" => i64::from(a != 0 || b != 0),
        other => return Err(format!("arithmetic: unknown operator `{other}`")),
    })
}

#[cfg(test)]
#[allow(clippy::arithmetic_side_effects)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct Map(HashMap<String, String>);

    impl Vars for Map {
        fn get(&self, name: &str) -> Option<String> {
            self.0.get(name).cloned()
        }
        fn set(&mut self, name: &str, value: String) -> Result<(), String> {
            self.0.insert(name.into(), value);
            Ok(())
        }
    }

    #[test]
    fn evaluates() {
        let mut vars = Map(HashMap::from([
            ("n".into(), "5".into()),
            ("e".into(), "n + 1".into()),
        ]));
        let mut run = |e: &str| {
            eval(e, &mut vars).map_err(|e| match e {
                Error::Bad(message) | Error::Limit(message) => message,
            })
        };
        assert_eq!(run("1 + 2 * 3"), Ok(7));
        assert_eq!(run("(1 + 2) * 3"), Ok(9));
        assert_eq!(run("2 ** 3 ** 2"), Ok(512));
        assert_eq!(run("7 / 2"), Ok(3));
        assert_eq!(run("-7 % 3"), Ok(-1));
        assert_eq!(run("n * 2"), Ok(10));
        assert_eq!(run("e"), Ok(6));
        assert_eq!(run("unset_var + 1"), Ok(1));
        assert_eq!(run("n > 3 && n < 10"), Ok(1));
        assert_eq!(run("n == 5 ? 10 : 20"), Ok(10));
        assert_eq!(run("0x10 + 010 + 08"), Ok(32));
        assert_eq!(run(""), Ok(0));
        assert!(run("1 / 0").unwrap_err().contains("division"));
        assert!(run("1 +").is_err());
        assert!(run("1 $ 2").is_err());
    }

    #[test]
    fn assigns() {
        let mut vars = Map(HashMap::new());
        assert_eq!(eval("i = 3", &mut vars), Ok(3));
        assert_eq!(eval("i++", &mut vars), Ok(3));
        assert_eq!(eval("++i", &mut vars), Ok(5));
        assert_eq!(eval("i += 10, i * 2", &mut vars), Ok(30));
        assert_eq!(vars.0["i"], "15");
        vars.0.insert("a".into(), "a".into());
        assert!(matches!(eval("a", &mut vars), Err(Error::Bad(m)) if m.contains("deeply")));
        // Nesting past the limit stops the script; it does not overflow.
        let deep = format!("{}1", "!".repeat(100_000));
        assert!(matches!(eval(&deep, &mut vars), Err(Error::Limit(_))));
        let long = "1+".repeat(MAX_CHARS);
        assert!(matches!(eval(&long, &mut vars), Err(Error::Limit(_))));
    }
}
