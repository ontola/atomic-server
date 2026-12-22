//! `jq`, run by the `jaq` crates (a maintained jq clone in pure Rust).
//!
//! A jq program is model-written like the rest of the script, so it runs
//! with the same limits as the shell:
//!
//! - Nothing reaches outside. `env` and `$ENV` are empty, `halt` is an error
//!   (the library would end the process), `debug` and `stderr` are no-ops,
//!   and `input`/`inputs` only see what was piped in.
//! - Steps are counted. The program and the library's own definitions are
//!   rewritten before they are compiled ([`guarded`]): everything that
//!   yields values in a loop (`.[]`, `..`, `reduce` and `foreach` sources,
//!   array elements, `range`, `repeat`, `recurse`, `while`, `until`) pays
//!   from a step budget, and a clock is read along the way.
//! - Values are weighed. Every array, object, string, sum, product and
//!   function result passes a size check, so a value cannot be doubled until
//!   memory runs out. `"x" * 1000000000` is refused before it is built.
//! - A program may not define functions (`def`): a recursive one would nest
//!   as deep as the step budget allows.
//! - Input and output are capped, and input nesting is capped so a parser
//!   or printer that recurses cannot run out of stack. On native targets the
//!   program runs on its own thread with a large stack for the same reason.

use std::cell::Cell;
use std::rc::Rc;

use jaq_core::box_iter::box_once;
use jaq_core::load::lex::StrPart;
use jaq_core::load::parse::{BinaryOp, Def, Pattern, Term};
use jaq_core::load::{self, Arena, File, Loader};
use jaq_core::native::{self, bome, v};
use jaq_core::ops::Math;
use jaq_core::path::{Part, Path};
use jaq_core::{data, Compiler, Ctx, DataT, Error, Exn, Native, ValR, Vars};
use jaq_json::{read, write, Num, Val};

use super::pattern::{Flags, Matcher};
use super::{Files, Output, Stdin};

/// Values one program may yield from its generators (`.[]`, `..`, array
/// elements, `range`, ...).
const STEPS: u64 = 2_000_000;
/// Turns of the recursive loops (`repeat`, `recurse`, `while`, `until`).
/// Lower: each turn nests one level deeper.
const TURNS: u64 = 200_000;
/// The heaviest value a program may build: about bytes, 16 per scalar.
const MAX_WEIGHT: usize = 16 << 20;
/// How long one program may run, in milliseconds. Longer under test: the
/// tests of the other limits (steps, weight, memory) must reach those
/// first, also in a debug build on a machine that is busy with other work.
const MAX_MILLIS: i64 = if cfg!(test) { 60_000 } else { 5_000 };
/// How deep the JSON read by `jq` may nest.
const MAX_NESTING: usize = 256;
/// The longest row of digits in JSON that `jq` reads, and the largest whole
/// number it keeps. The library keeps whole numbers exact however large:
/// reading one of a million digits takes seconds, and one squared forty
/// times never ends. 300 digits is as far as a float goes.
const MAX_DIGITS: usize = 300;
const MAX_INT_BITS: u64 = 1024;
/// The longest text that is taken apart in one call (`explode`, `indices`,
/// `fromjson`): the pieces are many times the size of the text.
const MAX_APART_BYTES: usize = MAX_WEIGHT / 16;
/// The longest program, in bytes. A chain of operators (`1+1+1+...`) or of
/// keywords (`try try try ...`) nests as deep as it is long, in the parser,
/// in the rewriting below, in the compiler and when it runs; brackets are
/// counted by themselves, against the shell's [`super::MAX_DEPTH`]. The
/// longest program in the bench runs has 207 bytes.
const MAX_PROGRAM_BYTES: usize = 16 * 1024;
/// Stack for the thread a program runs on (native only). Reserved, not used:
/// a deep value is dropped and printed recursively.
#[cfg(not(target_arch = "wasm32"))]
const STACK_BYTES: usize = 512 << 20;

pub const USAGE: &str = "jq [-r] [-c] [-s] [-n] [-e] [-S] [-R] [-j] [--arg NAME VALUE] [--argjson NAME JSON] [--slurpfile NAME FILE] [--rawfile NAME FILE] FILTER [FILE...]  (jq 1.7 language; no `def`, `env` is empty)";

type D = data::JustLut<Val>;

thread_local! {
    static STEPS_LEFT: Cell<u64> = const { Cell::new(0) };
    static TURNS_LEFT: Cell<u64> = const { Cell::new(0) };
    static DEADLINE: Cell<i64> = const { Cell::new(0) };
    static CHECKS: Cell<u32> = const { Cell::new(0) };
    /// What the thread held when the program started.
    static HELD_AT_START: Cell<isize> = const { Cell::new(0) };
}

fn spend(counter: &'static std::thread::LocalKey<Cell<u64>>) -> Result<(), Error<Val>> {
    let left = counter.with(|left| {
        let now = left.get();
        left.set(now.saturating_sub(1));
        now
    });
    if left == 0 {
        return Err(Error::str(
            "step budget exceeded: this jq program loops too long. Narrow the input first.",
        ));
    }
    on_time()
}

/// Reads the clock every 256th call, and what the thread holds every
/// time: each value is within its limit, but a program can keep many.
fn on_time() -> Result<(), Error<Val>> {
    if super::held().saturating_sub(HELD_AT_START.with(Cell::get))
        > isize::try_from(super::MAX_HELD_BYTES).unwrap_or(isize::MAX)
    {
        // Stays so, so whatever catches this error fails again.
        STEPS_LEFT.with(|left| left.set(0));
        TURNS_LEFT.with(|left| left.set(0));
        return Err(Error::str(format!(
            "this jq program holds more than {} MiB of memory. Select less, or work on one item at a time.",
            super::MAX_HELD_BYTES >> 20
        )));
    }
    let due = CHECKS.with(|checks| {
        let count = checks.get().wrapping_add(1);
        checks.set(count);
        count % 256 == 0
    });
    if due && crate::utils::now() > DEADLINE.with(Cell::get) {
        // Stays in the past, so whatever catches this error fails again.
        STEPS_LEFT.with(|left| left.set(0));
        TURNS_LEFT.with(|left| left.set(0));
        return Err(late());
    }
    Ok(())
}

fn late() -> Error<Val> {
    Error::str(format!(
        "this jq program ran out of time (a program has {} s, and no more than the script has left). Narrow the input first.",
        MAX_MILLIS / 1000
    ))
}

