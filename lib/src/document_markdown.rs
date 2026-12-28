//! Writes the rich-text body of a document or meeting from Markdown or plain
//! text: the mirror of the body-to-text reader in [crate::document_text].
//!
//! The body is a loro-prosemirror tree in the Loro map `doc`: a map per node
//! with `nodeName`, `attributes` and `children`, and `LoroText` for text runs,
//! so no editor schema is needed. The editor reads it back like any body typed
//! in the app; attributes left out take the schema's defaults.
//!
//! Supported: headings, paragraphs, fenced code, horizontal rules, block
//! quotes, bullet, numbered and task lists (nested by indentation), images
//! (`![alt](src "title")`), GFM pipe tables, and inline **bold**, *italic*,
//! ~~strike~~, `code`, [links](url) and `<br>`. Every non-blank line outside
//! a list or code block becomes its own paragraph.
//!
//! A quote that opens with `[!NOTE]` (GitHub's alert syntax) is a note block.
//! No other HTML is read: a tag (`<details>`, `<span …>`) stays in the body
//! as the text it is, so nothing in it is lost. A service's own dialect is
//! for its plugin to turn into Markdown before it writes.
//!
//! [`read_document_markdown`] is the way back: the same body as Markdown that
//! [`write_document_text`] reads again, marks included.

use std::{collections::BTreeMap, sync::LazyLock};

use loro::{
    Container, ExpandType, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, StyleConfig,
    StyleConfigMap, ValueOrContainer,
};
use regex::Regex;

use crate::errors::AtomicResult;

fn le(e: loro::LoroError) -> crate::errors::AtomicError {
    format!("Loro: {e}").into()
}

/// A mark's value: `{}` for most, `{href}` for a link.
#[derive(Clone, Debug, PartialEq)]
enum Mark {
    Plain,
    Link(String),
}

type Marks = BTreeMap<&'static str, Mark>;

#[derive(Debug)]
struct Run {
    text: String,
    marks: Marks,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ListKind {
    Bullet,
    Ordered,
    Task,
}

impl ListKind {
    fn node_name(self) -> &'static str {
        match self {
            ListKind::Bullet => "bulletList",
            ListKind::Ordered => "orderedList",
            ListKind::Task => "taskList",
        }
    }
}

#[derive(Debug)]
struct Item {
    checked: Option<bool>,
    runs: Vec<Run>,
    children: Vec<Block>,
}

#[derive(Debug)]
struct Cell {
    header: bool,
    runs: Vec<Run>,
}

#[derive(Debug)]
enum Block {
    Paragraph(Vec<Run>),
    Heading(u8, Vec<Run>),
    Fenced(Option<String>, String),
    HorizontalRule,
    Blockquote(Vec<Block>),
    List(ListKind, Vec<Item>),
    Image {
        src: String,
        alt: String,
        title: Option<String>,
    },
    Table(Vec<Vec<Cell>>),
    /// The editor's `note-block`: what a callout becomes.
    Note(Vec<Block>),
}

const MARK_NAMES: [&str; 5] = ["bold", "italic", "strike", "code", "link"];
/// Not a mark: a run carrying it is a `hardBreak` node between two texts.
const HARD_BREAK: &str = "hardBreak";

/// How deep blocks and inline markup may nest. Deeper content is kept as
/// plain text: `>>>>…` a megabyte long must not become a megabyte of stack.
const MAX_DEPTH: usize = 48;
/// How far ahead a link or an image is looked for.
const LOOKAHEAD: usize = 4096;

thread_local! {
    static DEPTH: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// What is left of this write's budget for looking ahead; see [`spend`].
    static FUEL: std::cell::Cell<usize> = const { std::cell::Cell::new(usize::MAX) };
}

/// One more level of nesting, until dropped. `None` at [`MAX_DEPTH`].
struct Nested;

impl Nested {
    fn enter() -> Option<Self> {
        DEPTH.with(|depth| {
            (depth.get() < MAX_DEPTH).then(|| {
                depth.set(depth.get() + 1);
                Nested
            })
        })
    }
}

