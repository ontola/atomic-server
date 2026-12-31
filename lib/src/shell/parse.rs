//! The parser: bash source to a small tree. It covers the subset of bash that
//! models write (see `planning/agent-shell.md`): pipelines, `;`, `&&`, `||`,
//! quoting, variables, `$(...)`, `$((...))`, redirects, here-documents,
//! `if`, `for`, `while`, `until`, `case`, functions, `[[ ]]` and `(( ))`.
//! What it does not know (arrays, background jobs, `select`, coprocesses) is a
//! parse error that names the construct, never a silent misreading.

use std::rc::Rc;

/// A command, simple or compound.
#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    Simple(Simple),
    /// `a | b | c`, optionally negated with `!`.
    Pipeline {
        negate: bool,
        stages: Vec<Node>,
    },
    /// `a && b || c`: the first, then `(is_and, command)` pairs.
    AndOr {
        first: Box<Node>,
        rest: Vec<(bool, Node)>,
    },
    /// Commands one after the other.
    List(Vec<Node>),
    If {
        clauses: Vec<(Node, Node)>,
        otherwise: Option<Box<Node>>,
    },
    While {
        until: bool,
        cond: Box<Node>,
        body: Box<Node>,
    },
    For {
        var: String,
        /// `None`: the positional parameters.
        words: Option<Vec<Word>>,
        body: Box<Node>,
    },
    /// `for ((init; cond; step))`.
    ForArith {
        init: String,
        cond: String,
        step: String,
        body: Box<Node>,
    },
    Case {
        word: Word,
        arms: Vec<(Vec<Word>, Node)>,
    },
    /// `{ ...; }` and `( ... )`. A subshell runs with a copy of the variables.
    Group {
        body: Box<Node>,
        subshell: bool,
    },
    Function {
        name: String,
        body: Rc<Node>,
    },
    /// `[[ ... ]]`: its words and operators, in order.
    Cond(Vec<Word>),
    /// `(( expr ))`.
    Arith(String),
    /// A compound command with redirects after it.
    Redirected {
        node: Box<Node>,
        redirects: Vec<Redirect>,
    },
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Simple {
    /// `NAME=value` before the command; the flag is `+=`.
    pub assigns: Vec<(String, bool, Word)>,
    pub words: Vec<Word>,
    pub redirects: Vec<Redirect>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Redirect {
    /// The file descriptor on the left; `None` is the operator's default.
    pub fd: Option<u8>,
    pub op: RedirOp,
    pub target: Word,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RedirOp {
    /// `> file`
    Out,
    /// `>> file`
    Append,
    /// `< file`
    In,
    /// `>&2`, `2>&1`: the target is the descriptor number.
    Dup,
    /// `&> file` and `&>> file`
    Both { append: bool },
    /// `<<EOF`: the target is the body.
    HereDoc,
    /// `<<< word`
    HereString,
}

/// A word: parts that are joined after expansion.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Word(pub Vec<Part>);

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    /// Unquoted text: globbed, and split when it comes from an expansion.
    Lit(String),
    /// Text from single quotes or a backslash: taken as it is.
    Quoted(String),
    /// Double quotes: expanded, never split or globbed.
    Dq(Vec<Part>),
    Param(Param),
    /// `$(...)` and backticks.
    Cmd(Rc<Node>),
    /// `$((...))`
    Arith(String),
    /// `<(...)`: the command's output as a scratch file.
    ProcSub(Rc<Node>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub name: String,
    pub op: ParamOp,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParamOp {
    Plain,
    /// `${#x}`
    Length,
    /// `${x:-w}`, `${x:=w}`, `${x:+w}`, `${x:?w}`; `colon` also treats empty as unset.
    Default {
        colon: bool,
        kind: char,
        word: Word,
    },
    /// `${x#p}`, `${x##p}`, `${x%p}`, `${x%%p}`
    Trim {
        suffix: bool,
        longest: bool,
        pattern: Word,
    },
    /// `${x/p/r}` and `${x//p/r}`
    Replace {
        all: bool,
        pattern: Word,
        with: Word,
    },
    /// `${x:offset:length}`
    Substr {
        offset: String,
        length: Option<String>,
    },
    /// `${x^^}` and `${x,,}`
    Case {
        upper: bool,
    },
}

impl Word {
    /// The word's text when it is one plain literal (a reserved word, say).
    pub fn literal(&self) -> Option<&str> {
        match self.0.as_slice() {
            [Part::Lit(s)] => Some(s),
            _ => None,
        }
    }

    pub fn lit(s: &str) -> Word {
        Word(vec![Part::Lit(s.to_string())])
    }
}

/// Words that end a list when they stand where a command would start.
const CLOSERS: [&str; 8] = ["then", "do", "done", "fi", "else", "elif", "esac", "}"];

pub struct Parser {
    src: Vec<char>,
    pos: usize,
    depth: usize,
    /// Characters the parser may still read a second time: see `rescan`.
    rescans: usize,
    /// The line of the script this text starts on. `None` where its lines and
    /// columns are not those of the script: errors then name no position.
    first_line: Option<usize>,
    /// Where here-documents were cut out of `src`, in order, and the line of
    /// the script that follows each.
    cuts: Vec<(usize, usize)>,
}

type PResult<T> = Result<T, String>;

/// Parses the expansions in a piece of text (`$x`, `${x}`, `$(...)`), as
/// inside double quotes. Used for arithmetic, where quotes are ordinary text.
pub fn parse_expansions(text: &str) -> PResult<Vec<Part>> {
    let mut parser = Parser::inside(text.chars().collect(), 0, None);
    parser.dq_parts(false)
}

/// Parses a whole script.
pub fn parse(source: &str) -> PResult<Node> {
    let mut parser = Parser::new(source.chars().collect(), 0);
    let list = parser.list()?;
    parser.skip_blank_lines();
    if parser.pos < parser.src.len() {
        return Err(parser.unexpected());
    }
    Ok(list)
}

fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn is_meta(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>'
    )
}

impl Parser {
    fn new(src: Vec<char>, depth: usize) -> Self {
        // Reading is linear but for two places that look ahead and come
        // back: `$((` that turns out to be `$( (`, and a here-document, which
        // is cut out of the text. Each may do so some sixty times over.
        let rescans = src.len().saturating_mul(64).saturating_add(1 << 20);
        Self {
            src,
            pos: 0,
            depth,
            rescans,
            first_line: Some(1),
            cuts: Vec::new(),
        }
    }

    /// Text from within a script, with the line it starts on if that is known.
    fn inside(src: Vec<char>, depth: usize, first_line: Option<usize>) -> Self {
        Self {
            first_line,
            ..Self::new(src, depth)
        }
    }

    /// Counts characters that are read or moved again. A script made to
    /// do that for every few characters is quadratic; it is refused.
    fn rescan(&mut self, chars: usize) -> PResult<()> {
        match self.rescans.checked_sub(chars) {
            Some(left) => {
                self.rescans = left;
                Ok(())
            }
            None => {
                Err("syntax error: too many here-documents or unclosed `$((` for one script".into())
            }
        }
    }

    fn peek(&self) -> Option<char> {
        self.src.get(self.pos).copied()
    }

    fn peek_at(&self, offset: usize) -> Option<char> {
        self.src.get(self.pos + offset).copied()
    }

    fn starts_with(&self, text: &str) -> bool {
        text.chars()
            .enumerate()
            .all(|(i, c)| self.peek_at(i) == Some(c))
    }

    fn eat(&mut self, text: &str) -> bool {
        if self.starts_with(text) {
            self.pos += text.chars().count();
            true
        } else {
            false
        }
    }

    fn unexpected(&self) -> String {
        let rest: String = self.src[self.pos..].iter().take(20).collect();
        if rest.is_empty() {
            format!(
                "syntax error: unexpected end of script{}",
                self.at(self.pos)
            )
        } else {
            format!(
                "syntax error near `{}`{}",
                rest.trim_end(),
                self.at(self.pos)
            )
        }
    }

    /// " (line L, column C)" of a character position, appended to a syntax
    /// error so a script of any size says where parsing failed. Columns
    /// count characters, as the parser does. Empty where the position in the
    /// script is not known.
    fn at(&self, pos: usize) -> String {
        let Some(line) = self.line_of(pos) else {
            return String::new();
        };
        let before = &self.src[..pos.min(self.src.len())];
        let column = before.iter().rev().take_while(|c| **c != '\n').count() + 1;
        format!(" (line {line}, column {column})")
    }

    /// The line of the script a position is on. Counts from the last
    /// here-document before it, so many of those do not make it slow.
    fn line_of(&self, pos: usize) -> Option<usize> {
        let cut = self.cuts.iter().rev().find(|(place, _)| *place <= pos);
        let (from, line) = cut.copied().or(self.first_line.map(|line| (0, line)))?;
        let between = &self.src[from..pos.min(self.src.len())];
        Some(line + between.iter().filter(|c| **c == '\n').count())
    }

    /// Spaces, tabs, line continuations and a comment.
    fn skip_space(&mut self) {
        loop {
            match self.peek() {
                Some(' ' | '\t') => self.pos += 1,
                Some('\\') if self.peek_at(1) == Some('\n') => self.pos += 2,
                Some('#') => {
                    while self.peek().is_some_and(|c| c != '\n') {
                        self.pos += 1;
                    }
                }
                _ => break,
            }
        }
    }

    /// Like `skip_space`, and newlines and `;` too.
    fn skip_blank_lines(&mut self) {
        loop {
            self.skip_space();
            match self.peek() {
                Some('\n') => self.pos += 1,
                Some(';') if self.peek_at(1) != Some(';') => self.pos += 1,
                _ => break,
            }
        }
    }

    /// The literal word at the cursor, if the next word is plain text.
    fn peek_literal(&self) -> Option<String> {
        let mut text = String::new();
        let mut at = self.pos;
        while let Some(&c) = self.src.get(at) {
            if is_meta(c) {
                break;
            }
            if matches!(c, '\'' | '"' | '$' | '`' | '\\') {
                return None;
            }
            text.push(c);
            at += 1;
        }
        (!text.is_empty()).then_some(text)
    }

    fn at_closer(&self) -> bool {
        match self.peek() {
            None | Some(')') => true,
            Some(';') => self.peek_at(1) == Some(';'),
            _ => self
                .peek_literal()
                .is_some_and(|w| CLOSERS.contains(&w.as_str())),
        }
    }

    /// Consumes the reserved word `word`, or fails.
    fn expect_word(&mut self, word: &str) -> PResult<()> {
        self.skip_blank_lines();
        if self.peek_literal().as_deref() == Some(word) {
            self.pos += word.chars().count();
            Ok(())
        } else {
            Err(format!(
                "syntax error: expected `{word}`. {}",
                self.unexpected()
            ))
        }
    }

    /// One level deeper. Every way the parser can call itself goes through
    /// here: a command list, a function body, the word inside `${...}`.
    fn enter(&mut self) -> PResult<()> {
        self.depth = self.depth.saturating_add(1);
        if self.depth > super::MAX_DEPTH {
            return Err(format!("syntax error: {}", super::too_deep()));
        }
        Ok(())
    }

    fn leave(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    /// Commands up to a closing word, `)`, `;;` or the end.
    fn list(&mut self) -> PResult<Node> {
        self.enter()?;
        let mut nodes = Vec::new();
        loop {
            self.skip_blank_lines();
            if self.at_closer() {
                break;
            }
            nodes.push(self.and_or()?);
            self.skip_space();
            match self.peek() {
                Some('&') => return Err(
                    "background jobs (&) are not supported: run the commands one after the other"
                        .into(),
                ),
                Some(';' | '\n') | None | Some(')') => {}
                _ if self.at_closer() => {}
                _ => return Err(self.unexpected()),
            }
        }
        self.leave();
        Ok(match nodes.len() {
            1 => nodes.remove(0),
            _ => Node::List(nodes),
        })
    }

    fn and_or(&mut self) -> PResult<Node> {
        let first = self.pipeline()?;
        let mut rest = Vec::new();
        loop {
            self.skip_space();
            let is_and = if self.eat("&&") {
                true
            } else if self.eat("||") {
                false
            } else {
                break;
            };
            self.skip_blank_lines();
            rest.push((is_and, self.pipeline()?));
        }
        Ok(if rest.is_empty() {
            first
        } else {
            Node::AndOr {
                first: Box::new(first),
                rest,
            }
        })
    }

    fn pipeline(&mut self) -> PResult<Node> {
        self.skip_space();
        let mut negate = false;
        while self.peek() == Some('!') && self.peek_at(1).is_none_or(|c| c == ' ' || c == '\t') {
            self.pos += 1;
            negate = !negate;
            self.skip_space();
        }
        let mut stages = vec![self.command()?];
        loop {
            self.skip_space();
            if self.peek() == Some('|') && self.peek_at(1) != Some('|') {
                self.pos += 1;
                // `|&` also pipes stderr.
                if self.eat("&") {
                    let last = stages.pop().expect("a stage was parsed");
                    stages.push(Node::Redirected {
                        node: Box::new(last),
                        redirects: vec![Redirect {
                            fd: Some(2),
                            op: RedirOp::Dup,
                            target: Word::lit("1"),
                        }],
                    });
                }
                self.skip_blank_lines();
                stages.push(self.command()?);
            } else {
                break;
            }
        }
        Ok(if stages.len() == 1 && !negate {
            stages.remove(0)
        } else {
            Node::Pipeline { negate, stages }
        })
    }

    fn command(&mut self) -> PResult<Node> {
        self.skip_space();
        let compound = match self.peek() {
            Some('(') if self.peek_at(1) == Some('(') => {
                self.pos += 2;
                Some(Node::Arith(self.until_double_paren()?))
            }
            Some('(') => {
                self.pos += 1;
                let body = self.list()?;
                self.skip_blank_lines();
                if !self.eat(")") {
                    return Err(format!("syntax error: expected `)`. {}", self.unexpected()));
                }
                Some(Node::Group {
                    body: Box::new(body),
                    subshell: true,
                })
            }
            _ => match self.peek_literal().as_deref() {
                Some("if") => Some(self.if_command()?),
                Some("while") | Some("until") => Some(self.while_command()?),
                Some("for") => Some(self.for_command()?),
                Some("case") => Some(self.case_command()?),
                Some("{") => {
                    self.pos += 1;
                    let body = self.list()?;
                    self.expect_word("}")?;
                    Some(Node::Group {
                        body: Box::new(body),
                        subshell: false,
                    })
                }
                Some("[[") => {
                    self.pos += 2;
                    Some(self.cond_command()?)
                }
                Some("function") => {
                    self.pos += "function".len();
                    self.skip_space();
                    let name = self.name()?;
                    self.skip_space();
                    if self.eat("(") {
                        self.skip_space();
                        if !self.eat(")") {
                            return Err(self.unexpected());
                        }
                    }
                    Some(self.function_body(name)?)
                }
                Some("select") | Some("coproc") => {
                    return Err(format!(
                        "`{}` is not supported in this shell",
                        self.peek_literal().unwrap_or_default()
                    ))
                }
                Some(word) if CLOSERS.contains(&word) => return Err(self.unexpected()),
                _ => None,
            },
        };
        let Some(node) = compound else {
            return self.simple();
        };
        if matches!(node, Node::Function { .. }) {
            return Ok(node);
        }
        let mut redirects = Vec::new();
        loop {
            self.skip_space();
            match self.redirect()? {
                Some(r) => redirects.push(r),
                None => break,
            }
        }
        Ok(if redirects.is_empty() {
            node
        } else {
            Node::Redirected {
                node: Box::new(node),
                redirects,
            }
        })
    }

    fn name(&mut self) -> PResult<String> {
        let start = self.pos;
        while self
            .peek()
            .is_some_and(|c| is_name_char(c) || c == '-' || c == '.')
        {
            self.pos += 1;
        }
        if start == self.pos {
            return Err(self.unexpected());
        }
        Ok(self.src[start..self.pos].iter().collect())
    }

    fn function_body(&mut self, name: String) -> PResult<Node> {
        self.skip_blank_lines();
        // `f() g() h() ...`: a body is a command, which may be a definition.
        self.enter()?;
        let body = self.command()?;
        self.leave();
        Ok(Node::Function {
            name,
            body: Rc::new(body),
        })
    }

    fn if_command(&mut self) -> PResult<Node> {
        self.pos += 2;
        let mut clauses = Vec::new();
        let mut otherwise = None;
        loop {
            let cond = self.list()?;
            self.expect_word("then")?;
            let body = self.list()?;
            clauses.push((cond, body));
            self.skip_blank_lines();
            match self.peek_literal().as_deref() {
                Some("elif") => self.pos += 4,
                Some("else") => {
                    self.pos += 4;
                    otherwise = Some(Box::new(self.list()?));
                    self.expect_word("fi")?;
                    break;
                }
                _ => {
                    self.expect_word("fi")?;
                    break;
                }
            }
        }
        Ok(Node::If { clauses, otherwise })
    }

    fn while_command(&mut self) -> PResult<Node> {
        let until = self.peek_literal().as_deref() == Some("until");
        self.pos += 5;
        let cond = self.list()?;
        self.expect_word("do")?;
        let body = self.list()?;
        self.expect_word("done")?;
        Ok(Node::While {
            until,
            cond: Box::new(cond),
            body: Box::new(body),
        })
    }

    fn for_command(&mut self) -> PResult<Node> {
        self.pos += 3;
        self.skip_space();
        if self.eat("((") {
            let header = self.until_double_paren()?;
            let mut parts = header.split(';').map(|s| s.trim().to_string());
            let (init, cond, step) = (
                parts.next().unwrap_or_default(),
                parts.next().unwrap_or_default(),
                parts.next().unwrap_or_default(),
            );
            self.expect_word("do")?;
            let body = self.list()?;
            self.expect_word("done")?;
            return Ok(Node::ForArith {
                init,
                cond,
                step,
                body: Box::new(body),
            });
        }
        let var = self.name()?;
        self.skip_space();
        let mut words = None;
        if self.peek_literal().as_deref() == Some("in") {
            self.pos += 2;
            let mut list = Vec::new();
            loop {
                self.skip_space();
                match self.peek() {
                    Some(';' | '\n') | None => break,
                    _ => list.push(self.word_here()?),
                }
            }
            words = Some(list);
        }
        self.expect_word("do")?;
        let body = self.list()?;
        self.expect_word("done")?;
        Ok(Node::For {
            var,
            words,
            body: Box::new(body),
        })
    }

    fn case_command(&mut self) -> PResult<Node> {
        self.pos += 4;
        self.skip_space();
        let word = self.word()?;
        self.expect_word("in")?;
        let mut arms = Vec::new();
        loop {
            self.skip_blank_lines();
            if self.peek_literal().as_deref() == Some("esac") {
                self.pos += 4;
                break;
            }
            if self.peek().is_none() {
                return Err("syntax error: `case` without `esac`".into());
            }
            self.eat("(");
            let mut patterns = Vec::new();
            loop {
                self.skip_space();
                patterns.push(self.word()?);
                // Counted, so that `a|||||...` cannot go round for nothing.
                self.rescan(1)?;
                self.skip_space();
                if !self.eat("|") {
                    break;
                }
            }
            if !self.eat(")") {
                return Err(format!(
                    "syntax error: expected `)` after a case pattern. {}",
                    self.unexpected()
                ));
            }
            let body = self.list()?;
            self.skip_blank_lines();
            if !self.eat(";;") {
                self.skip_blank_lines();
                if self.peek_literal().as_deref() != Some("esac") {
                    return Err(format!(
                        "syntax error: expected `;;`. {}",
                        self.unexpected()
                    ));
                }
            }
            arms.push((patterns, body));
        }
        Ok(Node::Case { word, arms })
    }

    /// The inside of `[[ ... ]]`: words, with the operators as literal words.
    fn cond_command(&mut self) -> PResult<Node> {
        let mut words = Vec::new();
        loop {
            while matches!(self.peek(), Some(' ' | '\t' | '\n')) {
                self.pos += 1;
            }
            if self.starts_with("]]") && self.peek_at(2).is_none_or(is_meta) {
                self.pos += 2;
                break;
            }
            if self.peek().is_none() {
                return Err("syntax error: `[[` without `]]`".into());
            }
            // The right side of `=~` is a regex: `(`, `|` and `)` are part of it.
            let regex = words.last().and_then(Word::literal) == Some("=~");
            let mut matched = false;
            for op in ["&&", "||", "(", ")", "<", ">"] {
                if !regex && self.eat(op) {
                    words.push(Word::lit(op));
                    matched = true;
                    break;
                }
            }
            if matched {
                continue;
            }
            let before = self.pos;
            words.push(self.word_with(if regex {
                WordMode::Regex
            } else {
                WordMode::Normal
            })?);
            if self.pos == before {
                // `|`, `;` or `&` by itself: no word starts here, and going
                // round again would never end.
                return Err(format!("syntax error in `[[ ]]`. {}", self.unexpected()));
            }
        }
        Ok(Node::Cond(words))
    }

    /// The text up to the `))` that closes an arithmetic expression.
    fn until_double_paren(&mut self) -> PResult<String> {
        let mut depth = 0usize;
        let mut text = String::new();
        loop {
            match self.peek() {
                None => return Err("syntax error: `((` without `))`".into()),
                Some(')') if depth == 0 && self.peek_at(1) == Some(')') => {
                    self.pos += 2;
                    return Ok(text);
                }
                Some(c) => {
                    if c == '(' {
                        depth += 1;
                    } else if c == ')' {
                        depth = depth.saturating_sub(1);
                    }
                    text.push(c);
                    self.pos += 1;
                }
            }
        }
    }

    fn simple(&mut self) -> PResult<Node> {
        let mut simple = Simple::default();
        loop {
            self.skip_space();
            if let Some(redirect) = self.redirect()? {
                simple.redirects.push(redirect);
                continue;
            }
            match self.peek() {
                None | Some('\n' | ';' | '&' | '|' | ')') => break,
                Some('(') => {
                    // `name() { ... }`
                    if simple.words.len() == 1 && simple.assigns.is_empty() {
                        if let Some(name) = simple.words[0].literal().map(str::to_string) {
                            self.pos += 1;
                            self.skip_space();
                            if self.eat(")") {
                                return self.function_body(name);
                            }
                        }
                    }
                    return Err(self.unexpected());
                }
                _ => {}
            }
            if simple.words.is_empty() {
                if let Some(assign) = self.assignment()? {
                    simple.assigns.push(assign);
                    continue;
                }
            }
            let word = self.word_here()?;
            simple.words.push(word);
        }
        if simple.words.is_empty() && simple.assigns.is_empty() && simple.redirects.is_empty() {
            return Err(self.unexpected());
        }
        Ok(Node::Simple(simple))
    }

    /// `NAME=word` or `NAME+=word` at the cursor.
    fn assignment(&mut self) -> PResult<Option<(String, bool, Word)>> {
        let mut at = self.pos;
        if !self.src.get(at).copied().is_some_and(is_name_start) {
            return Ok(None);
        }
        while self.src.get(at).copied().is_some_and(is_name_char) {
            at += 1;
        }
        let name: String = self.src[self.pos..at].iter().collect();
        let append = self.src.get(at) == Some(&'+');
        if append {
            at += 1;
        }
        if self.src.get(at) != Some(&'=') {
            return Ok(None);
        }
        self.pos = at + 1;
        if self.peek() == Some('(') {
            return Err(format!(
                "arrays are not supported ({name}=(...)): keep a list as lines in a variable or a file"
            ));
        }
        let value = if self.peek().is_none_or(is_meta) {
            Word::default()
        } else {
            self.word()?
        };
        Ok(Some((name, append, value)))
    }

    /// A redirect at the cursor, if there is one.
    fn redirect(&mut self) -> PResult<Option<Redirect>> {
        let start = self.pos;
        let mut fd = None;
        if let Some(d) = self.peek().and_then(|c| c.to_digit(10)) {
            if matches!(self.peek_at(1), Some('<' | '>')) {
                fd = Some(d as u8);
                self.pos += 1;
            }
        }
        let op = if self.starts_with("<(") {
            // Process substitution is a word, not a redirect.
            self.pos = start;
            return Ok(None);
        } else if fd.is_none() && self.eat("&>>") {
            RedirOp::Both { append: true }
        } else if fd.is_none() && self.eat("&>") {
            RedirOp::Both { append: false }
        } else if self.eat("<<<") {
            RedirOp::HereString
        } else if self.eat("<<") {
            let strip = self.eat("-");
            let body = self.heredoc(strip)?;
            return Ok(Some(Redirect {
                fd,
                op: RedirOp::HereDoc,
                target: body,
            }));
        } else if self.eat(">>") {
            RedirOp::Append
        } else if self.eat(">&") || self.eat("<&") {
            RedirOp::Dup
        } else if self.eat(">|") || self.eat(">") {
            RedirOp::Out
        } else if self.eat("<") {
            RedirOp::In
        } else {
            self.pos = start;
            return Ok(None);
        };
        self.skip_space();
        if self.peek().is_none_or(|c| is_meta(c) && c != '<') {
            return Err(format!(
                "syntax error: a redirect needs a target. {}",
                self.unexpected()
            ));
        }
        let target = self.word()?;
        Ok(Some(Redirect { fd, op, target }))
    }

    /// Reads a here-document: the delimiter at the cursor, the body from the
    /// lines after this one. The body is cut out of the source, so parsing
    /// goes on with the rest of the line.
    fn heredoc(&mut self, strip_tabs: bool) -> PResult<Word> {
        self.skip_space();
        // The delimiter starts here; every error of this function points at it.
        let open = self.pos;
        let mut delimiter = String::new();
        let mut quoted = false;
        while let Some(c) = self.peek() {
            if is_meta(c) {
                break;
            }
            match c {
                '\'' | '"' => quoted = true,
                '\\' => {
                    quoted = true;
                    self.pos += 1;
                    if let Some(next) = self.peek() {
                        delimiter.push(next);
                    }
                }
                other => delimiter.push(other),
            }
            self.pos += 1;
        }
        if delimiter.is_empty() {
            return Err(format!(
                "syntax error: `<<` needs a delimiter, like <<EOF{}",
                self.at(open)
            ));
        }
        let Some(line_end) = (self.pos..self.src.len()).find(|&i| self.src[i] == '\n') else {
            return Err(format!(
                "syntax error: here-document `{delimiter}` has no body{}",
                self.at(open)
            ));
        };
        let mut at = line_end + 1;
        let body_line = self.line_of(at);
        let mut body = String::new();
        let mut lines = 0;
        let mut closed = false;
        while at < self.src.len() {
            let end = (at..self.src.len())
                .find(|&i| self.src[i] == '\n')
                .unwrap_or(self.src.len());
            let mut line: String = self.src[at..end].iter().collect();
            if strip_tabs {
                line = line.trim_start_matches('\t').to_string();
            }
            at = (end + 1).min(self.src.len());
            lines += 1;
            if line == delimiter {
                closed = true;
                break;
            }
            body.push_str(&line);
            body.push('\n');
        }
        if !closed {
            return Err(format!(
                "syntax error: here-document `{delimiter}` is not closed: end it with a line that holds only {delimiter}{}",
                self.at(open)
            ));
        }
        // Keep the newline that ends the command line.
        self.rescan(self.src.len().saturating_sub(self.pos))?;
        self.src.drain(line_end + 1..at);
        if let Some(line) = body_line {
            self.cuts.push((line_end + 1, line + lines));
        }
        if quoted {
            return Ok(Word(vec![Part::Quoted(body)]));
        }
        // Without its tabs the columns are not those of the script.
        let first_line = body_line.filter(|_| !strip_tabs);
        let mut inner = Parser::inside(body.chars().collect(), self.depth, first_line);
        Ok(Word(vec![Part::Dq(inner.dq_parts(false)?)]))
    }

    /// A word in a list of words. Where no word starts (`|` in the list of
    /// a `for`, say) that is a syntax error: a caller that loops over words
    /// would otherwise go round for ever, adding an empty word each time.
    fn word_here(&mut self) -> PResult<Word> {
        let before = self.pos;
        let word = self.word()?;
        if self.pos == before {
            return Err(self.unexpected());
        }
        Ok(word)
    }

    pub fn word(&mut self) -> PResult<Word> {
        self.word_with(WordMode::Normal)
    }

    fn word_with(&mut self, mode: WordMode) -> PResult<Word> {
        let mut parts: Vec<Part> = Vec::new();
        let mut lit = String::new();
        macro_rules! flush {
            () => {
                if !lit.is_empty() {
                    parts.push(Part::Lit(std::mem::take(&mut lit)));
                }
            };
        }
        while let Some(c) = self.peek() {
            let ends = match mode {
                WordMode::Normal => is_meta(c),
                WordMode::Regex => matches!(c, ' ' | '\t' | '\n'),
                WordMode::Free => false,
            };
            if ends {
                // `<(...)` in the middle of a command line.
                if mode == WordMode::Normal
                    && c == '<'
                    && self.peek_at(1) == Some('(')
                    && parts.is_empty()
                    && lit.is_empty()
                {
                    self.pos += 2;
                    let body = self.list()?;
                    self.skip_blank_lines();
                    if !self.eat(")") {
                        return Err(format!(
                            "syntax error: `<(` without `)`{}",
                            self.at(self.pos)
                        ));
                    }
                    parts.push(Part::ProcSub(Rc::new(body)));
                    continue;
                }
                break;
            }
            match c {
                '\\' => {
                    self.pos += 1;
                    match self.peek() {
                        Some('\n') => self.pos += 1,
                        Some(next) => {
                            flush!();
                            parts.push(Part::Quoted(next.to_string()));
                            self.pos += 1;
                        }
                        None => lit.push('\\'),
                    }
                }
                '\'' => {
                    self.pos += 1;
                    let open = self.pos - 1;
                    let start = self.pos;
                    while self.peek().is_some_and(|c| c != '\'') {
                        self.pos += 1;
                    }
                    if self.peek().is_none() {
                        return Err(format!(
                            "syntax error: a single quote (') is not closed{}",
                            self.at(open)
                        ));
                    }
                    flush!();
                    parts.push(Part::Quoted(self.src[start..self.pos].iter().collect()));
                    self.pos += 1;
                }
                '"' => {
                    self.pos += 1;
                    flush!();
                    parts.push(Part::Dq(self.dq_parts(true)?));
                }
                '`' => {
                    self.pos += 1;
                    flush!();
                    parts.push(self.backticks()?);
                }
                '$' => {
                    flush!();
                    if self.peek_at(1) == Some('\'') {
                        self.pos += 2;
                        parts.push(Part::Quoted(self.ansi_c()?));
                    } else if self.peek_at(1) == Some('"') {
                        self.pos += 2;
                        parts.push(Part::Dq(self.dq_parts(true)?));
                    } else {
                        match self.dollar()? {
                            Some(part) => parts.push(part),
                            None => lit.push('$'),
                        }
                    }
                }
                other => {
                    lit.push(other);
                    self.pos += 1;
                }
            }
        }
        flush!();
        Ok(Word(parts))
    }

    /// The parts inside double quotes (or a here-document body, where a
    /// double quote is ordinary text and nothing closes it).
    fn dq_parts(&mut self, until_quote: bool) -> PResult<Vec<Part>> {
        // With `until_quote` the source is positioned just past the opening
        // double quote, so `open` names it.
        let open = self.pos.saturating_sub(1);
        let mut parts = Vec::new();
        let mut text = String::new();
        loop {
            let Some(c) = self.peek() else {
                if until_quote {
                    return Err(format!(
                        "syntax error: a double quote (\") is not closed{}",
                        self.at(open)
                    ));
                }
                break;
            };
            match c {
                '"' if until_quote => {
                    self.pos += 1;
                    break;
                }
                '\\' => {
                    self.pos += 1;
                    match self.peek() {
                        Some(next @ ('$' | '`' | '\\')) => {
                            text.push(next);
                            self.pos += 1;
                        }
                        Some('"') if until_quote => {
                            text.push('"');
                            self.pos += 1;
                        }
                        Some('\n') => self.pos += 1,
                        _ => text.push('\\'),
                    }
                }
                '`' => {
                    self.pos += 1;
                    if !text.is_empty() {
                        parts.push(Part::Quoted(std::mem::take(&mut text)));
                    }
                    parts.push(self.backticks()?);
                }
                '$' => match self.dollar()? {
                    Some(part) => {
                        if !text.is_empty() {
                            parts.push(Part::Quoted(std::mem::take(&mut text)));
                        }
                        parts.push(part);
                    }
                    None => text.push('$'),
                },
                other => {
                    text.push(other);
                    self.pos += 1;
                }
            }
        }
        if !text.is_empty() {
            parts.push(Part::Quoted(text));
        }
        Ok(parts)
    }

    /// `` `command` ``: the text up to the closing backtick, parsed on its own.
    fn backticks(&mut self) -> PResult<Part> {
        // Positioned just past the opening backtick.
        let open = self.pos.saturating_sub(1);
        let mut text = String::new();
        loop {
            match self.peek() {
                None => {
                    return Err(format!(
                        "syntax error: a backtick (`) is not closed{}",
                        self.at(open)
                    ))
                }
                Some('`') => {
                    self.pos += 1;
                    break;
                }
                Some('\\') if matches!(self.peek_at(1), Some('`' | '\\' | '$')) => {
                    text.push(self.peek_at(1).expect("checked"));
                    self.pos += 2;
                }
                Some(c) => {
                    text.push(c);
                    self.pos += 1;
                }
            }
        }
        let mut inner = Parser::inside(text.chars().collect(), self.depth, None);
        let node = inner.list()?;
        inner.skip_blank_lines();
        if inner.pos < inner.src.len() {
            return Err(inner.unexpected());
        }
        Ok(Part::Cmd(Rc::new(node)))
    }

    /// `$'...'` with its backslash escapes.
    fn ansi_c(&mut self) -> PResult<String> {
        // Positioned just past the opening `$'`.
        let open = self.pos.saturating_sub(2);
        let mut raw = String::new();
        loop {
            match self.peek() {
                None => {
                    return Err(format!(
                        "syntax error: $'...' is not closed{}",
                        self.at(open)
                    ))
                }
                Some('\'') => {
                    self.pos += 1;
                    break;
                }
                Some('\\') if self.peek_at(1) == Some('\'') => {
                    raw.push('\'');
                    self.pos += 2;
                }
                Some(c) => {
                    raw.push(c);
                    self.pos += 1;
                }
            }
        }
        Ok(unescape(&raw))
    }

    /// What follows a `$`. `None` when the `$` is literal (it is consumed).
    fn dollar(&mut self) -> PResult<Option<Part>> {
        self.pos += 1;
        let Some(c) = self.peek() else {
            return Ok(None);
        };
        if c == '(' {
            if self.peek_at(1) == Some('(') {
                // `$((` is arithmetic unless it turns out to be `$( (cmd) )`.
                let saved = self.pos;
                self.pos += 2;
                if let Ok(expr) = self.until_double_paren() {
                    return Ok(Some(Part::Arith(expr)));
                }
                self.rescan(self.pos.saturating_sub(saved))?;
                self.pos = saved;
            }
            self.pos += 1;
            let body = self.list()?;
            self.skip_blank_lines();
            if !self.eat(")") {
                return Err(format!(
                    "syntax error: `$(` without `)`. {}",
                    self.unexpected()
                ));
            }
            return Ok(Some(Part::Cmd(Rc::new(body))));
        }
        if c == '{' {
            self.pos += 1;
            return self.braced().map(Some);
        }
        if is_name_start(c) {
            let start = self.pos;
            while self.peek().is_some_and(is_name_char) {
                self.pos += 1;
            }
            return Ok(Some(Part::Param(Param {
                name: self.src[start..self.pos].iter().collect(),
                op: ParamOp::Plain,
            })));
        }
        if c.is_ascii_digit() || matches!(c, '?' | '#' | '@' | '*' | '$' | '!' | '-') {
            self.pos += 1;
            return Ok(Some(Part::Param(Param {
                name: c.to_string(),
                op: ParamOp::Plain,
            })));
        }
        Ok(None)
    }

    /// `${...}`, the cursor after the `{`.
    fn braced(&mut self) -> PResult<Part> {
        let start = self.pos;
        let mut depth = 1usize;
        let mut quote: Option<char> = None;
        while let Some(c) = self.peek() {
            match (quote, c) {
                (None, '\\') => self.pos += 1,
                (None, '\'' | '"') => quote = Some(c),
                (Some(q), _) if q == c => quote = None,
                (None, '{') => depth += 1,
                (None, '}') => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            self.pos += 1;
        }
        if self.peek() != Some('}') {
            return Err(format!(
                "syntax error: `${{` without `}}`{}",
                self.at(start.saturating_sub(2))
            ));
        }
        let inner: Vec<char> = self.src[start..self.pos].to_vec();
        self.pos += 1;
        let text: String = inner.iter().collect();
        let bad = || format!("bad substitution: ${{{text}}}");

        if let Some(name) = text.strip_prefix('#') {
            if !name.is_empty() && name.chars().all(|c| is_name_char(c) || "@*".contains(c)) {
                return Ok(Part::Param(Param {
                    name: name.to_string(),
                    op: ParamOp::Length,
                }));
            }
        }
        if text.starts_with('!') {
            return Err(format!("indirect expansion is not supported: ${{{text}}}"));
        }
        let name_len = match inner.first() {
            Some(c) if is_name_start(*c) => inner.iter().take_while(|c| is_name_char(**c)).count(),
            Some(c) if c.is_ascii_digit() => {
                inner.iter().take_while(|c| c.is_ascii_digit()).count()
            }
            Some('?' | '#' | '@' | '*' | '$') => 1,
            _ => return Err(bad()),
        };
        let name: String = inner[..name_len].iter().collect();
        let rest: String = inner[name_len..].iter().collect();
        if rest.starts_with('[') {
            return Err(format!("arrays are not supported: ${{{text}}}"));
        }
        // The operand is parsed by a parser of its own, one level deeper:
        // `${a:-${a:-...}}` nests like commands do.
        let sub = |s: &str, depth: usize| -> PResult<Word> {
            let mut parser = Parser::inside(s.chars().collect(), depth, None);
            parser.enter()?;
            parser.word_with(WordMode::Free)
        };
        let depth = self.depth;
        let op = if rest.is_empty() {
            ParamOp::Plain
        } else if let Some(r) = rest.strip_prefix("##") {
            ParamOp::Trim {
                suffix: false,
                longest: true,
                pattern: sub(r, depth)?,
            }
        } else if let Some(r) = rest.strip_prefix('#') {
            ParamOp::Trim {
                suffix: false,
                longest: false,
                pattern: sub(r, depth)?,
            }
        } else if let Some(r) = rest.strip_prefix("%%") {
            ParamOp::Trim {
                suffix: true,
                longest: true,
                pattern: sub(r, depth)?,
            }
        } else if let Some(r) = rest.strip_prefix('%') {
            ParamOp::Trim {
                suffix: true,
                longest: false,
                pattern: sub(r, depth)?,
            }
        } else if rest == "^^" || rest == "^" {
            ParamOp::Case { upper: true }
        } else if rest == ",," || rest == "," {
            ParamOp::Case { upper: false }
        } else if let Some(r) = rest.strip_prefix('/') {
            let (all, r) = match r.strip_prefix('/') {
                Some(r) => (true, r),
                None => (false, r),
            };
            let (pattern, with) = split_unescaped(r, '/');
            ParamOp::Replace {
                all,
                pattern: sub(&pattern, depth)?,
                with: sub(&with, depth)?,
            }
        } else if let Some(r) = rest.strip_prefix(':') {
            match r.chars().next() {
                Some(kind @ ('-' | '=' | '+' | '?')) => ParamOp::Default {
                    colon: true,
                    kind,
                    word: sub(&r[1..], depth)?,
                },
                _ => {
                    let (offset, length) = match r.split_once(':') {
                        Some((o, l)) => (o.to_string(), Some(l.to_string())),
                        None => (r.to_string(), None),
                    };
                    ParamOp::Substr { offset, length }
                }
            }
        } else {
            match rest.chars().next() {
                Some(kind @ ('-' | '=' | '+' | '?')) => ParamOp::Default {
                    colon: false,
                    kind,
                    word: sub(&rest[1..], depth)?,
                },
                _ => return Err(bad()),
            }
        };
        Ok(Part::Param(Param { name, op }))
    }
}

#[derive(Clone, Copy, PartialEq)]
enum WordMode {
    /// Ends at a blank or an operator.
    Normal,
    /// Ends at a blank only: the right side of `=~`.
    Regex,
    /// Never ends: the operand inside `${x:-...}`.
    Free,
}

/// Splits at the first `sep` that has no backslash before it.
fn split_unescaped(text: &str, sep: char) -> (String, String) {
    let mut first = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            first.push(c);
            if let Some(next) = chars.next() {
                first.push(next);
            }
        } else if c == sep {
            return (first, chars.collect());
        } else {
            first.push(c);
        }
    }
    (first, String::new())
}

/// Backslash escapes as `echo -e`, `printf` and `$'...'` read them.
pub fn unescape(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('a') => out.push('\x07'),
            Some('b') => out.push('\x08'),
            Some('e') | Some('E') => out.push('\x1b'),
            Some('f') => out.push('\x0c'),
            Some('v') => out.push('\x0b'),
            Some('\\') => out.push('\\'),
            Some('\'') => out.push('\''),
            Some('"') => out.push('"'),
            Some('0') => {
                let mut value = 0u32;
                for _ in 0..3 {
                    match chars.peek().and_then(|d| d.to_digit(8)) {
                        Some(d) => {
                            value = value * 8 + d;
                            chars.next();
                        }
                        None => break,
                    }
                }
                out.push(char::from_u32(value).unwrap_or('\u{fffd}'));
            }
            Some(kind @ ('x' | 'u' | 'U')) => {
                let max = match kind {
                    'x' => 2,
                    'u' => 4,
                    _ => 8,
                };
                let mut value = 0u32;
                let mut read = 0;
                while read < max {
                    match chars.peek().and_then(|d| d.to_digit(16)) {
                        Some(d) => {
                            value = value * 16 + d;
                            chars.next();
                            read += 1;
                        }
                        None => break,
                    }
                }
                if read == 0 {
                    out.push('\\');
                    out.push(kind);
                } else {
                    out.push(char::from_u32(value).unwrap_or('\u{fffd}'));
                }
            }
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn simple(node: &Node) -> &Simple {
        match node {
            Node::Simple(s) => s,
            other => panic!("not a simple command: {other:?}"),
        }
    }

    fn lits(words: &[Word]) -> Vec<String> {
        words
            .iter()
            .map(|w| {
                w.0.iter()
                    .map(|p| match p {
                        Part::Lit(s) | Part::Quoted(s) => s.clone(),
                        other => format!("{other:?}"),
                    })
                    .collect()
            })
            .collect()
    }

    #[test]
    fn splits_words_and_quotes() {
        let node = parse(r#"echo one 'two three' "four $x" five\ six"#).unwrap();
        let s = simple(&node);
        assert_eq!(s.words.len(), 5);
        assert_eq!(lits(&s.words[..2]), ["echo", "one"]);
        assert_eq!(s.words[2].0, [Part::Quoted("two three".into())]);
        assert!(matches!(&s.words[3].0[0], Part::Dq(parts) if parts.len() == 2));
        assert_eq!(lits(&s.words[4..]), ["five six"]);
    }

    #[test]
    fn pipelines_lists_and_and_or() {
        let node = parse("a | b | c; d && e || f\ng").unwrap();
        let Node::List(nodes) = node else { panic!() };
        assert_eq!(nodes.len(), 3);
        assert!(matches!(&nodes[0], Node::Pipeline { stages, negate: false } if stages.len() == 3));
        assert!(
            matches!(&nodes[1], Node::AndOr { rest, .. } if rest.len() == 2 && rest[0].0 && !rest[1].0)
        );
        assert!(matches!(
            parse("! grep x").unwrap(),
            Node::Pipeline { negate: true, .. }
        ));
    }

    #[test]
    fn assignments_and_redirects() {
        let node = parse("A=1 B=\"x y\" cmd arg >out.txt 2>&1 <in").unwrap();
        let s = simple(&node);
        assert_eq!(s.assigns.len(), 2);
        assert_eq!(s.assigns[0].0, "A");
        assert_eq!(lits(&s.words), ["cmd", "arg"]);
        assert_eq!(s.redirects.len(), 3);
        assert_eq!(s.redirects[0].op, RedirOp::Out);
        assert_eq!(
            (s.redirects[1].fd, &s.redirects[1].op),
            (Some(2), &RedirOp::Dup)
        );
        assert_eq!(s.redirects[2].op, RedirOp::In);
        let only = parse("X=$(date)").unwrap();
        assert!(simple(&only).words.is_empty());
        assert!(parse("cmd 2>/dev/null").is_ok());
        assert!(parse("cmd &> all.txt").is_ok());
    }

    #[test]
    fn substitutions_nest() {
        let node = parse(r#"echo "$(cat "$(echo a)" | head -1)" $((1 + (2*3))) `echo b`"#).unwrap();
        let s = simple(&node);
        assert!(matches!(&s.words[1].0[0], Part::Dq(p) if matches!(p[0], Part::Cmd(_))));
        assert_eq!(s.words[2].0, [Part::Arith("1 + (2*3)".into())]);
        assert!(matches!(s.words[3].0[0], Part::Cmd(_)));
        // A subshell inside a command substitution is not arithmetic.
        assert!(matches!(
            &simple(&parse("echo $( (echo a) )").unwrap()).words[1].0[0],
            Part::Cmd(_)
        ));
    }

    #[test]
    fn parameter_forms() {
        let node = parse("echo ${a} ${#a} ${a:-def} ${a%.txt} ${a##*/} ${a//x/y} ${a:1:2} ${a^^}")
            .unwrap();
        let ops: Vec<&ParamOp> = simple(&node).words[1..]
            .iter()
            .map(|w| match &w.0[0] {
                Part::Param(p) => &p.op,
                other => panic!("{other:?}"),
            })
            .collect();
        assert!(matches!(ops[0], ParamOp::Plain));
        assert!(matches!(ops[1], ParamOp::Length));
        assert!(matches!(
            ops[2],
            ParamOp::Default {
                colon: true,
                kind: '-',
                ..
            }
        ));
        assert!(matches!(
            ops[3],
            ParamOp::Trim {
                suffix: true,
                longest: false,
                ..
            }
        ));
        assert!(matches!(
            ops[4],
            ParamOp::Trim {
                suffix: false,
                longest: true,
                ..
            }
        ));
        assert!(matches!(ops[5], ParamOp::Replace { all: true, .. }));
        assert!(matches!(ops[6], ParamOp::Substr { .. }));
        assert!(matches!(ops[7], ParamOp::Case { upper: true }));
    }

    #[test]
    fn compound_commands() {
        assert!(matches!(
            parse("if a; then b; elif c; then d; else e; fi").unwrap(),
            Node::If { clauses, otherwise: Some(_) } if clauses.len() == 2
        ));
        assert!(matches!(
            parse("for x in 1 2 3; do echo $x; done").unwrap(),
            Node::For { words: Some(w), .. } if w.len() == 3
        ));
        assert!(matches!(
            parse("for x in $(seq 3)\ndo\n  echo $x\ndone").unwrap(),
            Node::For { .. }
        ));
        assert!(matches!(
            parse("while read -r line; do echo \"$line\"; done < f.txt").unwrap(),
            Node::Redirected { redirects, .. } if redirects.len() == 1
        ));
        assert!(matches!(
            parse("cat f | while IFS=, read -r a b; do echo $a; done").unwrap(),
            Node::Pipeline { .. }
        ));
        assert!(matches!(
            parse("case $x in a|b) echo ab ;; *) echo other ;; esac").unwrap(),
            Node::Case { arms, .. } if arms.len() == 2 && arms[0].0.len() == 2
        ));
        assert!(matches!(
            parse("f() { echo hi; }").unwrap(),
            Node::Function { .. }
        ));
        assert!(matches!(
            parse("function f { echo hi; }").unwrap(),
            Node::Function { .. }
        ));
        assert!(matches!(
            parse("{ a; b; } > out").unwrap(),
            Node::Redirected { .. }
        ));
        assert!(matches!(
            parse("(a; b)").unwrap(),
            Node::Group { subshell: true, .. }
        ));
        assert!(matches!(parse("[[ $a == b* && -n $c ]]").unwrap(), Node::Cond(w) if w.len() == 6));
        assert!(matches!(parse("[[ $a =~ ^(x|y)+$ ]]").unwrap(), Node::Cond(w) if w.len() == 3));
        assert!(matches!(parse("(( i++ ))").unwrap(), Node::Arith(_)));
        assert!(matches!(
            parse("for ((i=0; i<3; i++)); do echo $i; done").unwrap(),
            Node::ForArith { .. }
        ));
    }

    #[test]
    fn here_documents() {
        let node = parse("cat <<EOF | wc -l\nline $x\nmore\nEOF\necho after").unwrap();
        let Node::List(nodes) = node else { panic!() };
        assert_eq!(nodes.len(), 2);
        let Node::Pipeline { stages, .. } = &nodes[0] else {
            panic!()
        };
        let body = &simple(&stages[0]).redirects[0];
        assert_eq!(body.op, RedirOp::HereDoc);
        assert!(matches!(&body.target.0[0], Part::Dq(parts) if parts.len() == 3));

        let quoted = parse("cat > f.csv <<'EOF'\na,$b\nEOF").unwrap();
        let s = simple(&quoted);
        assert_eq!(s.redirects[1].target.0, [Part::Quoted("a,$b\n".into())]);
        assert!(parse("cat <<EOF\nno end")
            .unwrap_err()
            .contains("not closed"));
        assert!(parse("cat <<< \"text\"").is_ok());
    }

    #[test]
    fn comments_and_continuations() {
        let node = parse("# a comment\necho a \\\n  b # trailing\n").unwrap();
        assert_eq!(lits(&simple(&node).words), ["echo", "a", "b"]);
        assert_eq!(
            lits(&simple(&parse("echo a#b").unwrap()).words),
            ["echo", "a#b"]
        );
    }

    #[test]
    fn errors_name_what_is_wrong() {
        assert!(parse("echo 'open").unwrap_err().contains("single quote"));
        assert!(parse("echo \"open").unwrap_err().contains("double quote"));
        assert!(parse("sleep 5 &").unwrap_err().contains("background"));
        assert!(parse("a=(1 2)").unwrap_err().contains("arrays"));
        assert!(parse("if true; then echo").unwrap_err().contains("fi"));
        assert!(parse("echo $(").is_err());
        assert!(parse("echo )").is_err());
        assert!(parse("| head").is_err());
        let deep = format!("{}echo{}", "$(".repeat(1000), ")".repeat(1000));
        assert!(parse(&deep).unwrap_err().contains("nested"));
    }

    #[test]
    fn ansi_c_and_unescape() {
        let node = parse(r"printf $'a\tb\n'").unwrap();
        assert_eq!(simple(&node).words[1].0, [Part::Quoted("a\tb\n".into())]);
        assert_eq!(unescape(r"x\x41é\0101"), "xAéA");
    }
}