thread_local! {
    /// The patterns a program used last, compiled: `map(test("x"))` asks
    /// for the same one for every item.
    static PATTERNS: std::cell::RefCell<Vec<(String, String, Rc<Matcher>)>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// `matches`, `split_matches` and `split_`, which `test`, `match`,
/// `capture`, `scan`, `split`, `sub` and `gsub` are made of. The library's
/// own run on an engine that cannot be interrupted and is quadratic with
/// "g"; these use the shell's patterns: a known cost for one search, and the
/// clock between two.
fn regex(input: &Val, re: &Val, flags: &Val, mismatches: bool, matches: bool) -> ValR<Val> {
    use jaq_core::ValT as _;
    use jaq_std::ValT as _;
    let as_text = |value: &'_ Val| -> Result<String, Error<Val>> {
        let bytes = value.try_as_utf8_bytes()?;
        Ok(String::from_utf8_lossy(bytes).into_owned())
    };
    let flags = as_text(flags)?;
    let flags = flags.as_str();
    let mut global = false;
    let mut skip_empty = false;
    let mut how = Flags::default();
    for flag in flags.chars() {
        match flag {
            'g' => global = true,
            'n' => skip_empty = true,
            'i' => how.ignore_case = true,
            'm' => how.multi_line = true,
            's' => how.dot_matches_new_line = true,
            'l' => how.swap_greed = true,
            'x' => how.ignore_whitespace = true,
            'p' => {
                how.multi_line = true;
                how.dot_matches_new_line = true;
            }
            other => return Err(Error::str(format!("invalid regex flag: {other}"))),
        }
    }
    let re = as_text(re)?;
    let re = re.as_str();
    let known = PATTERNS.with(|patterns| {
        patterns
            .borrow()
            .iter()
            .find(|(pattern, with, _)| pattern == re && with == flags)
            .map(|(_, _, matcher)| matcher.clone())
    });
    let matcher = match known {
        Some(matcher) => matcher,
        None => {
            let matcher = Rc::new(
                Matcher::with(re, how)
                    .map_err(|why| Error::str(format!("invalid regex: {why}")))?,
            );
            PATTERNS.with(|patterns| {
                let mut patterns = patterns.borrow_mut();
                if patterns.len() >= 8 {
                    patterns.remove(0);
                }
                patterns.push((re.to_string(), flags.to_string(), matcher.clone()));
            });
            matcher
        }
    };
    let bytes = input.try_as_utf8_bytes()?;
    let text = std::str::from_utf8(bytes).map_err(|_| Error::str("the text is not UTF-8"))?;
    let sub = |from: usize, to: usize| input.as_sub_str(bytes.get(from..to).unwrap_or_default());
    let clock = super::Clock::new(crate::utils::now, DEADLINE.with(Cell::get));
    let names: Vec<Option<&str>> = matcher.regex().capture_names().collect();

    let mut out: Vec<Val> = Vec::new();
    let mut failed: Option<Error<Val>> = None;
    // What the matches weigh together: a pattern can match at every
    // character, and each match is a list of objects.
    let mut room = MAX_WEIGHT;
    let mut keep = |out: &mut Vec<Val>, value: Val| -> Result<(), Error<Val>> {
        if !weighs_at_most(&value, &mut room) {
            return Err(too_heavy());
        }
        out.push(value);
        Ok(())
    };
    let mut copied = 0usize;
    // Where the characters are counted up to: `(bytes, characters)`.
    let mut counted = (0usize, 0usize);
    let done = matcher.each(text, &clock, |captures| {
        let Some(whole) = captures.get(0) else {
            return Ok(false);
        };
        if skip_empty && whole.start() == whole.end() {
            return Ok(true);
        }
        if mismatches {
            if let Err(error) = keep(&mut out, sub(copied, whole.start())) {
                failed = Some(error);
                return Ok(false);
            }
            copied = whole.end();
        }
        if matches {
            // Offsets and lengths are in characters. Count once, from the
            // start of this match, over the ends of all its groups in order.
            let groups: Vec<(usize, usize, usize)> = captures
                .iter()
                .enumerate()
                .filter_map(|(index, group)| group.map(|g| (index, g.start(), g.end())))
                .collect();
            let mut ends: Vec<usize> = groups.iter().flat_map(|(_, a, b)| [*a, *b]).collect();
            ends.sort_unstable();
            ends.dedup();
            let mut chars_at: Vec<(usize, usize)> = Vec::with_capacity(ends.len());
            for end in ends {
                let more = text
                    .get(counted.0..end)
                    .map_or(0, |part| part.chars().count());
                counted = (end, counted.1.saturating_add(more));
                chars_at.push(counted);
            }
            let chars = |byte: usize| {
                chars_at
                    .binary_search_by_key(&byte, |(at, _)| *at)
                    .map_or(0, |found| chars_at.get(found).map_or(0, |(_, c)| *c))
            };
            let mut found: Vec<Val> = Vec::with_capacity(groups.len());
            for (index, from, to) in groups {
                let offset = chars(from);
                let length = chars(to).saturating_sub(offset);
                let mut fields = vec![
                    ("offset", Val::from(offset as isize)),
                    ("length", Val::from(length as isize)),
                    ("string", sub(from, to)),
                ];
                if let Some(Some(name)) = names.get(index) {
                    fields.push(("name", Val::from(name.to_string())));
                }
                let object = Val::from_map(
                    fields
                        .into_iter()
                        .map(|(key, value)| (Val::from(key.to_string()), value)),
                );
                match object {
                    Ok(object) => found.push(object),
                    Err(error) => {
                        failed = Some(error);
                        return Ok(false);
                    }
                }
            }
            if let Err(error) = keep(&mut out, found.into_iter().collect()) {
                failed = Some(error);
                return Ok(false);
            }
        }
        Ok(global)
    });
    if let Some(error) = failed {
        return Err(error);
    }
    match done {
        Ok(()) => {}
        Err(why) if why == super::TIMED_OUT => return Err(late()),
        Err(why) => return Err(Error::str(why)),
    }
    if mismatches {
        keep(&mut out, sub(copied, text.len()))?;
    }
    Ok(out.into_iter().collect())
}

/// Refuses a value heavier than [`MAX_WEIGHT`]. Walks no further than that.
fn weigh(value: &Val) -> Result<(), Error<Val>> {
    if let Val::Num(Num::BigInt(int)) = value {
        if int.bits() > MAX_INT_BITS {
            return Err(Error::str(format!(
                "a whole number grew past {MAX_INT_BITS} bits. Whole numbers are kept exact here; multiply by 1.0 to go on with a float."
            )));
        }
    }
    let mut left = MAX_WEIGHT;
    if !weighs_at_most(value, &mut left) {
        return Err(too_heavy());
    }
    on_time()
}

fn too_heavy() -> Error<Val> {
    Error::str(format!(
        "a value grew larger than {} MiB. Select less, or work on one item at a time.",
        MAX_WEIGHT >> 20
    ))
}

/// Takes the weight of `value` off `left`; `false` when it is heavier.
/// Walks no further than that.
fn weighs_at_most(value: &Val, left: &mut usize) -> bool {
    let mut todo = vec![value];
    while let Some(value) = todo.pop() {
        let cost = match value {
            Val::TStr(bytes) | Val::BStr(bytes) => bytes.len().saturating_add(16),
            // Exact whole numbers and decimals kept as text have a size.
            Val::Num(Num::BigInt(int)) => {
                usize::try_from(int.bits() / 8).map_or(usize::MAX, |bytes| bytes.saturating_add(16))
            }
            Val::Num(Num::Dec(text)) => text.len().saturating_add(16),
            Val::Arr(items) => {
                todo.extend(items.iter());
                16
            }
            Val::Obj(map) => {
                for (key, value) in map.iter() {
                    todo.push(key);
                    todo.push(value);
                }
                16
            }
            _ => 16,
        };
        match left.checked_sub(cost) {
            Some(rest) => *left = rest,
            None => return false,
        }
    }
    true
}

/// `a * b`, refusing a string repeated into something too large before it
/// is built.
fn multiply(a: Val, b: Val) -> Result<Val, Error<Val>> {
    use jaq_std::ValT as _;
    let repeated = |text: &Val, times: &Val| match (text, times.as_f64()) {
        (Val::TStr(bytes) | Val::BStr(bytes), Some(times)) if matches!(times, t if t > 1.0) => {
            bytes.len() as f64 * times > MAX_WEIGHT as f64
        }
        _ => false,
    };
    if repeated(&a, &b) || repeated(&b, &a) {
        return Err(Error::str(format!(
            "a string repeated this often is larger than {} MiB.",
            MAX_WEIGHT >> 20
        )));
    }
    a * b
}

/// `a / b`, refusing a text split into more pieces than a value may hold
/// before they are made: each piece is small as text and large as a value.
fn divide(a: Val, b: Val) -> Result<Val, Error<Val>> {
    if let (Val::TStr(text) | Val::BStr(text), Val::TStr(by) | Val::BStr(by)) = (&a, &b) {
        let pieces = if by.is_empty() {
            text.len()
        } else {
            text.len() / by.len()
        };
        // At most this many: checked exactly only when it could matter.
        if pieces.saturating_mul(16).saturating_add(text.len()) > MAX_WEIGHT {
            let exact = if by.is_empty() {
                text.len()
            } else {
                let (text, by): (&[u8], &[u8]) = (text, by);
                text.windows(by.len()).filter(|part| *part == by).count()
            };
            if exact.saturating_mul(16).saturating_add(text.len()) > MAX_WEIGHT {
                return Err(too_heavy());
            }
        }
    }
    a / b
}