impl Drop for Nested {
    fn drop(&mut self) {
        DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

/// Pays for looking `cost` characters ahead (for the `**` that closes a
/// bold). Ordinary text spends a few times
/// its length. Text built to make every character look ahead to the end
/// (a megabyte of `**a`) runs out, and the rest of it is then kept as plain
/// text instead of costing the server minutes.
fn spend(cost: usize) -> bool {
    FUEL.with(|fuel| {
        let left = fuel.get();
        fuel.set(left.saturating_sub(cost));
        left >= cost
    })
}

static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*```\s*([\w+-]*)\s*$").unwrap());
static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(#{1,6})\s+(.*?)\s*#*\s*$").unwrap());
static LIST_ITEM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\s*)([-*+]|\d+[.)])\s+(.*)$").unwrap());
static TASK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[([ xX])\]\s+(.*)$").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[([^\]]+)\]\(([^)\s]+)\)").unwrap());
static IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)"#).unwrap());
static TABLE_DELIMITER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$").unwrap());
/// A hard break, as [`read_document_markdown`] writes one.
static BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^<br\s*/?>").unwrap());
/// The first line of a quote that is a note (GitHub's alert syntax).
static NOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*\[!NOTE\]\s*$").unwrap());

/// Marks need their style registered, as the editor does on load.
fn configure_styles(doc: &LoroDoc) {
    let mut styles = StyleConfigMap::new();
    for name in MARK_NAMES {
        let expand = if name == "link" || name == "code" {
            ExpandType::None
        } else {
            ExpandType::After
        };
        styles.insert(name.into(), StyleConfig { expand });
    }
    doc.config_text_style(styles);
}

/// Replaces the body of `to` with a copy of the body of `from`: the same
/// nodes, attributes, and text with its marks. For a document made from
/// another one, such as a template. The caller saves the resource.
pub fn copy_document_body(from: &LoroDoc, to: &LoroDoc) -> AtomicResult<()> {
    configure_styles(to);
    let source = from.get_map("doc");
    let root = to.get_map("doc");
    root.insert("nodeName", "doc").map_err(le)?;
    let attrs = root
        .insert_container("attributes", LoroMap::new())
        .map_err(le)?;
    copy_attributes(&source, &attrs)?;
    let children = root
        .insert_container("children", LoroList::new())
        .map_err(le)?;
    if let Some(ValueOrContainer::Container(Container::List(list))) = source.get("children") {
        copy_children(&list, &children)?;
    }
    to.commit();
    Ok(())
}

fn copy_attributes(node: &LoroMap, into: &LoroMap) -> AtomicResult<()> {
    if let Some(ValueOrContainer::Container(Container::Map(attrs))) = node.get("attributes") {
        if let LoroValue::Map(values) = attrs.get_deep_value() {
            for (key, value) in values.iter() {
                into.insert(key, value.clone()).map_err(le)?;
            }
        }
    }
    Ok(())
}

fn copy_children(from: &LoroList, into: &LoroList) -> AtomicResult<()> {
    for i in 0..from.len() {
        match from.get(i) {
            Some(ValueOrContainer::Container(Container::Text(text))) => {
                let copy = into.push_container(LoroText::new()).map_err(le)?;
                copy.apply_delta(&text.to_delta()).map_err(le)?;
            }
            Some(ValueOrContainer::Container(Container::Map(node))) => {
                let copy = into.push_container(LoroMap::new()).map_err(le)?;
                if let Some(ValueOrContainer::Value(name)) = node.get("nodeName") {
                    copy.insert("nodeName", name).map_err(le)?;
                }
                let attrs = copy
                    .insert_container("attributes", LoroMap::new())
                    .map_err(le)?;
                copy_attributes(&node, &attrs)?;
                let children = copy
                    .insert_container("children", LoroList::new())
                    .map_err(le)?;
                if let Some(ValueOrContainer::Container(Container::List(list))) =
                    node.get("children")
                {
                    copy_children(&list, &children)?;
                }
            }
            Some(ValueOrContainer::Value(value)) => {
                into.push(value).map_err(le)?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// Replaces the body of `doc` with `text`. The caller saves the resource.
pub fn write_document_text(doc: &LoroDoc, text: &str) -> AtomicResult<()> {
    write_document_text_showing(doc, text, &|_| true)
}

/// [`write_document_text`], where only a picture `shows` accepts the address
/// of becomes one. Another becomes a link to it, unless the body already
/// showed it.
pub fn write_document_text_showing(
    doc: &LoroDoc,
    text: &str,
    shows: &dyn Fn(&str) -> bool,
) -> AtomicResult<()> {
    configure_styles(doc);

    let root = doc.get_map("doc");
    let mut shown = Vec::new();
    pictures_in(&rich_children(&root), &mut shown);
    let shows = |src: &str| shows(src) || shown.iter().any(|old| old == src);
    root.insert("nodeName", "doc").map_err(le)?;
    root.insert_container("attributes", LoroMap::new())
        .map_err(le)?;
    // A fresh list replaces whatever body was there.
    let children = root
        .insert_container("children", LoroList::new())
        .map_err(le)?;

    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    FUEL.with(|fuel| fuel.set(10_000_000 + 50 * normalized.len()));
    let blocks = parse_blocks(&lines);
    FUEL.with(|fuel| fuel.set(usize::MAX));
    for block in blocks {
        write_block(&children, &block, &shows)?;
    }
    // Left uncommitted: signing tags the edit with the commit's token, which
    // is how history tells one edit from the next and finds its signer. A
    // commit here would be a change without a token.

    Ok(())
}

fn node(parent: &LoroList, name: &str, attributes: &[(&str, LoroValue)]) -> AtomicResult<LoroList> {
    let map = parent.push_container(LoroMap::new()).map_err(le)?;
    map.insert("nodeName", name).map_err(le)?;
    let attrs = map
        .insert_container("attributes", LoroMap::new())
        .map_err(le)?;
    for (key, value) in attributes {
        attrs.insert(key, value.clone()).map_err(le)?;
    }

    map.insert_container("children", LoroList::new())
        .map_err(le)
}

fn write_runs(parent: &LoroList, runs: &[Run]) -> AtomicResult<()> {
    let runs: Vec<&Run> = runs.iter().filter(|r| !r.text.is_empty()).collect();

    // A hard break is a node of its own, between two texts.
    for (index, line) in runs
        .split(|run| run.marks.contains_key(HARD_BREAK))
        .enumerate()
    {
        if index > 0 {
            node(parent, "hardBreak", &[])?;
        }
        if line.is_empty() {
            continue;
        }

        // All of the text first, then the marks. A mark put on before the
        // text after it is typed spreads onto that text: bold and italic
        // expand at their end, as they do under a cursor in the editor.
        let text = parent.push_container(LoroText::new()).map_err(le)?;
        let whole: String = line.iter().map(|run| run.text.as_str()).collect();
        text.insert(0, &whole).map_err(le)?;

        let mut at = 0;
        for run in line {
            let len = run.text.chars().count();
            for (name, mark) in &run.marks {
                let value: LoroValue = match mark {
                    Mark::Plain => LoroValue::Map(std::collections::HashMap::new().into()),
                    Mark::Link(href) => LoroValue::Map(
                        std::collections::HashMap::from([(
                            "href".to_string(),
                            LoroValue::from(href.as_str()),
                        )])
                        .into(),
                    ),
                };
                text.mark(at..at + len, name, value).map_err(le)?;
            }
            at += len;
        }
    }

    Ok(())
}

fn write_block(parent: &LoroList, block: &Block, shows: &dyn Fn(&str) -> bool) -> AtomicResult<()> {
    match block {
        Block::Paragraph(runs) => write_runs(&node(parent, "paragraph", &[])?, runs)?,
        Block::Heading(level, runs) => write_runs(
            &node(
                parent,
                "heading",
                &[("level", LoroValue::from(*level as i64))],
            )?,
            runs,
        )?,
        Block::Fenced(language, text) => {
            let attrs: Vec<(&str, LoroValue)> = language
                .iter()
                .map(|l| ("language", LoroValue::from(l.as_str())))
                .collect();
            let children = node(parent, "codeBlock", &attrs)?;
            if !text.is_empty() {
                children
                    .push_container(LoroText::new())
                    .map_err(le)?
                    .insert(0, text)
                    .map_err(le)?;
            }
        }
        Block::HorizontalRule => {
            node(parent, "horizontalRule", &[])?;
        }
        Block::Blockquote(blocks) => {
            let children = node(parent, "blockquote", &[])?;
            for child in blocks {
                write_block(&children, child, shows)?;
            }
        }
        Block::List(kind, items) => {
            let list = node(parent, kind.node_name(), &[])?;
            for item in items {
                let is_task = *kind == ListKind::Task;
                let attrs: Vec<(&str, LoroValue)> = if is_task {
                    vec![("checked", LoroValue::from(item.checked == Some(true)))]
                } else {
                    vec![]
                };
                let children = node(&list, if is_task { "taskItem" } else { "listItem" }, &attrs)?;
                write_runs(&node(&children, "paragraph", &[])?, &item.runs)?;
                for child in &item.children {
                    write_block(&children, child, shows)?;
                }
            }
        }
        Block::Image { src, alt, .. } if !shows(src) => {
            write_runs(
                &node(parent, "paragraph", &[])?,
                &picture_link(src, alt, &Marks::new()),
            )?;
        }
        Block::Image { src, alt, title } => {
            let mut attrs = vec![
                ("src", LoroValue::from(src.as_str())),
                ("alt", LoroValue::from(alt.as_str())),
            ];
            if let Some(title) = title {
                attrs.push(("title", LoroValue::from(title.as_str())));
            }
            node(parent, "image", &attrs)?;
        }
        Block::Table(rows) => {
            let table = node(parent, "table", &[])?;
            for row in rows {
                let cells = node(&table, "tableRow", &[])?;
                for cell in row {
                    let name = if cell.header {
                        "tableHeader"
                    } else {
                        "tableCell"
                    };
                    // A cell holds blocks, never bare text.
                    write_runs(
                        &node(&node(&cells, name, &[])?, "paragraph", &[])?,
                        &cell.runs,
                    )?;
                }
            }
        }
        Block::Note(blocks) => {
            let children = node(parent, "note-block", &[])?;
            for child in blocks {
                write_block(&children, child, shows)?;
            }
        }
    }

    Ok(())
}

fn kind_of(marker: &str, content: &str) -> ListKind {
    if marker.chars().any(|c| c.is_ascii_digit()) {
        ListKind::Ordered
    } else if TASK.is_match(content) {
        ListKind::Task
    } else {
        ListKind::Bullet
    }
}

/// Three or more of one of `- * _`, nothing else (spaces aside).
fn is_rule(line: &str) -> bool {
    let chars: Vec<char> = line.chars().filter(|c| !c.is_whitespace()).collect();

    chars.len() >= 3 && matches!(chars[0], '-' | '*' | '_') && chars.iter().all(|c| *c == chars[0])
}

fn is_quote(line: &str) -> bool {
    line.trim_start().starts_with('>')
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn parse_blocks(lines: &[&str]) -> Vec<Block> {
    let Some(_nested) = Nested::enter() else {
        return lines
            .iter()
            .filter(|line| !line.trim().is_empty())
            .map(|line| Block::Paragraph(vec![plain(line.trim(), &Marks::new())]))
            .collect();
    };
    let mut blocks = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];

        if line.trim().is_empty() {
            i += 1;
            continue;
        }

        if let Some(fence) = FENCE.captures(line) {
            let language = Some(fence[1].to_string()).filter(|l| !l.is_empty());
            let mut body = Vec::new();
            i += 1;
            while i < lines.len() && !FENCE.is_match(lines[i]) {
                body.push(lines[i]);
                i += 1;
            }
            i += 1; // the closing fence
            blocks.push(Block::Fenced(language, body.join("\n")));
            continue;
        }

        if let Some((table, next)) = parse_table(lines, i) {
            blocks.push(table);
            i = next;
            continue;
        }

        if let Some(heading) = HEADING.captures(line) {
            blocks.push(Block::Heading(
                heading[1].len() as u8,
                parse_inline(&heading[2], &Marks::new()),
            ));
            i += 1;
            continue;
        }

        if is_rule(line) {
            blocks.push(Block::HorizontalRule);
            i += 1;
            continue;
        }

        if is_quote(line) {
            let mut quoted: Vec<String> = Vec::new();
            while i < lines.len() && is_quote(lines[i]) {
                let rest = lines[i].trim_start().strip_prefix('>').unwrap_or("");
                quoted.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
                i += 1;
            }
            let refs: Vec<&str> = quoted.iter().map(String::as_str).collect();
            blocks.push(if NOTE.is_match(refs[0]) {
                Block::Note(parse_blocks(&refs[1..]))
            } else {
                Block::Blockquote(parse_blocks(&refs))
            });
            continue;
        }

        if LIST_ITEM.is_match(line) {
            let mut list_lines = Vec::new();
            while i < lines.len()
                && !lines[i].trim().is_empty()
                && (LIST_ITEM.is_match(lines[i]) || lines[i].starts_with(char::is_whitespace))
            {
                list_lines.push(lines[i]);
                i += 1;
            }
            blocks.extend(parse_lists(&list_lines));
            continue;
        }

        blocks.extend(parse_paragraph(line.trim()));
        i += 1;
    }

    blocks
}

/// A line of text. An image is a block in the editor, so one in the line
/// splits it: the text before, the image, the text after.
fn parse_paragraph(line: &str) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut from = 0;
    let text = |blocks: &mut Vec<Block>, part: &str| {
        if !part.trim().is_empty() {
            blocks.push(Block::Paragraph(parse_inline(part.trim(), &Marks::new())));
        }
    };

    for image in IMAGE.captures_iter(line) {
        let whole = image.get(0).unwrap();
        let before = &line[..whole.start()];
        if !spend(before.len()) {
            break;
        }
        // Escaped, or inside a code span: text, not an image.
        if before.ends_with('\\') || before.matches('`').count() % 2 == 1 {
            continue;
        }
        text(&mut blocks, &line[from..whole.start()]);
        blocks.push(Block::Image {
            src: image[2].to_string(),
            alt: image[1].to_string(),
            title: image.get(3).map(|t| t.as_str().to_string()),
        });
        from = whole.end();
    }
    text(&mut blocks, &line[from..]);

    blocks
}

