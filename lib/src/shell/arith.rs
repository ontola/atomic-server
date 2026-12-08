//! Shell arithmetic: `$(( ))`, `(( ))` and `let`. 64-bit integers, the C
//! operators, variables by name, and assignment.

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
    let chars: Vec<char> = expr.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    'outer: while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '#') {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            out.push(Tok::Num(number(&text)?));
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            out.push(Tok::Name(chars[start..i].iter().collect()));
            continue;
        }
        if c == '(' || c == ')' {
            out.push(Tok::Op(if c == '(' { "(" } else { ")" }));
            i += 1;
            continue;
        }
        for op in OPS {
            if chars[i..].iter().take(op.len()).collect::<String>() == op {
                out.push(Tok::Op(op));
                i += op.len();
                continue 'outer;
            }
        }
        return Err(format!("arithmetic: unexpected `{c}` in `{expr}`"));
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
    depth: usize,
}

/// Evaluates an expression; an empty one is 0.
pub fn eval(expr: &str, vars: &mut dyn Vars) -> Result<i64, String> {
    eval_depth(expr, vars, 0)
}

fn eval_depth(expr: &str, vars: &mut dyn Vars, depth: usize) -> Result<i64, String> {
    if depth > 16 {
        return Err("arithmetic: variables refer to each other too deeply".into());
    }
    let toks = lex(expr)?;
    if toks.is_empty() {
        return Ok(0);
    }
    let mut eval = Eval {
        toks,
        pos: 0,
        vars,
        depth,
    };
    let value = eval.comma()?;
    if eval.pos < eval.toks.len() {
        return Err(format!("arithmetic: syntax error in `{expr}`"));
    }
    Ok(value)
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
            self.pos += 1;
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
                Err(_) => eval_depth(&text, self.vars, self.depth + 1),
            },
        }
    }

    fn comma(&mut self) -> Result<i64, String> {
        let mut value = self.assign()?;
        while self.eat(",") {
            value = self.assign()?;
        }
        Ok(value)
    }

    fn assign(&mut self) -> Result<i64, String> {
        if let (Some(Tok::Name(name)), Some(Tok::Op(op))) = (
            self.toks.get(self.pos).cloned(),
            self.toks.get(self.pos + 1).cloned(),
        ) {
            let binary = match op {
                "=" => Some(""),
                "+=" | "-=" | "*=" | "/=" | "%=" | "<<=" | ">>=" | "&=" | "|=" | "^=" => {
                    Some(&op[..op.len() - 1])
                }
                _ => None,
            };
            if let Some(binary) = binary {
                self.pos += 2;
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
        let mut left = self.unary()?;
        while let Some(op) = self.peek_op() {
            let Some(prec) = precedence(op) else { break };
            if prec < min {
                break;
            }
            self.pos += 1;
            // `**` binds to the right.
            let right = self.binary(if op == "**" { prec } else { prec + 1 })?;
            left = apply(op, left, right)?;
        }
        Ok(left)
    }

    fn unary(&mut self) -> Result<i64, String> {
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
                self.pos += 1;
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
                self.pos += 1;
                Ok(n)
            }
            Some(Tok::Name(name)) => {
                self.pos += 1;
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
                self.pos += 1;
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
                a.wrapping_div(b)
            } else {
                a.wrapping_rem(b)
            }
        }
        "**" => {
            if b < 0 {
                return Err("arithmetic: exponent less than 0".into());
            }
            a.wrapping_pow(b.min(u32::MAX as i64) as u32)
        }
        "<<" => a.wrapping_shl(b as u32),
        ">>" => a.wrapping_shr(b as u32),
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
        let mut run = |e: &str| eval(e, &mut vars);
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
        assert!(eval("a", &mut vars).unwrap_err().contains("deeply"));
    }
}