/// Refuses a text that is too long to take apart in one call.
fn short(value: &Val) -> Result<(), Error<Val>> {
    match value {
        Val::TStr(text) | Val::BStr(text) if text.len() > MAX_APART_BYTES => {
            Err(Error::str(format!(
                "a text of {} bytes is too long to take apart at once (the most is {MAX_APART_BYTES}). Select less first.",
                text.len()
            )))
        }
        _ => Ok(()),
    }
}

/// Refuses JSON in a text that `fromjson` should not read: too long, too
/// deep, or with a number of too many digits.
fn readable(value: &Val) -> Result<(), Error<Val>> {
    short(value)?;
    if let Val::TStr(text) | Val::BStr(text) = value {
        check_json(text).map_err(Error::str)?;
    }
    Ok(())
}

/// The native functions this module adds. The guards pass their input on
/// unchanged, also where a path is asked for (`path(..)`, `.[] |= f`).
fn own_funs<D: for<'a> DataT<V<'a> = Val>>() -> impl Iterator<Item = native::Fun<D>> {
    let tick: native::Fun<D> = (
        "_tick",
        v(0),
        Native::new(|cv| bome(spend(&STEPS_LEFT).map(|()| cv.1)))
            .with_paths(|cv| box_once(spend(&STEPS_LEFT).map(|()| cv.1).map_err(Exn::from)))
            .with_update(|cv, f| match spend(&STEPS_LEFT) {
                Ok(()) => f(cv.1),
                Err(error) => box_once(Err(Exn::from(error))),
            }),
    );
    let turn: native::Fun<D> = (
        "_turn",
        v(0),
        Native::new(|cv| bome(spend(&TURNS_LEFT).map(|()| cv.1))),
    );
    let cap: native::Fun<D> = (
        "_cap",
        v(0),
        Native::new(|cv| bome(weigh(&cv.1).map(|()| cv.1)))
            .with_paths(|cv| box_once(Ok(cv.1)))
            .with_update(|cv, f| f(cv.1)),
    );
    let mul: native::Fun<D> = (
        "_mul",
        v(2),
        Native::new(|mut cv| {
            let b = cv.0.pop_var();
            let a = cv.0.pop_var();
            bome(multiply(a, b))
        }),
    );
    let div: native::Fun<D> = (
        "_div",
        v(2),
        Native::new(|mut cv| {
            let b = cv.0.pop_var();
            let a = cv.0.pop_var();
            bome(divide(a, b))
        }),
    );
    let short_fun: native::Fun<D> = (
        "_short",
        v(0),
        Native::new(|cv| bome(short(&cv.1).map(|()| cv.1))),
    );
    let readable_fun: native::Fun<D> = (
        "_readable",
        v(0),
        Native::new(|cv| bome(readable(&cv.1).map(|()| cv.1))),
    );
    // One part of a text with several `\(...)`: it may weigh its share.
    let share: native::Fun<D> = (
        "_share",
        v(1),
        Native::new(|mut cv| {
            use jaq_std::ValT as _;
            let parts = cv.0.pop_var().as_f64().unwrap_or(1.0).max(1.0) as usize;
            let mut left = MAX_WEIGHT / parts;
            bome(if weighs_at_most(&cv.1, &mut left) {
                Ok(cv.1)
            } else {
                Err(Error::str(format!(
                    "the values put into one text are larger than {} MiB together. Select less.",
                    MAX_WEIGHT >> 20
                )))
            })
        }),
    );
    let now: native::Fun<D> = (
        "_now",
        v(0),
        Native::new(|_| bome(Ok(Val::from(crate::utils::now() as f64 / 1000.0)))),
    );
    let regex_fun = |name: &'static str, mismatches: bool, matches: bool| -> native::Fun<D> {
        match (mismatches, matches) {
            (false, _) => (
                name,
                v(2),
                Native::new(|mut cv| {
                    let flags = cv.0.pop_var();
                    let re = cv.0.pop_var();
                    bome(regex(&cv.1, &re, &flags, false, true))
                }),
            ),
            (true, true) => (
                name,
                v(2),
                Native::new(|mut cv| {
                    let flags = cv.0.pop_var();
                    let re = cv.0.pop_var();
                    bome(regex(&cv.1, &re, &flags, true, true))
                }),
            ),
            (true, false) => (
                name,
                v(2),
                Native::new(|mut cv| {
                    let flags = cv.0.pop_var();
                    let re = cv.0.pop_var();
                    bome(regex(&cv.1, &re, &flags, true, false))
                }),
            ),
        }
    };
    [
        tick,
        turn,
        cap,
        mul,
        div,
        short_fun,
        readable_fun,
        share,
        now,
        regex_fun("matches", false, true),
        regex_fun("split_matches", true, true),
        regex_fun("split_", true, false),
    ]
    .into_iter()
}

fn call(name: &str) -> Term<&str> {
    Term::Call(name, Vec::new())
}

fn then<'s>(term: Term<&'s str>, guard: &'s str) -> Term<&'s str> {
    Term::BinOp(Box::new(term), BinaryOp::Pipe(None), Box::new(call(guard)))
}

/// A term with the guards in place: `_tick` behind everything that yields
/// values in a loop, `_cap` behind everything that builds a value, `_mul`
/// for `*`. The result means the same as the term, until a budget runs out.
fn guarded<'s>(term: Term<&'s str>) -> Term<&'s str> {
    let boxed = |term: Box<Term<&'s str>>| Box::new(guarded(*term));
    match term {
        Term::Id | Term::Num(_) | Term::Var(_) | Term::Break(_) | Term::Arr(None) => term,
        Term::Recurse => then(term, "_tick"),
        Term::Str(format, parts) => {
            let plain =
                format.is_none() && parts.iter().all(|part| !matches!(part, StrPart::Term(_)));
            // The text is built before it can be weighed, and a program
            // has room for thousands of `\(.)`: each value may weigh its
            // share, so that all of them together fit.
            let terms = parts
                .iter()
                .filter(|part| matches!(part, StrPart::Term(_)))
                .count();
            let share = SHARES
                .iter()
                .find(|(most, _)| terms <= *most)
                .map_or("65536", |(_, text)| *text);
            let parts = parts
                .into_iter()
                .map(|part| match part {
                    StrPart::Term(term) if terms > 1 => StrPart::Term(Term::BinOp(
                        Box::new(guarded(term)),
                        BinaryOp::Pipe(None),
                        Box::new(Term::Call("_share", vec![Term::Num(share)])),
                    )),
                    StrPart::Term(term) => StrPart::Term(guarded(term)),
                    other => other,
                })
                .collect();
            let term = Term::Str(format, parts);
            if plain {
                term
            } else {
                then(term, "_cap")
            }
        }
        Term::Arr(Some(items)) => then(
            Term::Arr(Some(Box::new(then(guarded(*items), "_tick")))),
            "_cap",
        ),
        Term::Obj(pairs) => then(
            Term::Obj(
                pairs
                    .into_iter()
                    .map(|(key, value)| (guarded(key), value.map(guarded)))
                    .collect(),
            ),
            "_cap",
        ),
        Term::Neg(term) => Term::Neg(boxed(term)),
        Term::BinOp(left, op, right) => {
            let (left, right) = (guarded(*left), guarded(*right));
            let plain = |left, op, right| Term::BinOp(Box::new(left), op, Box::new(right));
            match op {
                BinaryOp::Pipe(Some(pattern)) => plain(
                    then(left, "_tick"),
                    BinaryOp::Pipe(Some(guarded_pattern(pattern))),
                    right,
                ),
                BinaryOp::Math(Math::Mul) => then(Term::Call("_mul", vec![left, right]), "_cap"),
                BinaryOp::Math(Math::Div) => then(Term::Call("_div", vec![left, right]), "_cap"),
                BinaryOp::Math(math) => then(plain(left, BinaryOp::Math(math), right), "_cap"),
                // `l += r` is `r as $x | l |= . + $x`: spelled out, so the
                // sum is guarded like any other.
                BinaryOp::UpdateMath(math) => {
                    let sum = guarded(Term::BinOp(
                        Box::new(Term::Id),
                        BinaryOp::Math(math),
                        Box::new(Term::Var("$__operand")),
                    ));
                    plain(
                        right,
                        BinaryOp::Pipe(Some(Pattern::Var("$__operand"))),
                        plain(left, BinaryOp::Update, sum),
                    )
                }
                BinaryOp::Alt | BinaryOp::Or | BinaryOp::And | BinaryOp::Cmp(_) => {
                    then(plain(left, op, right), "_tick")
                }
                op => plain(left, op, right),
            }
        }
        Term::Label(name, term) => Term::Label(name, boxed(term)),
        Term::Fold(kind, source, pattern, args) => Term::Fold(
            kind,
            Box::new(then(guarded(*source), "_tick")),
            guarded_pattern(pattern),
            args.into_iter().map(guarded).collect(),
        ),
        Term::TryCatch(term, catch) => Term::TryCatch(boxed(term), catch.map(boxed)),
        Term::IfThenElse(branches, otherwise) => Term::IfThenElse(
            branches
                .into_iter()
                .map(|(condition, then)| (guarded(condition), guarded(then)))
                .collect(),
            otherwise.map(boxed),
        ),
        Term::Def(defs, term) => Term::Def(
            defs.into_iter().map(|def| guarded_def(def)).collect(),
            boxed(term),
        ),
        Term::Call(name, args) => then(
            Term::Call(name, args.into_iter().map(guarded).collect()),
            "_cap",
        ),
        Term::Path(head, Path(parts)) => {
            let iterates = parts
                .iter()
                .any(|(part, _)| matches!(part, Part::Range(None, None)));
            let parts = parts
                .into_iter()
                .map(|(part, opt)| {
                    let part = match part {
                        Part::Index(index) => Part::Index(guarded(index)),
                        Part::Range(from, to) => Part::Range(from.map(guarded), to.map(guarded)),
                    };
                    (part, opt)
                })
                .collect();
            let term = Term::Path(boxed(head), Path(parts));
            if iterates {
                then(term, "_tick")
            } else {
                term
            }
        }
    }
}