/// The lines without the indentation they all share.
fn dedent(lines: &[&str]) -> Vec<String> {
    let shared = lines
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| indent_of(l))
        .min()
        .unwrap_or(0);

    lines
        .iter()
        .map(|l| l.get(shared..).unwrap_or(l.trim_start()).to_string())
        .collect()
}

fn parse_dedented(lines: &[&str]) -> Vec<Block> {
    let owned = dedent(lines);
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();

    parse_blocks(&refs)
}

fn linked(runs: Vec<Run>, href: &str) -> Vec<Run> {
    runs.into_iter()
        .map(|mut run| {
            run.marks.insert("link", Mark::Link(href.to_string()));
            run
        })
        .collect()
}

fn plain(text: &str, marks: &Marks) -> Run {
    Run {
        text: text.to_string(),
        marks: marks.clone(),
    }
}

/// The cells of a pipe-table row. `\|` is a pipe in a cell, as in GFM.
fn split_row(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    let trimmed = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut chars = trimmed.chars().peekable();

    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'|') => {
                chars.next();
                cell.push('|');
            }
            '|' => cells.push(std::mem::take(&mut cell)),
            _ => cell.push(c),
        }
    }
    // Text after the last pipe is a cell; a row that ends in a pipe has none.
    if !cell.trim().is_empty() {
        cells.push(cell);
    }

    cells.iter().map(|c| c.trim().to_string()).collect()
}

/// A GFM pipe table: a header row, a `| --- | --- |` row with as many cells,
/// then rows until a line without a pipe.
fn parse_table(lines: &[&str], at: usize) -> Option<(Block, usize)> {
    let delimiter = lines.get(at + 1)?.trim();
    if !lines[at].contains('|') || !delimiter.contains('-') || !TABLE_DELIMITER.is_match(delimiter)
    {
        return None;
    }
    let header = split_row(lines[at]);
    if header.is_empty() || split_row(delimiter).len() != header.len() {
        return None;
    }
    let width = header.len();
    let row = |cells: Vec<String>, header: bool| -> Vec<Cell> {
        (0..width)
            .map(|column| Cell {
                header,
                runs: parse_inline(cells.get(column).map_or("", String::as_str), &Marks::new()),
            })
            .collect()
    };

    let mut rows = vec![row(header, true)];
    let mut i = at + 2;
    while i < lines.len() && !lines[i].trim().is_empty() && lines[i].contains('|') {
        rows.push(row(split_row(lines[i]), false));
        i += 1;
    }

    Some((Block::Table(rows), i))
}