fn guarded_pattern(pattern: Pattern<&str>) -> Pattern<&str> {
    match pattern {
        Pattern::Var(name) => Pattern::Var(name),
        Pattern::Arr(items) => Pattern::Arr(items.into_iter().map(guarded_pattern).collect()),
        Pattern::Obj(pairs) => Pattern::Obj(
            pairs
                .into_iter()
                .map(|(key, pattern)| (guarded(key), guarded_pattern(pattern)))
                .collect(),
        ),
    }
}

fn guarded_def(def: Def<&str>) -> Def<&str> {
    Def {
        body: guarded(def.body),
        ..def
    }
}

/// How many values one text may hold, and that number as a program spells
/// it: the next one up from the number of `\(...)` in the text.
const SHARES: [(usize, &str); 9] = [
    (1, "1"),
    (2, "2"),
    (4, "4"),
    (16, "16"),
    (64, "64"),
    (256, "256"),
    (1024, "1024"),
    (4096, "4096"),
    (16384, "16384"),
];

/// `range` counts every value it yields, and what takes a text apart
/// looks at its size first. They replace the native ones, so they come
/// before every definition that uses them.
const RANGE: &str = r#"
def range($from; $to; $by): _range($from; $to; $by) | _tick;
def fromjson: _readable | _fromjson;
def explode: _short | _explode;
def indices($i): _short | _indices($i);
"#;

/// The loops, placed where the library defines its own.
const LOOPS: &str = r#"
def repeat(f): def rec: _turn | (f, rec); rec;
def recurse(f): def rec: _turn | (., (f | rec)); rec;
def while(cond; update): def rec: _turn | if cond then ., (update | rec) else empty end; rec;
def until(cond; update): def rec: _turn | if cond then . else update | rec end; rec;
"#;

/// What would reach outside, placed after the core definitions.
const OUTSIDE: &str = r#"
def debug: .;
def debug(msgs): .;
def stderr: .;
def halt: error("halt is not available here");
def halt($code): error("halt is not available here");
def halt_error: error(.);
def halt_error($code): error(.);
def env: {};
def now: _now;
def inputs: $__inputs[];
def input: $__inputs[0];
def input_line_number: 0;
"#;

/// Formats jq has and the library leaves to its command line tool.
const FORMATS: &str = r#"
def @csv: map(if isstring then "\"" + gsub("\""; "\"\"") + "\"" elif . == null then "" else tostring end) | join(",");
def @tsv: map(if isstring then gsub("\\\\"; "\\\\") | gsub("\t"; "\\t") | gsub("\n"; "\\n") | gsub("\r"; "\\r") elif . == null then "" else tostring end) | join("\t");
"#;

fn overridden(name: &str, arity: usize) -> bool {
    matches!(
        (name, arity),
        ("repeat", 1)
            | ("recurse", 1)
            | ("while", 2)
            | ("until", 2)
            | ("debug", _)
            | ("stderr", 0)
            | ("halt", _)
            | ("halt_error", _)
    )
}

/// One `jq` call with everything it reads, so it can move to another thread.
struct Job {
    program: String,
    input: String,
    raw_output: bool,
    join_output: bool,
    compact: bool,
    slurp: bool,
    null_input: bool,
    exit_status: bool,
    sort_keys: bool,
    raw_input: bool,
    indent: String,
    /// `(name, value, is_json)`.
    named: Vec<(String, String, bool)>,
    positional: Vec<(String, bool)>,
    limit: usize,
    /// How long the program may run.
    millis: i64,
}

#[derive(Default)]
struct Done {
    stdout: String,
    stderr: String,
    status: i32,
}

/// Runs `jq` with its arguments. Returns the exit status.
pub fn run(
    args: &[String],
    stdin: &mut Stdin,
    files: &Files,
    out: &mut Output,
    limit: usize,
    clock: &super::Clock,
) -> i32 {
    let job = match job(args, stdin, files, limit) {
        // One deadline for the whole script: `jq` gets what is left of it.
        Ok(job) => Job {
            millis: MAX_MILLIS.min(clock.left()),
            ..job
        },
        Err(message) => {
            out.err_line(&format!("jq: {message}"));
            return 2;
        }
    };
    let done = on_big_stack(job);
    if !done.stdout.is_empty() {
        out.out(&done.stdout);
    }
    if !done.stderr.is_empty() {
        out.err(&done.stderr);
    }
    done.status
}

#[cfg(not(target_arch = "wasm32"))]
fn on_big_stack(job: Job) -> Done {
    let failed = |why: &str| Done {
        stderr: format!("jq: {why}\n"),
        status: 5,
        ..Done::default()
    };
    match std::thread::Builder::new()
        .name("shell-jq".into())
        .stack_size(STACK_BYTES)
        .spawn(move || execute(job))
    {
        Ok(handle) => handle
            .join()
            .unwrap_or_else(|_| failed("the program failed")),
        Err(_) => failed("could not start"),
    }
}

#[cfg(target_arch = "wasm32")]
fn on_big_stack(job: Job) -> Done {
    execute(job)
}