/// Items at the shallowest indent become a list; deeper lines nest in them.
fn parse_lists(lines: &[&str]) -> Vec<Block> {
    let base = lines.iter().map(|l| indent_of(l)).min().unwrap_or(0);
    let mut current: Option<(ListKind, Vec<Item>)> = None;
    let mut nested: Vec<&str> = Vec::new();

    fn flush(current: &mut Option<(ListKind, Vec<Item>)>, nested: &mut Vec<&str>) {
        if let Some((_, items)) = current {
            if !nested.is_empty() {
                if let Some(last) = items.last_mut() {
                    // Anything may sit under an item: a nested list, a
                    // second paragraph, a code block.
                    last.children.extend(parse_dedented(nested));
                }
            }
        }
        nested.clear();
    }

    let mut finished: Vec<(ListKind, Vec<Item>)> = Vec::new();

    for line in lines {
        let matched = LIST_ITEM.captures(line).filter(|_| indent_of(line) == base);

        if let Some(m) = matched {
            flush(&mut current, &mut nested);
            let (marker, content) = (&m[2], &m[3]);
            let kind = kind_of(marker, content);

            if current.as_ref().is_none_or(|(k, _)| *k != kind) {
                if let Some(done) = current.take() {
                    finished.push(done);
                }
                current = Some((kind, Vec::new()));
            }

            let task = if kind == ListKind::Task {
                TASK.captures(content)
            } else {
                None
            };
            let item = Item {
                checked: task.as_ref().map(|t| &t[1] != " "),
                runs: parse_inline(
                    task.as_ref()
                        .map(|t| t.get(2).unwrap().as_str())
                        .unwrap_or(content),
                    &Marks::new(),
                ),
                children: Vec::new(),
            };
            if let Some((_, items)) = current.as_mut() {
                items.push(item);
            }
        } else {
            nested.push(line);
        }
    }

    flush(&mut current, &mut nested);
    if let Some(done) = current.take() {
        finished.push(done);
    }

    finished
        .into_iter()
        .map(|(k, i)| Block::List(k, i))
        .collect()
}

/// A picture as a link to it, by its description or else its address.
fn picture_link(src: &str, alt: &str, marks: &Marks) -> Vec<Run> {
    let label = if alt.is_empty() { src } else { alt };

    linked(vec![plain(label, marks)], src)
}

fn parse_inline(text: &str, marks: &Marks) -> Vec<Run> {
    let Some(_nested) = Nested::enter() else {
        return vec![plain(text, marks)];
    };
    let chars: Vec<char> = text.chars().collect();
    let mut runs: Vec<Run> = Vec::new();
    let mut literal = String::new();

    fn flush(runs: &mut Vec<Run>, literal: &mut String, marks: &Marks) {
        if !literal.is_empty() {
            runs.push(Run {
                text: std::mem::take(literal),
                marks: marks.clone(),
            });
        }
    }

    let starts_with = |at: usize, pat: &str| -> bool {
        let p: Vec<char> = pat.chars().collect();
        chars.len() >= at + p.len() && chars[at..at + p.len()] == p[..]
    };
    let find = |pat: &str, from: usize| -> Option<usize> {
        let p: Vec<char> = pat.chars().collect();
        let found = (from..chars.len().saturating_sub(p.len() - 1))
            .find(|&i| chars[i..i + p.len()] == p[..]);

        spend(found.unwrap_or(chars.len()).saturating_sub(from)).then_some(found)?
    };
    let slice = |a: usize, b: usize| -> String { chars[a..b].iter().collect() };
    // The text from `at`, as far as a link or an opening tag may reach.
    let ahead = |at: usize| -> String { slice(at, chars.len().min(at + LOOKAHEAD)) };

    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let mut next: Option<usize> = None;

        // `wrapped`: delimiter pairs around inner text, parsed with the extra mark.
        let wrapped =
            |delim: &str, name: &'static str, runs: &mut Vec<Run>, literal: &mut String| {
                let width = delim.chars().count();
                let end = find(delim, i + width)?;
                if end <= i + width {
                    return None;
                }
                flush(runs, literal, marks);
                let mut inner_marks = marks.clone();
                inner_marks.insert(name, Mark::Plain);
                runs.extend(parse_inline(&slice(i + width, end), &inner_marks));

                Some(end + width)
            };

        if c == '\\' && i + 1 < chars.len() {
            literal.push(chars[i + 1]);
            i += 2;
            continue;
        }

        if c == '`' {
            if let Some(end) = find("`", i + 1) {
                if end > i + 1 {
                    flush(&mut runs, &mut literal, marks);
                    let mut m = marks.clone();
                    m.insert("code", Mark::Plain);
                    runs.push(Run {
                        text: slice(i + 1, end),
                        marks: m,
                    });
                    next = Some(end + 1);
                }
            }
        } else if starts_with(i, "**") {
            next = wrapped("**", "bold", &mut runs, &mut literal);
        } else if starts_with(i, "~~") {
            next = wrapped("~~", "strike", &mut runs, &mut literal);
        } else if c == '*' || (c == '_' && (i == 0 || !is_word_char(chars[i - 1]))) {
            next = wrapped(&c.to_string(), "italic", &mut runs, &mut literal);
        } else if c == '[' && spend(LOOKAHEAD.min(chars.len() - i)) {
            let rest = ahead(i);
            if let Some(link) = LINK.captures(&rest) {
                flush(&mut runs, &mut literal, marks);
                let mut m = marks.clone();
                m.insert("link", Mark::Link(link[2].to_string()));
                runs.extend(parse_inline(&link[1], &m));
                next = Some(i + link[0].chars().count());
            }
        } else if c == '!' && starts_with(i, "![") && spend(LOOKAHEAD.min(chars.len() - i)) {
            // An image where only text fits (a heading, a list item, a table
            // cell): a link to it, so it is not lost.
            let rest = ahead(i);
            if let Some(image) = IMAGE
                .captures(&rest)
                .filter(|m| m.get(0).unwrap().start() == 0)
            {
                flush(&mut runs, &mut literal, marks);
                runs.extend(picture_link(&image[2], &image[1], marks));
                next = Some(i + image[0].chars().count());
            }
        } else if c == '<' {
            if let Some(found) = BREAK.find(&slice(i, chars.len().min(i + 8))) {
                flush(&mut runs, &mut literal, marks);
                let mut m = marks.clone();
                m.insert(HARD_BREAK, Mark::Plain);
                runs.push(plain("\n", &m));
                next = Some(i + found.end());
            }
        }

        match next {
            Some(n) => i = n,
            None => {
                literal.push(c);
                i += 1;
            }
        }
    }

    flush(&mut runs, &mut literal, marks);

    runs
}

/// `snake_case` words must not turn into italics.
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The body of `doc` as Markdown: what [`write_document_text`] reads back to
/// the same body. Empty when there is none.
///
/// Kept: headings, paragraphs, code blocks, rules, quotes, lists, images,
/// tables, note blocks (as a `> [!NOTE]` quote), hard breaks (`<br>`) and the bold,
/// italic, strike, code and link marks. Not kept: text alignment and other
/// attributes, a table without a header row (its first row becomes one),
/// more than a line of text in a table cell, and what kind of node a mention
/// of a resource is: it is written as a link to the resource.
pub fn read_document_markdown(doc: &LoroDoc) -> String {
    let Some(root) = doc.try_get_map("doc") else {
        return String::new();
    };

    blocks_markdown(&rich_children(&root)).join("\n\n")
}