fn job(args: &[String], stdin: &mut Stdin, files: &Files, limit: usize) -> Result<Job, String> {
    let mut job = Job {
        program: String::new(),
        input: String::new(),
        raw_output: false,
        join_output: false,
        compact: false,
        slurp: false,
        null_input: false,
        exit_status: false,
        sort_keys: false,
        raw_input: false,
        indent: "  ".into(),
        named: Vec::new(),
        positional: Vec::new(),
        limit,
        millis: MAX_MILLIS,
    };
    let mut program = None;
    // What is read from files, all options together: a file can be named
    // thousands of times in one call.
    let mut read = 0usize;
    let mut reading = |bytes: usize| -> Result<(), String> {
        read = read.saturating_add(bytes);
        if read > limit {
            return Err(format!(
                "the files hold more than {limit} bytes together. Give fewer files, or one at a time."
            ));
        }
        Ok(())
    };
    let mut paths: Vec<&String> = Vec::new();
    let mut rest_positional: Option<bool> = None;
    let mut iter = args.iter();
    let mut flags_done = false;
    while let Some(arg) = iter.next() {
        let mut value = |what: &str| {
            iter.next()
                .cloned()
                .ok_or_else(|| format!("{arg} needs {what}. Usage: {USAGE}"))
        };
        if flags_done || !arg.starts_with('-') || arg == "-" {
            if program.is_none() {
                program = Some(arg.clone());
            } else if let Some(is_json) = rest_positional {
                job.positional.push((arg.clone(), is_json));
            } else if arg != "-" {
                paths.push(arg);
            }
            continue;
        }
        match arg.as_str() {
            "--" => flags_done = true,
            "--arg" => {
                let name = value("a name and a value")?;
                job.named.push((name, value("a name and a value")?, false));
            }
            "--argjson" => {
                let name = value("a name and JSON")?;
                job.named.push((name, value("a name and JSON")?, true));
            }
            "--slurpfile" | "--rawfile" => {
                let name = value("a name and a file")?;
                let path = value("a name and a file")?;
                reading(files.size(&path)?)?;
                let text = files.read(&path).map_err(|e| e.to_string())?;
                if arg == "--rawfile" {
                    job.named.push((name, text, false));
                } else {
                    check_nesting(&text)?;
                    let mut items = Vec::new();
                    for item in
                        serde_json::Deserializer::from_str(&text).into_iter::<serde_json::Value>()
                    {
                        items.push(item.map_err(|e| format!("{path}: {e}"))?);
                    }
                    job.named
                        .push((name, serde_json::Value::Array(items).to_string(), true));
                }
            }
            "--args" => rest_positional = Some(false),
            "--jsonargs" => rest_positional = Some(true),
            "--tab" => job.indent = "\t".into(),
            "--indent" => {
                let width: usize = value("a number")?
                    .parse()
                    .map_err(|_| "--indent needs a number")?;
                job.indent = " ".repeat(width.min(8));
                job.compact = width == 0;
            }
            "--raw-output" => job.raw_output = true,
            "--join-output" => (job.raw_output, job.join_output) = (true, true),
            "--compact-output" => job.compact = true,
            "--slurp" => job.slurp = true,
            "--null-input" => job.null_input = true,
            "--exit-status" => job.exit_status = true,
            "--sort-keys" => job.sort_keys = true,
            "--raw-input" => job.raw_input = true,
            "--ascii-output" | "--monochrome-output" | "--color-output" | "--unbuffered" => {}
            long if long.starts_with("--") => {
                return Err(format!("unknown option {long}. Usage: {USAGE}"));
            }
            short => {
                for flag in short[1..].chars() {
                    match flag {
                        'r' => job.raw_output = true,
                        'j' => (job.raw_output, job.join_output) = (true, true),
                        'c' => job.compact = true,
                        's' => job.slurp = true,
                        'n' => job.null_input = true,
                        'e' => job.exit_status = true,
                        'S' => job.sort_keys = true,
                        'R' => job.raw_input = true,
                        'a' | 'M' | 'C' => {}
                        other => return Err(format!("unknown option -{other}. Usage: {USAGE}")),
                    }
                }
            }
        }
    }
    job.program = program.ok_or_else(|| format!("no filter given. Usage: {USAGE}"))?;
    if paths.is_empty() {
        // `jq -n` only reads when the filter asks for `input` or `inputs`.
        // Reading anyway took the lines a surrounding `while read` loop was
        // still to see, and failed on them where they were not JSON.
        if !job.null_input || job.program.contains("input") {
            job.input = stdin.read_all();
        }
    } else {
        for path in paths {
            reading(files.size(path)?.saturating_add(1))?;
            let text = files.get(path)?;
            job.input.push_str(text);
            if !text.ends_with('\n') {
                job.input.push('\n');
            }
        }
    }
    Ok(job)
}

/// Refuses JSON that nests deeper than a recursive reader can take, or
/// that holds a number of more digits than a float has: such a number is
/// kept exact, and reading a million digits takes seconds.
fn check_nesting(text: &str) -> Result<(), String> {
    check_json(text.as_bytes())
}