/// What the body of `doc` is now, as an opaque token: the same for the same
/// body, another one after any edit to it, and untouched by changes to the
/// resource's properties. A writer that read the body hands it back
/// (`ifVersion`) so its write is refused if someone edited in between.
pub fn body_version(doc: &LoroDoc) -> String {
    fn feed(value: &LoroValue, hasher: &mut blake3::Hasher) {
        match value {
            LoroValue::Map(map) => {
                let mut entries: Vec<_> = map.iter().collect();
                entries.sort_by(|a, b| a.0.cmp(b.0));
                hasher.update(b"{");
                for (key, value) in entries {
                    hasher.update(&(key.len() as u64).to_le_bytes());
                    hasher.update(key.as_bytes());
                    feed(value, hasher);
                }
                hasher.update(b"}");
            }
            LoroValue::List(list) => {
                hasher.update(b"[");
                list.iter().for_each(|value| feed(value, hasher));
                hasher.update(b"]");
            }
            // A scalar's debug form names its type and its value.
            other => {
                let text = format!("{other:?}");
                hasher.update(&(text.len() as u64).to_le_bytes());
                hasher.update(text.as_bytes());
            }
        }
    }

    let mut hasher = blake3::Hasher::new();
    if let Some(root) = doc.try_get_map("doc") {
        // The tree with its attributes, which Markdown does not all keep,
        // and the Markdown for the marks, which the tree's plain text lacks.
        feed(&root.get_deep_value(), &mut hasher);
        hasher.update(read_document_markdown(doc).as_bytes());
    }
    hasher.finalize().to_hex()[..32].to_string()
}

/// A node of the body, with the marks its text carries.
enum Node {
    Text(Vec<Run>),
    Element {
        name: String,
        attributes: serde_json::Value,
        children: Vec<Node>,
    },
}

fn rich_children(map: &LoroMap) -> Vec<Node> {
    let Some(_nested) = Nested::enter() else {
        return Vec::new();
    };
    let Some(loro::ValueOrContainer::Container(loro::Container::List(children))) =
        map.get("children")
    else {
        return Vec::new();
    };

    (0..children.len())
        .filter_map(|index| match children.get(index)? {
            loro::ValueOrContainer::Container(loro::Container::Text(text)) => {
                Some(Node::Text(rich_runs(&text)))
            }
            loro::ValueOrContainer::Container(loro::Container::Map(child)) => Some(Node::Element {
                name: match child.get("nodeName")?.get_deep_value() {
                    LoroValue::String(name) => name.to_string(),
                    _ => return None,
                },
                attributes: child
                    .get("attributes")
                    .and_then(|a| serde_json::to_value(a.get_deep_value()).ok())
                    .unwrap_or_default(),
                children: rich_children(&child),
            }),
            // A body written as plain JSON keeps its text as strings.
            loro::ValueOrContainer::Value(LoroValue::String(text)) => {
                Some(Node::Text(vec![plain(&text, &Marks::new())]))
            }
            _ => None,
        })
        .collect()
}

/// The addresses of the pictures in `nodes`.
fn pictures_in(nodes: &[Node], into: &mut Vec<String>) {
    for node in nodes {
        let Node::Element {
            name,
            attributes,
            children,
        } = node
        else {
            continue;
        };
        if let (true, Some(src)) = (name == "image", attributes["src"].as_str()) {
            into.push(src.to_string());
        }
        pictures_in(children, into);
    }
}

fn rich_runs(text: &LoroText) -> Vec<Run> {
    let delta = serde_json::to_value(text.get_richtext_value()).unwrap_or_default();

    delta
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .map(|part| {
            let mut marks = Marks::new();
            for name in MARK_NAMES {
                let value = &part["attributes"][name];
                if value.is_null() || value == &serde_json::Value::Bool(false) {
                    continue;
                }
                let mark = match value["href"].as_str() {
                    Some(href) if name == "link" => Mark::Link(href.to_string()),
                    _ => Mark::Plain,
                };
                marks.insert(name, mark);
            }
            Run {
                text: part["insert"].as_str().unwrap_or_default().to_string(),
                marks,
            }
        })
        .collect()
}

fn blocks_markdown(nodes: &[Node]) -> Vec<String> {
    nodes
        .iter()
        .filter_map(block_markdown)
        .filter(|block| !block.is_empty())
        .collect()
}

fn block_markdown(node: &Node) -> Option<String> {
    let Node::Element {
        name,
        attributes,
        children,
    } = node
    else {
        return Some(guard_line_start(inline_markdown(std::slice::from_ref(
            node,
        ))));
    };
    let attribute = |key: &str| attributes[key].as_str().filter(|v| !v.is_empty());

    Some(match name.as_str() {
        "paragraph" => guard_line_start(inline_markdown(children)),
        "heading" => {
            let level = attributes["level"].as_u64().unwrap_or(1).clamp(1, 6) as usize;
            format!("{} {}", "#".repeat(level), inline_markdown(children))
        }
        "codeBlock" => format!(
            "```{}\n{}\n```",
            attribute("language").unwrap_or_default(),
            plain_text(children)
        ),
        "horizontalRule" => "---".to_string(),
        "blockquote" => quote_markdown(&blocks_markdown(children).join("\n\n")),
        "bulletList" | "orderedList" | "taskList" => children
            .iter()
            .enumerate()
            .map(|(index, item)| item_markdown(name, index, item))
            .collect::<Vec<_>>()
            .join("\n"),
        "image" => image_markdown(attributes)?,
        "table" => table_markdown(children)?,
        "note-block" => quote_markdown(&format!(
            "[!NOTE]\n{}",
            blocks_markdown(children).join("\n\n")
        )),
        "atomic-data-resource" => resource_link(attributes)?,
        // A node this converter has no Markdown for: its content, so the
        // text is not lost.
        _ if children.iter().any(|c| matches!(c, Node::Text(_))) => {
            guard_line_start(inline_markdown(children))
        }
        _ => blocks_markdown(children).join("\n\n"),
    })
}