fn check_json(text: &[u8]) -> Result<(), String> {
    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    let mut digits = 0usize;
    for byte in text.iter().copied() {
        if byte.is_ascii_digit() && !in_string {
            digits = digits.saturating_add(1);
            if digits > MAX_DIGITS {
                return Err(format!(
                    "the input holds a number of more than {MAX_DIGITS} digits"
                ));
            }
            continue;
        }
        digits = 0;
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > MAX_NESTING {
                    return Err(format!("the input nests deeper than {MAX_NESTING} levels"));
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

fn defines_function(program: &str) -> bool {
    let bytes = program.as_bytes();
    let mut at = 0;
    while let Some(found) = program[at..].find("def") {
        let start = at + found;
        let end = start + 3;
        let before = start == 0
            || !(bytes[start - 1].is_ascii_alphanumeric()
                || matches!(bytes[start - 1], b'_' | b'$' | b'.' | b'@'));
        let after = bytes.get(end).is_some_and(|b| b.is_ascii_whitespace());
        if before && after {
            let rest = program[end..].trim_start();
            let name_len = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':'))
                .count();
            let name = rest[..name_len].trim_end_matches(':');
            let next = rest[name.len()..].trim_start().bytes().next();
            if !name.is_empty() && matches!(next, Some(b':' | b'(')) {
                return true;
            }
        }
        at = end;
    }
    false
}

fn to_val(json: &str) -> Result<Val, String> {
    check_nesting(json)?;
    read::parse_single(json.as_bytes()).map_err(|e| e.to_string())
}

fn execute(job: Job) -> Done {
    let mut done = Done::default();
    match execute_into(&job, &mut done) {
        Ok(status) => done.status = status,
        Err((status, message)) => {
            done.stderr.push_str(&format!("jq: {message}\n"));
            done.status = status;
        }
    }
    done
}

type Failure = (i32, String);

/// How deep the brackets of a program nest. Counted over the whole text,
/// strings included: a string may hold a program (`"\(...)"`).
fn bracket_depth(program: &str) -> usize {
    let (mut depth, mut deepest) = (0usize, 0usize);
    for byte in program.bytes() {
        match byte {
            b'(' | b'[' | b'{' => {
                depth = depth.saturating_add(1);
                deepest = deepest.max(depth);
            }
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest
}

fn execute_into(job: &Job, done: &mut Done) -> Result<i32, Failure> {
    if job.program.len() > MAX_PROGRAM_BYTES {
        return Err((
            3,
            format!(
                "the filter is too long: {} bytes, the most is {MAX_PROGRAM_BYTES}. Split the work over several jq calls.",
                job.program.len()
            ),
        ));
    }
    if bracket_depth(&job.program) > super::MAX_DEPTH {
        return Err((3, format!("the filter is {}", super::too_deep())));
    }
    if defines_function(&job.program) {
        return Err((
            3,
            "`def` is not available here: write the filter inline (reduce, map, select, group_by and friends all work).".into(),
        ));
    }

    // Variables: the named ones, then `$ENV`, `$ARGS`, `$__inputs`.
    let mut names: Vec<String> = Vec::new();
    let mut values: Vec<Val> = Vec::new();
    let mut named_json = serde_json::Map::new();
    for (name, value, is_json) in &job.named {
        let val = if *is_json {
            let parsed: serde_json::Value =
                serde_json::from_str(value).map_err(|e| (2, format!("--argjson {name}: {e}")))?;
            named_json.insert(name.clone(), parsed);
            to_val(value).map_err(|e| (2, format!("--argjson {name}: {e}")))?
        } else {
            named_json.insert(name.clone(), serde_json::Value::String(value.clone()));
            Val::from(value.clone())
        };
        names.push(format!("${name}"));
        values.push(val);
    }
    let mut positional = Vec::new();
    for (value, is_json) in &job.positional {
        positional.push(if *is_json {
            serde_json::from_str(value).map_err(|e| (2, format!("--jsonargs: {e}")))?
        } else {
            serde_json::Value::String(value.clone())
        });
    }
    let args = serde_json::json!({ "positional": positional, "named": named_json });
    names.push("$ENV".into());
    values.push(to_val("{}").map_err(|e| (2, e))?);
    names.push("$ARGS".into());
    values.push(to_val(&args.to_string()).map_err(|e| (2, e))?);

    // Inputs.
    // The input is weighed as it is read, like the values a program
    // builds: millions of empty lines or of small numbers are small as text
    // and large as values.
    let mut inputs: Vec<Val> = Vec::new();
    let mut left = MAX_WEIGHT;
    let mut take = |inputs: &mut Vec<Val>, value: Val| -> Result<(), Failure> {
        if !weighs_at_most(&value, &mut left) {
            return Err((
                2,
                format!(
                    "the input holds more than jq takes at once ({} MiB as values, 16 bytes for each one). Select less first, with head or grep.",
                    MAX_WEIGHT >> 20
                ),
            ));
        }
        inputs.push(value);
        Ok(())
    };
    if job.raw_input {
        if job.slurp {
            take(&mut inputs, Val::from(job.input.clone()))?;
        } else {
            for line in job.input.lines() {
                take(&mut inputs, Val::from(line.to_string()))?;
            }
        }
    } else {
        check_nesting(&job.input).map_err(|e| (2, e))?;
        for item in read::parse_many(job.input.as_bytes()) {
            let value = item.map_err(|e| (2, format!("the input is not JSON: {e}")))?;
            take(&mut inputs, value)?;
        }
        if job.slurp {
            inputs = vec![inputs.into_iter().collect()];
        }
    }
    names.push("$__inputs".into());
    let run_on: Vec<Val> = if job.null_input {
        values.push(inputs.into_iter().collect());
        vec![Val::Null]
    } else {
        values.push(Val::Null);
        inputs
    };

    // A syntax error is reported against the program as it was written.
    let arena = Arena::default();
    let file = File {
        code: job.program.as_str(),
        path: (),
    };
    Loader::new(Vec::new())
        .load(&arena, file)
        .map_err(|errors| (3, load_errors(errors)))?;
    let main = load::parse(job.program.as_str(), |p| p.term()).ok_or((
        3,
        "this filter cannot be run here (modules and imports are not available).".to_string(),
    ))?;

    // The definitions, with the unsafe ones replaced, then all of them and
    // the program itself rewritten to count their steps and weigh their
    // values. The loops and `range` count for themselves.
    fn parsed(source: &str) -> Vec<Def<&str>> {
        load::parse(source, |p| p.defs()).expect("the overrides parse")
    }
    let mut defs: Vec<Def<&str>> = parsed(RANGE);
    let mut loops = Some(parsed(LOOPS));
    for def in jaq_core::defs() {
        if overridden(def.name, def.args.len()) {
            defs.extend(loops.take().into_iter().flatten());
        } else {
            defs.push(guarded_def(def));
        }
    }
    defs.extend(parsed(OUTSIDE).into_iter().map(|def| guarded_def(def)));
    defs.extend(
        jaq_std::defs()
            .chain(jaq_json::defs())
            .filter(|def| !overridden(def.name, def.args.len()))
            .map(|def| guarded_def(def)),
    );
    defs.extend(parsed(FORMATS).into_iter().map(|def| guarded_def(def)));
    // The program is the last definition, so it is rewritten like the rest.
    defs.push(Def {
        name: "_main",
        args: Vec::new(),
        body: guarded(main),
    });
    let natives = jaq_core::funs::<D>()
        .chain(jaq_std::funs::<D>())
        .chain(jaq_json::funs::<D>())
        .filter_map(|(name, arity, native)| match name {
            "env" | "now" | "halt" | "debug_empty" | "stderr_empty" | "input" | "inputs" => None,
            // Replaced by the ones in `own_funs`.
            "matches" | "split_matches" | "split_" => None,
            "range" => Some(("_range", arity, native)),
            "fromjson" => Some(("_fromjson", arity, native)),
            "explode" => Some(("_explode", arity, native)),
            "indices" => Some(("_indices", arity, native)),
            _ => Some((name, arity, native)),
        });
    let own = own_funs::<D>();

    let modules = Loader::new(defs)
        .load(
            &arena,
            File {
                code: "_main",
                path: (),
            },
        )
        .map_err(|errors| (3, load_errors(errors)))?;
    let filter = Compiler::default()
        .with_funs(natives.chain(own).map(shorter))
        .with_global_vars(names.iter().map(String::as_str))
        .compile(modules)
        .map_err(|errors| {
            let mut lines = Vec::new();
            for (_, undefined) in errors {
                for (name, kind) in undefined {
                    lines.push(format!("{} `{name}` is not defined", kind.as_str()));
                }
            }
            (3, lines.join("; "))
        })?;

    HELD_AT_START.with(|held| held.set(super::held()));
    STEPS_LEFT.with(|left| left.set(STEPS));
    TURNS_LEFT.with(|left| left.set(TURNS));
    DEADLINE.with(|deadline| deadline.set(crate::utils::now().saturating_add(job.millis)));
    let pp = write::Pp {
        indent: (!job.compact).then(|| job.indent.clone()),
        sort_keys: job.sort_keys,
        sep_space: !job.compact,
        ..Default::default()
    };
    let mut last: Option<bool> = None;
    let mut buffer: Vec<u8> = Vec::new();
    for input in run_on {
        let ctx = Ctx::<D>::new(&filter.lut, Vars::new(values.clone()));
        for result in filter.id.run((ctx, input)) {
            let value = match result {
                Ok(value) => value,
                Err(exn) => {
                    flush(&mut buffer, done);
                    return match exn.get_err() {
                        Ok(error) => Err((5, format!("error: {error}"))),
                        Err(_) => Err((5, "the program stopped".into())),
                    };
                }
            };
            last = Some(!matches!(value, Val::Null | Val::Bool(false)));
            let too_large = || {
                (
                    5,
                    format!(
                        "the output is larger than {} bytes. Select less.",
                        job.limit
                    ),
                )
            };
            match &value {
                Val::TStr(text) | Val::BStr(text) if job.raw_output => {
                    if buffer.len().saturating_add(text.len()) > job.limit {
                        return Err(too_large());
                    }
                    buffer.extend_from_slice(text)
                }
                other => {
                    // Stopped while it is written, not measured afterwards.
                    let mut capped = Capped {
                        buffer: &mut buffer,
                        limit: job.limit,
                    };
                    if write::write(&mut capped, &pp, 0, other).is_err() {
                        return Err(too_large());
                    }
                }
            }
            if !job.join_output {
                buffer.push(b'\n');
            }
            if buffer.len() > job.limit {
                buffer.clear();
                return Err(too_large());
            }
        }
    }
    flush(&mut buffer, done);
    Ok(match (job.exit_status, last) {
        (false, _) | (true, Some(true)) => 0,
        (true, Some(false)) => 1,
        (true, None) => 4,
    })
}

/// Takes what a program prints, up to a limit. A value that passed its
/// weight can still print as gigabytes: a million numbers 250 levels deep
/// are each indented 250 times.
struct Capped<'b> {
    buffer: &'b mut Vec<u8>,
    limit: usize,
}

impl std::io::Write for Capped<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.buffer.len().saturating_add(bytes.len()) > self.limit {
            return Err(std::io::Error::other("too large"));
        }
        self.buffer.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The native functions are named by `'static` strings; the compiler wants
/// the names to live as long as the program text.
fn shorter<'s, A, F>((name, arity, native): (&'static str, A, F)) -> (&'s str, A, F) {
    (name, arity, native)
}

fn flush(buffer: &mut Vec<u8>, done: &mut Done) {
    done.stdout.push_str(&String::from_utf8_lossy(buffer));
    buffer.clear();
}