fn quote_markdown(inner: &str) -> String {
    inner
        .lines()
        .map(|line| format!("> {line}").trim_end().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

fn item_markdown(list: &str, index: usize, item: &Node) -> String {
    let Node::Element {
        attributes,
        children,
        ..
    } = item
    else {
        return String::new();
    };
    let marker = match list {
        "orderedList" => format!("{}. ", index + 1),
        "taskList" if attributes["checked"].as_bool() == Some(true) => "- [x] ".to_string(),
        "taskList" => "- [ ] ".to_string(),
        _ => "- ".to_string(),
    };
    // The first paragraph is the item's own line; the rest sits under it.
    let (first, rest) = match children.split_first() {
        Some((Node::Element { name, children, .. }, rest)) if name == "paragraph" => {
            (inline_markdown(children), rest)
        }
        _ => (String::new(), children.as_slice()),
    };
    // Two spaces nest under any marker, and line up under `- `.
    let mut lines = vec![format!("{marker}{first}").trim_end().to_string()];
    for block in blocks_markdown(rest) {
        // A list ends at a blank line, so nothing under an item has one.
        lines.extend(
            block
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| format!("  {line}")),
        );
    }

    lines.join("\n")
}

fn image_markdown(attributes: &serde_json::Value) -> Option<String> {
    let text = |key: &str| attributes[key].as_str().unwrap_or_default();
    let src = text("src").trim().replace(' ', "%20").replace(')', "%29");
    if src.is_empty() {
        return None;
    }
    let alt = text("alt").replace(['[', ']'], "");
    let title = [text("title"), text("caption")]
        .into_iter()
        .find(|t| !t.is_empty())
        .map(|t| format!(" \"{}\"", t.replace('"', "'")))
        .unwrap_or_default();

    Some(format!("![{alt}]({src}{title})"))
}

fn resource_link(attributes: &serde_json::Value) -> Option<String> {
    let subject = attributes["subject"].as_str().filter(|s| !s.is_empty())?;

    Some(format!("[{}]({subject})", escape_inline(subject)))
}

fn table_markdown(rows: &[Node]) -> Option<String> {
    let rows: Vec<Vec<String>> = rows
        .iter()
        .filter_map(|row| match row {
            Node::Element { children, .. } => Some(
                children
                    .iter()
                    .map(|cell| match cell {
                        Node::Element { children, .. } => blocks_markdown(children)
                            .join(" ")
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .replace('|', "\\|"),
                        Node::Text(_) => String::new(),
                    })
                    .collect::<Vec<_>>(),
            ),
            Node::Text(_) => None,
        })
        .filter(|cells: &Vec<String>| !cells.is_empty())
        .collect();
    let width = rows.iter().map(Vec::len).max()?;
    let line = |cells: &[String]| {
        let padded: Vec<&str> = (0..width)
            .map(|column| cells.get(column).map_or("", String::as_str))
            .collect();
        format!("| {} |", padded.join(" | "))
    };

    let mut lines = vec![line(&rows[0]), line(&vec!["---".to_string(); width])];
    lines.extend(rows[1..].iter().map(|row| line(row)));

    Some(lines.join("\n"))
}

fn plain_text(nodes: &[Node]) -> String {
    nodes
        .iter()
        .map(|node| match node {
            Node::Text(runs) => runs.iter().map(|r| r.text.as_str()).collect::<String>(),
            Node::Element { children, .. } => plain_text(children),
        })
        .collect()
}

fn inline_markdown(nodes: &[Node]) -> String {
    nodes
        .iter()
        .map(|node| match node {
            Node::Text(runs) => runs.iter().map(run_markdown).collect::<String>(),
            Node::Element {
                name,
                attributes,
                children,
            } => match name.as_str() {
                "hardBreak" => "<br>".to_string(),
                "image" => image_markdown(attributes).unwrap_or_default(),
                "atomic-data-resource-inline" | "atomic-data-resource" => {
                    resource_link(attributes).unwrap_or_default()
                }
                _ => inline_markdown(children),
            },
        })
        .collect()
}

fn run_markdown(run: &Run) -> String {
    if run.marks.contains_key("code") {
        let code = format!("`{}`", run.text.replace('\n', " "));

        return match run.marks.get("link") {
            Some(Mark::Link(href)) => format!("[{code}]({href})"),
            _ => code,
        };
    }

    // Markers hug the text; the space around it stays outside them.
    let inner = run.text.trim();
    if inner.is_empty() {
        return run.text.replace('\n', "<br>");
    }
    let start = run.text.find(inner).unwrap_or(0);
    let (lead, trail) = (&run.text[..start], &run.text[start + inner.len()..]);

    let mut out = escape_inline(inner);
    let bold = run.marks.contains_key("bold");
    if run.marks.contains_key("italic") {
        // `_` inside bold, so the two do not read as one run of stars.
        out = if bold {
            format!("_{out}_")
        } else {
            format!("*{out}*")
        };
    }
    if run.marks.contains_key("strike") {
        out = format!("~~{out}~~");
    }
    if bold {
        out = format!("**{out}**");
    }
    if let Some(Mark::Link(href)) = run.marks.get("link") {
        out = format!("[{out}]({})", href.replace(' ', "%20").replace(')', "%29"));
    }

    format!("{lead}{out}{trail}").replace('\n', "<br>")
}

/// Text with what [`parse_inline`] would read as markup escaped.
fn escape_inline(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());

    for (i, c) in chars.iter().enumerate() {
        let next = chars.get(i + 1);
        let escape = match c {
            '\\' | '`' | '*' | '[' | ']' => true,
            '_' => i == 0 || !is_word_char(chars[i - 1]),
            '~' => next == Some(&'~') || (i > 0 && chars[i - 1] == '~'),
            '<' => next.is_some_and(|n| n.is_ascii_alphabetic() || *n == '/'),
            _ => false,
        };
        if escape {
            out.push('\\');
        }
        out.push(*c);
    }

    out
}

/// A paragraph whose first characters would make it another kind of block
/// (`# `, `- `, `1. `, `> `, a rule, a fence) gets a backslash to stay text.
fn guard_line_start(line: String) -> String {
    if let Some(item) = LIST_ITEM.captures(&line) {
        let marker = item.get(2).unwrap();
        // `1\. ` rather than `\1. `: a backslash before a digit is no escape.
        let at = if marker.as_str().len() > 1 {
            marker.end() - 1
        } else {
            marker.start()
        };

        return format!("{}\\{}", &line[..at], &line[at..]);
    }
    if HEADING.is_match(&line) || FENCE.is_match(&line) || is_rule(&line) || is_quote(&line) {
        return format!("\\{line}");
    }

    line
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(text: &str) -> serde_json::Value {
        let doc = LoroDoc::new();
        write_document_text(&doc, text).unwrap();

        serde_json::to_value(doc.get_map("doc").get_deep_value()).unwrap()
    }

    fn names(node: &serde_json::Value) -> Vec<String> {
        node["children"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["nodeName"].as_str().unwrap_or("text").to_string())
            .collect()
    }

    #[test]
    fn writes_blocks() {
        let value = body("# Title\n\nHello **world**\n\n- one\n- two\n\n```rust\nfn main() {}\n```\n---\n> quoted");

        assert_eq!(value["nodeName"], "doc");
        assert_eq!(
            names(&value),
            [
                "heading",
                "paragraph",
                "bulletList",
                "codeBlock",
                "horizontalRule",
                "blockquote"
            ]
        );
        assert_eq!(value["children"][0]["attributes"]["level"], 1);
        assert_eq!(value["children"][3]["attributes"]["language"], "rust");
    }

    #[test]
    fn task_lists_nest_and_keep_their_state() {
        let value = body("- [x] done\n- [ ] todo\n  - nested");
        let list = &value["children"][0];

        assert_eq!(list["nodeName"], "taskList");
        assert_eq!(list["children"][0]["attributes"]["checked"], true);
        assert_eq!(list["children"][1]["attributes"]["checked"], false);
        assert_eq!(list["children"][1]["children"][1]["nodeName"], "bulletList");
    }

    #[test]
    fn replaces_an_existing_body() {
        let doc = LoroDoc::new();
        write_document_text(&doc, "first\n\nsecond").unwrap();
        write_document_text(&doc, "only").unwrap();
        let value = serde_json::to_value(doc.get_map("doc").get_deep_value()).unwrap();

        assert_eq!(value["children"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn inline_marks_split_runs() {
        let runs = parse_inline("a **b** `c` [d](https://e) snake_case", &Marks::new());
        let texts: Vec<&str> = runs.iter().map(|r| r.text.as_str()).collect();

        assert_eq!(texts, ["a ", "b", " ", "c", " ", "d", " snake_case"]);
        assert_eq!(runs[1].marks.get("bold"), Some(&Mark::Plain));
        assert_eq!(
            runs[5].marks.get("link"),
            Some(&Mark::Link("https://e".into()))
        );
    }

    fn doc_of(text: &str) -> LoroDoc {
        let doc = LoroDoc::new();
        write_document_text(&doc, text).unwrap();
        doc.commit();

        doc
    }

    /// Markdown that is already in the reader's form comes back unchanged,
    /// and writing what was read gives the same body.
    fn roundtrips(markdown: &str) {
        let doc = doc_of(markdown);
        let read = read_document_markdown(&doc);
        assert_eq!(read, markdown);

        let again = doc_of(&read);
        assert_eq!(
            doc.get_map("doc").get_deep_value(),
            again.get_map("doc").get_deep_value()
        );
        assert_eq!(read_document_markdown(&again), markdown);
    }

    #[test]
    fn reads_an_empty_body_as_nothing() {
        assert_eq!(read_document_markdown(&LoroDoc::new()), "");
        assert_eq!(read_document_markdown(&doc_of("")), "");
    }

    #[test]
    fn blocks_roundtrip() {
        roundtrips(
            "# Title\n\nHello **world**, *you* and ~~them~~ with `code` and [a link](https://e.example/x).\n\n## Sub\n\n```rust\nfn main() {}\n\nlet a = 1;\n```\n\n---\n\n> quoted\n>\n> twice",
        );
    }

    #[test]
    fn lists_roundtrip() {
        roundtrips("- one\n- two\n  - nested\n    - deeper\n- three");
        roundtrips("1. first\n2. second\n  - under second");
        roundtrips("- [x] done\n- [ ] todo\n  - [ ] part");
    }

    #[test]
    fn an_item_keeps_what_is_under_it() {
        let value = body("- item\n  more text\n  ```\n  code\n  ```\n- next");
        let item = &value["children"][0]["children"][0];

        assert_eq!(names(item), ["paragraph", "paragraph", "codeBlock"]);
        roundtrips("- item\n  more text\n  ```\n  code\n  ```\n- next");
    }

    /// A mark covers its own run and nothing typed after it.
    #[test]
    fn a_mark_ends_where_its_run_ends() {
        let doc = doc_of("a **b** c *d* e");
        let text = match doc
            .get_by_str_path("doc/children/0/children/0")
            .and_then(|found| found.into_container().ok())
        {
            Some(loro::Container::Text(text)) => text,
            _ => panic!("the paragraph has a text"),
        };
        let parts = serde_json::to_value(text.get_richtext_value()).unwrap();
        let marked: Vec<(String, Vec<String>)> = parts
            .as_array()
            .unwrap()
            .iter()
            .map(|part| {
                (
                    part["insert"].as_str().unwrap().to_string(),
                    part["attributes"]
                        .as_object()
                        .map(|a| a.keys().cloned().collect())
                        .unwrap_or_default(),
                )
            })
            .collect();

        assert_eq!(
            marked,
            [
                ("a ".to_string(), vec![]),
                ("b".to_string(), vec!["bold".to_string()]),
                (" c ".to_string(), vec![]),
                ("d".to_string(), vec!["italic".to_string()]),
                (" e".to_string(), vec![]),
            ]
        );
    }

    #[test]
    fn marks_roundtrip() {
        roundtrips("**bold** then **_both_** then *italic*");
        roundtrips("[**bold link**](https://e.example) and **~~struck~~**");
        // Runs that touch, and space that sits inside a mark.
        let doc = doc_of("**a***b*");
        assert_eq!(read_document_markdown(&doc), "**a***b*");
    }

    #[test]
    fn text_that_looks_like_markup_stays_text() {
        for text in [
            "2 * 3 * 4 and snake_case and _lead",
            "a [bracket] and `tick and ~~ and \\ slash",
            "Vec<String> and <b>not bold</b>",
            "# not a heading",
            "- not a list",
            "1. not a list",
            "> not a quote",
            "---",
            "```",
        ] {
            let doc = LoroDoc::new();
            let root = doc.get_map("doc");
            root.insert("nodeName", "doc").unwrap();
            let children = root.insert_container("children", LoroList::new()).unwrap();
            let paragraph = node(&children, "paragraph", &[]).unwrap();
            write_runs(&paragraph, &[plain(text, &Marks::new())]).unwrap();
            doc.commit();

            let markdown = read_document_markdown(&doc);
            let again = body(&markdown);
            assert_eq!(names(&again), ["paragraph"], "{markdown}");
            assert_eq!(again["children"][0]["children"][0], text, "{markdown}");
        }
    }

    #[test]
    fn images_roundtrip() {
        let value = body("![A cat](https://e.example/cat.png \"Our cat\")");
        let image = &value["children"][0];

        assert_eq!(image["nodeName"], "image");
        assert_eq!(image["attributes"]["src"], "https://e.example/cat.png");
        assert_eq!(image["attributes"]["alt"], "A cat");
        assert_eq!(image["attributes"]["title"], "Our cat");

        roundtrips("![A cat](https://e.example/cat.png \"Our cat\")");
        roundtrips("![](https://e.example/files/abc)");
        roundtrips("before\n\n![x](https://e.example/x.png)\n\nafter");
    }

    #[test]
    fn an_image_in_a_line_splits_it() {
        let value = body("before ![x](https://e.example/x.png) after `![no](code)`");

        assert_eq!(names(&value), ["paragraph", "image", "paragraph"]);
        assert_eq!(value["children"][2]["children"][0], "after ![no](code)");
    }

    #[test]
    fn an_image_where_only_text_fits_becomes_a_link() {
        let value = body("- ![x](https://e.example/x.png)");
        let doc = doc_of("- ![x](https://e.example/x.png)");

        assert_eq!(names(&value), ["bulletList"]);
        assert_eq!(
            read_document_markdown(&doc),
            "- [x](https://e.example/x.png)"
        );
    }

    #[test]
    fn a_picture_that_is_not_to_be_shown_becomes_a_link() {
        let write = |doc: &LoroDoc, text: &str| {
            write_document_text_showing(doc, text, &|src| src.starts_with("https://here."))
                .unwrap();
            read_document_markdown(doc)
        };
        let there = "text ![chart](https://there.example/a.png \"t\")\n\n![](https://there.example/b.png)\n\n> ![in a quote](https://there.example/c.png)\n\n![kept](https://here.example/d.png)";
        let doc = LoroDoc::new();
        assert_eq!(
            write(&doc, there),
            "text\n\n[chart](https://there.example/a.png)\n\n[https://there.example/b.png](https://there.example/b.png)\n\n> [in a quote](https://there.example/c.png)\n\n![kept](https://here.example/d.png)"
        );

        // One that a person put there stays.
        write_document_text(&doc, "![chart](https://there.example/a.png)").unwrap();
        let next = "![chart](https://there.example/a.png)\n\nmore";
        assert_eq!(write(&doc, next), next);
        // By the picture, not by a mention of its address in the text.
        write_document_text(&doc, "[chart](https://there.example/a.png)").unwrap();
        assert!(!write(&doc, next).contains("!["));
    }

    #[test]
    fn tables_roundtrip() {
        let value = body("| Name | Count |\n| --- | :-: |\n| **a** | 1 |\n| b \\| c |");
        let table = &value["children"][0];

        assert_eq!(table["nodeName"], "table");
        assert_eq!(names(table), ["tableRow", "tableRow", "tableRow"]);
        assert_eq!(names(&table["children"][0]), ["tableHeader", "tableHeader"]);
        assert_eq!(names(&table["children"][1]), ["tableCell", "tableCell"]);
        // A short row is padded to the header's width.
        assert_eq!(names(&table["children"][2]), ["tableCell", "tableCell"]);
        assert_eq!(
            table["children"][2]["children"][0]["children"][0]["children"][0],
            "b | c"
        );

        roundtrips("| Name | Count |\n| --- | --- |\n| **a** | 1 |\n| b \\| c |  |");
        roundtrips("before\n\n| one |\n| --- |\n| two |\n\nafter");
    }

    #[test]
    fn a_line_with_a_pipe_is_not_a_table() {
        assert_eq!(names(&body("a | b\n\nc")), ["paragraph", "paragraph"]);
        assert_eq!(names(&body("a | b\n---")), ["paragraph", "horizontalRule"]);
    }

    #[test]
    fn a_note_is_a_quote_that_says_so() {
        let value = body("> [!NOTE]\n> Mind **this**\n>\n> - and this\n\nafter");

        assert_eq!(names(&value), ["note-block", "paragraph"]);
        assert_eq!(names(&value["children"][0]), ["paragraph", "bulletList"]);

        roundtrips("> [!NOTE]\n> Mind **this**\n>\n> - and this\n\nafter");
        // Only as the first line of a quote.
        assert_eq!(names(&body("> a\n> [!NOTE]")), ["blockquote"]);
        roundtrips("> a\n>\n> \\[!NOTE\\]");
    }

    #[test]
    fn tags_stay_text() {
        let text = "<toggle>\n\nHidden **text**\n\n</toggle>\n\n<page url=\"https://e.example/p\">A page</page> and Vec<String>";
        let doc = doc_of(text);
        let value = serde_json::to_value(doc.get_map("doc").get_deep_value()).unwrap();

        assert_eq!(value["children"][0]["children"][0], "<toggle>");
        assert_eq!(
            read_document_markdown(&doc),
            "\\<toggle>\n\nHidden **text**\n\n\\</toggle>\n\n\\<page url=\"https://e.example/p\">A page\\</page> and Vec\\<String>"
        );
        // And the same body again from what was read.
        let again = doc_of(&read_document_markdown(&doc));
        assert_eq!(
            again.get_map("doc").get_deep_value(),
            doc.get_map("doc").get_deep_value()
        );
    }

    #[test]
    fn hard_breaks_roundtrip() {
        let value = body("one<br>two<br/>three");

        assert_eq!(
            names(&value["children"][0]),
            ["text", "hardBreak", "text", "hardBreak", "text"]
        );
        roundtrips("one<br>two **three**");
    }

    #[test]
    fn a_mention_is_read_as_a_link() {
        let doc = LoroDoc::new();
        let root = doc.get_map("doc");
        root.insert("nodeName", "doc").unwrap();
        let children = root.insert_container("children", LoroList::new()).unwrap();
        let paragraph = node(&children, "paragraph", &[]).unwrap();
        write_runs(&paragraph, &[plain("Ask ", &Marks::new())]).unwrap();
        node(
            &paragraph,
            "atomic-data-resource-inline",
            &[("subject", LoroValue::from("did:ad:abc"))],
        )
        .unwrap();
        doc.commit();

        assert_eq!(read_document_markdown(&doc), "Ask [did:ad:abc](did:ad:abc)");
    }

    #[test]
    fn a_version_follows_the_body_and_nothing_else() {
        let doc = doc_of("one *two*");
        let version = body_version(&doc);

        doc.get_map("properties").insert("name", "x").unwrap();
        doc.commit();
        assert_eq!(body_version(&doc), version);
        assert_eq!(body_version(&doc_of("one *two*")), version);
        assert_ne!(body_version(&doc_of("one two")), version);
        assert_ne!(body_version(&doc_of("one **two**")), version);
        assert_ne!(body_version(&LoroDoc::new()), version);
    }

    #[test]
    fn replacing_a_body_keeps_the_history() {
        let doc = doc_of("first");
        let before = doc.oplog_vv();
        write_document_text(&doc, "second").unwrap();
        doc.commit();

        assert_eq!(read_document_markdown(&doc), "second");
        assert!(doc.oplog_vv().includes_vv(&before));
    }

    #[test]
    fn deep_nesting_and_hostile_text_stay_text() {
        // Without a limit each `>` is a stack frame.
        let quotes = ">".repeat(200_000);
        let value = body(&format!("{quotes} deep"));
        assert_eq!(names(&value), ["blockquote"]);

        // Each of these would look ahead to the end of the line.
        let started = std::time::Instant::now();
        for hostile in ["<br", "[", "**a", "<a1><b2>", "`", "![x]("] {
            let text = hostile.repeat(1_000_000 / hostile.len());
            let doc = doc_of(&format!("{text}\n\nafter"));
            let read = read_document_markdown(&doc);
            assert!(read.ends_with("after"), "{hostile}");
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(60));
    }

    #[test]
    fn a_body_is_copied_with_its_marks() {
        let from = LoroDoc::new();
        write_document_text(
            &from,
            "# Proposal\n\nThe team, **gathered** in a meeting,\n\n- a [link](https://x.nl)",
        )
        .unwrap();
        let to = LoroDoc::new();
        write_document_text(&to, "oud").unwrap();
        copy_document_body(&from, &to).unwrap();
        assert_eq!(
            from.get_map("doc").get_deep_value(),
            to.get_map("doc").get_deep_value()
        );
        let delta = |d: &LoroDoc| {
            let ValueOrContainer::Container(Container::List(children)) =
                d.get_map("doc").get("children").unwrap()
            else {
                panic!()
            };
            let ValueOrContainer::Container(Container::Map(p)) = children.get(1).unwrap() else {
                panic!()
            };
            let ValueOrContainer::Container(Container::List(runs)) = p.get("children").unwrap()
            else {
                panic!()
            };
            let ValueOrContainer::Container(Container::Text(t)) = runs.get(0).unwrap() else {
                panic!()
            };
            format!("{:?}", t.to_delta())
        };
        assert_eq!(delta(&from), delta(&to));
        assert!(delta(&to).contains("bold"), "{}", delta(&to));
    }
}