fn load_errors(errors: load::Errors<&str, ()>) -> String {
    let near = |rest: &str| -> String {
        let shown: String = rest.chars().take(30).collect();
        if shown.is_empty() {
            "the end of the filter".into()
        } else {
            format!("`{shown}`")
        }
    };
    let mut lines = Vec::new();
    for (_, error) in errors {
        match error {
            load::Error::Io(items) => lines.extend(
                items
                    .into_iter()
                    .map(|(path, why)| format!("{path}: {why}")),
            ),
            load::Error::Lex(items) => lines.extend(items.into_iter().map(|(expected, rest)| {
                format!(
                    "syntax error: expected {} at {}",
                    expected.as_str(),
                    near(rest)
                )
            })),
            load::Error::Parse(items) => {
                lines.extend(items.into_iter().map(|(expected, found)| {
                    format!(
                        "syntax error: expected {} at {}",
                        expected.as_str(),
                        near(found)
                    )
                }))
            }
        }
    }
    lines.join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jq_with(args: &[&str], input: &str, files: &Files) -> (String, String, i32) {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let mut out = Output::new(1 << 20);
        let status = run(
            &args,
            &mut Stdin::new(input.into()),
            files,
            &mut out,
            1 << 20,
            &crate::shell::Clock::unlimited(),
        );
        (out.stdout(), out.stderr(), status)
    }

    fn jq(args: &[&str], input: &str) -> String {
        let (stdout, stderr, status) = jq_with(args, input, &Files::new(1 << 20, 8));
        assert_eq!(status, 0, "jq {args:?} failed: {stderr}");
        stdout
    }

    fn jq_err(args: &[&str], input: &str) -> (String, i32) {
        let (_, stderr, status) = jq_with(args, input, &Files::new(1 << 20, 8));
        (stderr, status)
    }

    #[test]
    fn selects_and_formats() {
        let rows = "{\"name\":\"a\",\"n\":1}\n{\"name\":\"b\",\"n\":2}\n";
        assert_eq!(jq(&["-r", ".name"], rows), "a\nb\n");
        assert_eq!(
            jq(&["-c", "select(.n > 1)"], rows),
            "{\"name\":\"b\",\"n\":2}\n"
        );
        assert_eq!(jq(&["-s", "map(.n) | add"], rows), "3\n");
        assert_eq!(
            jq(&["-s", "-c", "group_by(.name) | map(length)"], rows),
            "[1,1]\n"
        );
        assert_eq!(jq(&["."], "{\"a\":[1]}"), "{\n  \"a\": [\n    1\n  ]\n}\n");
        assert_eq!(
            jq(&["-S", "-c", "."], "{\"b\":1,\"a\":2}"),
            "{\"a\":2,\"b\":1}\n"
        );
        assert_eq!(jq(&["-rc", ".[]"], "[\"x\",1]"), "x\n1\n");
        assert_eq!(jq(&["-j", ".[]"], "[\"x\",\"y\"]"), "xy");
        assert_eq!(
            jq(&["-r", "@csv"], "[\"a\",1,\"q\\\"q\"]"),
            "\"a\",1,\"q\"\"q\"\n"
        );
        assert_eq!(jq(&["-r", "@tsv"], "[\"a\\tb\",1,null]"), "a\\tb\t1\t\n");
        assert_eq!(jq(&["-r", "@base64d"], "\"aGk=\""), "hi\n");
        assert_eq!(
            jq(&["-r", "\"\\(.a) is \\(.b)\""], "{\"a\":1,\"b\":\"x\"}"),
            "1 is x\n"
        );
        assert_eq!(
            jq(
                &["-r", "[.[] | ascii_upcase] | join(\"-\")"],
                "[\"a\",\"b\"]"
            ),
            "A-B\n"
        );
        assert_eq!(
            jq(&["-c", "[.[] | test(\"^a\")]"], "[\"ab\",\"ba\"]"),
            "[true,false]\n"
        );
    }

    #[test]
    fn arguments_and_inputs() {
        assert_eq!(jq(&["-n", "--arg", "x", "1", "$x"], ""), "\"1\"\n");
        assert_eq!(
            jq(&["-n", "--argjson", "x", "{\"a\":1}", "$x.a"], ""),
            "1\n"
        );
        assert_eq!(jq(&["-n", "-c", "[inputs]"], "1 2 3"), "[1,2,3]\n");
        // Without `input` in the filter, `-n` leaves stdin alone.
        assert_eq!(jq(&["-n", "1"], "not json"), "1\n");
        assert_eq!(jq(&["-R", "."], "a\nb\n"), "\"a\"\n\"b\"\n");
        assert_eq!(jq(&["-Rs", "length"], "a\nb\n"), "4\n");
        assert_eq!(
            jq(&["-n", "-c", "$ARGS.positional", "--args", "a", "b"], ""),
            "[\"a\",\"b\"]\n"
        );
        assert_eq!(jq(&["-n", "-c", "[range(3)]"], ""), "[0,1,2]\n");
        assert_eq!(jq(&["-n", "[limit(3; repeat(1))] | length"], ""), "3\n");
        assert_eq!(
            jq(&["-c", "[.. | numbers]"], "{\"a\":[1,{\"b\":2}]}"),
            "[1,2]\n"
        );

        let mut files = Files::new(1 << 20, 8);
        files
            .write("/tmp/a.json", "{\"k\":1}\n{\"k\":2}\n", false)
            .unwrap();
        let (stdout, _, status) = jq_with(&["-c", ".k", "/tmp/a.json"], "", &files);
        assert_eq!((stdout.as_str(), status), ("1\n2\n", 0));
        let (stdout, _, _) = jq_with(
            &[
                "-n",
                "-c",
                "--slurpfile",
                "rows",
                "/tmp/a.json",
                "$rows | map(.k)",
            ],
            "",
            &files,
        );
        assert_eq!(stdout, "[1,2]\n");
        let (_, stderr, status) = jq_with(&[".", "/etc/passwd"], "", &files);
        assert_ne!(status, 0);
        assert!(stderr.contains("/etc/passwd"), "{stderr}");
    }

    #[test]
    fn exit_status_follows_the_last_value() {
        let files = Files::new(1 << 20, 8);
        assert_eq!(jq_with(&["-e", ".a"], "{\"a\":1}", &files).2, 0);
        assert_eq!(jq_with(&["-e", ".a"], "{\"a\":null}", &files).2, 1);
        assert_eq!(jq_with(&["-e", "empty"], "{}", &files).2, 4);
    }

    #[test]
    fn errors_say_what_is_wrong() {
        let (stderr, status) = jq_err(&[".a |"], "{}");
        assert_eq!(status, 3);
        assert!(stderr.starts_with("jq: syntax error"), "{stderr}");
        let (stderr, status) = jq_err(&["nosuchfilter"], "{}");
        assert_eq!(status, 3);
        assert!(stderr.contains("nosuchfilter"), "{stderr}");
        let (stderr, status) = jq_err(&["."], "{not json");
        assert_eq!(status, 2);
        assert!(stderr.contains("not JSON"), "{stderr}");
        let (stderr, status) = jq_err(&[".a.b"], "{\"a\":\"text\"}");
        assert_eq!(status, 5);
        assert!(stderr.contains("error"), "{stderr}");
        let (stderr, status) = jq_err(&["error(\"boom\")"], "1");
        assert_eq!(status, 5);
        assert!(stderr.contains("boom"), "{stderr}");
        assert_eq!(jq_err(&[], "").1, 2);
        assert_eq!(jq_err(&["--frob", "."], "").1, 2);
    }

    #[test]
    fn the_environment_is_not_readable() {
        std::env::set_var("ATOMIC_SHELL_JQ_PROBE", "leaks");
        assert_eq!(jq(&["-n", "-c", "env"], ""), "{}\n");
        assert_eq!(jq(&["-n", "-c", "$ENV"], ""), "{}\n");
        assert_eq!(jq(&["-n", "env.ATOMIC_SHELL_JQ_PROBE"], ""), "null\n");
        assert_eq!(jq(&["-n", "$ENV.PATH"], ""), "null\n");
    }

    #[test]
    fn halt_and_debug_do_not_reach_the_process() {
        let (stderr, status) = jq_err(&["-n", "halt"], "");
        assert_eq!(status, 5);
        assert!(stderr.contains("halt"), "{stderr}");
        assert_eq!(jq_err(&["-n", "\"x\" | halt_error"], "").1, 5);
        assert_eq!(jq(&["-n", "1 | debug | stderr"], ""), "1\n");
        assert!(jq(&["-n", "now > 1600000000"], "").starts_with("true"));
    }

    #[test]
    fn loops_end_at_the_step_budget() {
        for program in [
            "repeat(1) | empty",
            "[repeat(1)] | length",
            "last(range(0; 1; 0))",
            "[range(1000000000)] | length",
            "1 | until(false; . + 1)",
            "[1 | while(true; . + 1)] | length",
            "last(recurse(. + 1))",
            "[limit(100000000; repeat(1))] | length",
        ] {
            let (stderr, status) = jq_err(&["-n", program], "");
            assert_eq!(status, 5, "{program}: {stderr}");
            assert!(stderr.contains("step budget"), "{program}: {stderr}");
        }
    }

    #[test]
    fn own_functions_are_refused() {
        for program in [
            "def f: f; f",
            "def f(x): x; f(1)",
            "1 | def loop: loop; loop",
        ] {
            let (stderr, status) = jq_err(&["-n", program], "");
            assert_eq!(status, 3, "{program}");
            assert!(stderr.contains("`def` is not available"), "{stderr}");
        }
        // The word in data or as a key is fine.
        assert_eq!(jq(&["-r", ".def"], "{\"def\":\"x\"}"), "x\n");
        assert_eq!(
            jq(&["-n", "-r", "\"def is a word\""], ""),
            "def is a word\n"
        );
        assert_eq!(
            jq(&["-c", "{default: .a}"], "{\"a\":1}"),
            "{\"default\":1}\n"
        );
    }

    #[test]
    fn values_cannot_grow_without_bound() {
        let started = std::time::Instant::now();
        for program in [
            // A string doubled forty times.
            "reduce range(40) as $i (\"x\"; . + .) | length",
            "\"x\" * 1000000000 | length",
            "reduce range(40) as $i (\"x\"; \"\\(.)\\(.)\") | length",
            // A small value that is shared forty levels deep is huge once
            // it is written out or walked.
            "reduce range(40) as $i (1; [., .]) | tojson | length",
            "reduce range(40) as $i (1; [., .]) | [..] | length",
            "reduce range(40) as $i (1; {a: ., b: .}) | tostring | length",
            "[range(100000)] | [.[] as $a | .[] as $b | 1] | length",
            "[limit(30; repeat(\"xxxxxxxxxxxxxxxx\"))] | reduce .[] as $s (\"x\"; . * 2 + $s) | length",
            "reduce range(40) as $i ([1]; . + .) | length",
            "[range(64)] | reduce .[] as $i (\"ab\"; . *= 2) | length",
        ] {
            let (stderr, status) = jq_err(&["-n", program], "");
            assert_eq!(status, 5, "{program}: {stderr}");
            assert!(
                stderr.contains("budget") || stderr.contains("larger than"),
                "{program}: {stderr}"
            );
        }
        // Shared structure written straight to the output stops at the cap.
        let (stderr, status) = jq_err(&["-n", "-c", "reduce range(40) as $i (1; [., .])"], "");
        assert_eq!(status, 5, "{stderr}");
        assert!(started.elapsed().as_secs() < 60);
    }

    #[test]
    fn a_heavy_pattern_or_a_slow_program_ends() {
        let started = std::time::Instant::now();
        for program in [
            "\"a\" | test(\"(a{1000}){1000}{1000}\")",
            "[range(3000)] | map(tostring) | join(\"\") | [match(\"(.*)*(.*)*x\"; \"g\")] | length",
            "[range(200000)] | sort_by(-.) | group_by(. % 7) | map(length) | add",
        ] {
            let (_, _, status) = jq_with(&["-n", program], "", &Files::new(1 << 20, 8));
            assert!(
                status == 0 || status == 5 || status == 3,
                "{program}: {status}"
            );
        }
        assert!(started.elapsed().as_secs() < 30, "{:?}", started.elapsed());
    }

    #[test]
    fn guarded_programs_still_update_paths() {
        assert_eq!(jq(&["-c", ".[] |= . + 1"], "[1,2]"), "[2,3]\n");
        assert_eq!(jq(&["-c", ".a *= 2"], "{\"a\":3}"), "{\"a\":6}\n");
        assert_eq!(
            jq(&["-c", ".a += 1 | .b //= 5"], "{\"a\":3}"),
            "{\"a\":4,\"b\":5}\n"
        );
        assert_eq!(jq(&["-c", "del(.[] | select(. > 1))"], "[1,2,3]"), "[1]\n");
        assert_eq!(
            jq(
                &["-c", "walk(if type == \"number\" then . + 1 else . end)"],
                "{\"a\":[1,{\"b\":2}]}"
            ),
            "{\"a\":[2,{\"b\":3}]}\n"
        );
        assert_eq!(
            jq(&["-c", "[paths]"], "{\"a\":[1]}"),
            "[[\"a\"],[\"a\",0]]\n"
        );
        assert_eq!(
            jq(
                &["-c", "to_entries | map(select(.value > 1)) | from_entries"],
                "{\"a\":1,\"b\":2}"
            ),
            "{\"b\":2}\n"
        );
        assert_eq!(
            jq(
                &[
                    "-c",
                    "[.[] | {n: .n, big: (.n > 1 and .n < 9)}] | group_by(.big) | map(length)"
                ],
                "[{\"n\":1},{\"n\":2},{\"n\":3}]"
            ),
            "[1,2]\n"
        );
        assert_eq!(
            jq(
                &["-r", ".[] | \"\\(.a)-\\(.b // \"none\")\" | ascii_upcase"],
                "[{\"a\":\"x\"}]"
            ),
            "X-NONE\n"
        );
        assert_eq!(
            jq(
                &[
                    "-c",
                    ". as [$a, {b: $b}] | [$a, $b] | (.. | numbers) |= . * 10"
                ],
                "[1,{\"b\":2}]"
            ),
            "[10,20]\n"
        );
        assert_eq!(jq(&["-c", "[limit(3; repeat(1))], first(range(10; 0; -1)), ([.[] | tostring] | join(\",\"))"], "[1,2]"), "[1,1,1]\n10\n\"1,2\"\n");
        assert_eq!(
            jq(&["-r", "@csv, @tsv, (map(tostring) | @sh)"], "[1,\"a b\"]"),
            "1,\"a b\"\n1\ta b\n'1' 'a b'\n"
        );
    }

    #[test]
    fn deep_values_do_not_overflow_the_stack() {
        let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        let (stderr, status) = jq_err(&["."], &deep);
        assert_eq!(status, 2);
        assert!(stderr.contains("nests deeper"), "{stderr}");
        // Built inside the program: bounded by the step budget, and the big
        // stack takes what that allows.
        // This one ends at its time, so it gets the time of a real program
        // and not the longer one the tests have.
        let args = ["-n", "reduce range(150000) as $i (0; [.]) | 1"].map(String::from);
        let mut out = Output::new(1 << 20);
        let status = run(
            &args,
            &mut Stdin::empty(),
            &Files::new(1 << 20, 8),
            &mut out,
            1 << 20,
            &crate::shell::Clock::new(crate::utils::now, crate::utils::now() + 5_000),
        );
        assert!(status == 0 || status == 5, "{status}: {}", out.stderr());
    }

    #[test]
    fn output_is_capped() {
        let args: Vec<String> = ["-n", "range(100000) | \"0123456789\""]
            .iter()
            .map(|a| a.to_string())
            .collect();
        let mut out = Output::new(1 << 20);
        let status = run(
            &args,
            &mut Stdin::empty(),
            &Files::new(1 << 20, 8),
            &mut out,
            10_000,
            &crate::shell::Clock::unlimited(),
        );
        assert_eq!(status, 5);
        assert!(
            out.stderr().contains("larger than 10000 bytes"),
            "{}",
            out.stderr()
        );
        assert!(out.stdout().is_empty());
    }
}
