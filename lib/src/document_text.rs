//! A document or meeting body as Markdown-ish text: the Rust twin of
//! `documentText` in `browser/mcp`, so the hosted and local MCP agree, and
//! what `atomic-cli cat --text` prints. [crate::document_markdown] writes it.
//!
//! The body is a loro-prosemirror tree in the Loro map `doc`: every node is a
//! map with `nodeName`, `attributes` and `children`, and a text run is a
//! string. Marks (bold, links) are dropped; block structure is kept.

use serde_json::Value;

/// The body of the document whose Loro state is `doc`, from its `doc` map.
pub fn read_document_text(doc: &loro::LoroDoc) -> String {
    document_text(&body_json(doc))
}

/// The loro-prosemirror tree of a document's Loro state (its `doc` map) as
/// JSON; Null when it has none.
pub fn body_json(doc: &loro::LoroDoc) -> Value {
    doc.try_get_map("doc")
        .and_then(|body| serde_json::to_value(body.get_deep_value()).ok())
        .unwrap_or(Value::Null)
}

/// The body from its loro-prosemirror tree as JSON.
pub fn document_text(root: &Value) -> String {
    if root.get("nodeName").is_none() {
        return String::new();
    }
    let mut lines = Vec::new();
    walk(root, &mut lines, "");

    let joined = lines.join("\n");
    let mut collapsed = String::new();
    let mut newlines = 0;
    for c in joined.chars() {
        if c == '\n' {
            newlines += 1;
            if newlines <= 2 {
                collapsed.push(c);
            }
        } else {
            newlines = 0;
            collapsed.push(c);
        }
    }

    collapsed.trim().to_string()
}

fn children(node: &Value) -> &[Value] {
    node.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn inline_text(node: &Value) -> String {
    children(node)
        .iter()
        .map(|child| match child {
            Value::String(s) => s.clone(),
            other => inline_text(other),
        })
        .collect()
}

fn walk(node: &Value, lines: &mut Vec<String>, indent: &str) {
    match node.get("nodeName").and_then(Value::as_str) {
        Some("heading") => {
            let level = node
                .pointer("/attributes/level")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 6) as usize;
            lines.push(String::new());
            lines.push(format!("{} {}", "#".repeat(level), inline_text(node)));
            lines.push(String::new());
        }
        Some("paragraph") => lines.push(format!("{indent}{}", inline_text(node))),
        Some("codeBlock") => {
            lines.push("```".into());
            lines.push(inline_text(node));
            lines.push("```".into());
        }
        Some("horizontalRule") => lines.push("---".into()),
        Some("listItem") => list_item(node, lines, indent, ""),
        Some("taskItem") => {
            let checked = node
                .pointer("/attributes/checked")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            list_item(node, lines, indent, if checked { "[x] " } else { "[ ] " })
        }
        _ => {
            for child in children(node) {
                match child {
                    Value::String(s) => lines.push(format!("{indent}{s}")),
                    other => walk(other, lines, indent),
                }
            }
        }
    }
}

/// The first line of the checklist item that points at `task` (its `task`
/// attribute, set when the item is assigned in the app), with `same` deciding
/// whether an attribute names that task. None when no item does.
pub fn task_item_text(root: &Value, same: &dyn Fn(&str) -> bool) -> Option<String> {
    if root.get("nodeName").and_then(Value::as_str) == Some("taskItem")
        && root
            .pointer("/attributes/task")
            .and_then(Value::as_str)
            .is_some_and(same)
    {
        let first = children(root)
            .first()
            .map(|first| match first {
                Value::String(s) => s.clone(),
                other => inline_text(other),
            })
            .unwrap_or_default();
        return Some(first.trim().to_string());
    }
    children(root)
        .iter()
        .filter(|c| !c.is_string())
        .find_map(|c| task_item_text(c, same))
}

/// The node names of an `@` resource in a body: inline (in a line of text)
/// and block (a line of its own). Both carry the resource in `subject`.
const RESOURCE_NODES: [&str; 2] = ["atomic-data-resource-inline", "atomic-data-resource"];

/// One `@` resource in a body (a mention when it names an agent).
pub struct ResourceMention<'a> {
    /// The resource, as the node's `subject` attribute spells it.
    pub subject: String,
    /// The line it is in: the nearest paragraph, heading or code block, or
    /// the node itself for a block resource.
    pub line: &'a Value,
    /// The `task` attribute of the checklist item it is in, if assigned.
    pub task: Option<String>,
}

/// Every `@` resource in a body, in document order.
pub fn resource_mentions(root: &Value) -> Vec<ResourceMention<'_>> {
    let mut out = Vec::new();
    collect_mentions(root, None, None, &mut out);
    out
}

fn collect_mentions<'a>(
    node: &'a Value,
    line: Option<&'a Value>,
    task: Option<&str>,
    out: &mut Vec<ResourceMention<'a>>,
) {
    let name = node.get("nodeName").and_then(Value::as_str);
    if name.is_some_and(|n| RESOURCE_NODES.contains(&n)) {
        if let Some(subject) = node
            .pointer("/attributes/subject")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.push(ResourceMention {
                subject: subject.to_string(),
                line: line.unwrap_or(node),
                task: task.map(str::to_string),
            });
        }
        return;
    }
    let line = match name {
        Some("paragraph" | "heading" | "codeBlock") => Some(node),
        _ => line,
    };
    let own_task = (name == Some("taskItem"))
        .then(|| node.pointer("/attributes/task").and_then(Value::as_str))
        .flatten()
        .filter(|t| !t.is_empty());
    let task = own_task.or(task);
    for child in children(node) {
        if !child.is_string() {
            collect_mentions(child, line, task, out);
        }
    }
}

/// The text of a line with each `@` resource as `@<label>`, its whitespace
/// collapsed and at most `max` characters long.
pub fn line_text(line: &Value, label: &dyn Fn(&str) -> String, max: usize) -> String {
    fn walk(node: &Value, label: &dyn Fn(&str) -> String, out: &mut String) {
        match node {
            Value::String(s) => out.push_str(s),
            other => {
                let name = other.get("nodeName").and_then(Value::as_str);
                if name.is_some_and(|n| RESOURCE_NODES.contains(&n)) {
                    let subject = other
                        .pointer("/attributes/subject")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    out.push('@');
                    out.push_str(&label(subject));
                } else {
                    for child in children(other) {
                        walk(child, label, out);
                    }
                }
            }
        }
    }
    let mut raw = String::new();
    walk(line, label, &mut raw);
    let text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let cut: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

/// Whether the ops between `since` and now write an `@` resource node (or
/// change one's `subject`) anywhere in the doc. Reads only those ops, so a
/// keystroke costs a few ops, not the document: the notifier reads a
/// document's body for new mentions only after a commit that did.
pub fn writes_resource_node(doc: &loro::LoroDoc, since: &loro::VersionVector) -> bool {
    let Ok(updates) = doc.export_json_updates(since, &doc.oplog_vv()) else {
        return false;
    };
    updates.changes.iter().flat_map(|c| &c.ops).any(|op| {
        matches!(
            &op.content,
            loro::JsonOpContent::Map(loro::JsonMapOp::Insert { key, value })
                if key == "subject"
                    || (key == "nodeName"
                        && value
                            .as_string()
                            .is_some_and(|v| RESOURCE_NODES.contains(&v.as_str())))
        )
    })
}

/// The first child is the item's own line; later ones (nested lists) indent.
fn list_item(node: &Value, lines: &mut Vec<String>, indent: &str, checkbox: &str) {
    let kids = children(node);
    let first = kids
        .first()
        .map(|first| match first {
            Value::String(s) => s.clone(),
            other => inline_text(other),
        })
        .unwrap_or_default();
    lines.push(format!("{indent}- {checkbox}{first}"));

    for child in kids.iter().skip(1) {
        if !child.is_string() {
            walk(child, lines, &format!("{indent}  "));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_the_assigned_item_by_its_task() {
        let root = json!({"nodeName": "doc", "children": [
            {"nodeName": "taskList", "children": [
                {"nodeName": "taskItem", "attributes": {"checked": false}, "children": [
                    {"nodeName": "paragraph", "children": ["Not this"]}
                ]},
                {"nodeName": "taskItem", "attributes": {"checked": false, "task": "did:ad:t1"}, "children": [
                    {"nodeName": "paragraph", "children": ["Call ", "the plumber "]},
                    {"nodeName": "taskList", "children": []}
                ]}
            ]}
        ]});
        assert_eq!(
            task_item_text(&root, &|t| t == "did:ad:t1").as_deref(),
            Some("Call the plumber")
        );
        assert_eq!(task_item_text(&root, &|t| t == "did:ad:t2"), None);
    }

    #[test]
    fn reads_headings_lists_and_tasks() {
        let doc = json!({
            "nodeName": "doc",
            "children": [
                {"nodeName": "heading", "attributes": {"level": 2}, "children": ["Plan"]},
                {"nodeName": "paragraph", "children": ["Intro"]},
                {"nodeName": "bulletList", "children": [
                    {"nodeName": "listItem", "children": [
                        {"nodeName": "paragraph", "children": ["one"]},
                        {"nodeName": "bulletList", "children": [
                            {"nodeName": "listItem", "children": [
                                {"nodeName": "paragraph", "children": ["nested"]}
                            ]}
                        ]}
                    ]}
                ]},
                {"nodeName": "taskList", "children": [
                    {"nodeName": "taskItem", "attributes": {"checked": true}, "children": [
                        {"nodeName": "paragraph", "children": ["done"]}
                    ]}
                ]}
            ]
        });

        assert_eq!(
            document_text(&doc),
            "## Plan\n\nIntro\n- one\n  - nested\n- [x] done"
        );
    }

    #[test]
    fn finds_mentions_with_their_line_and_item() {
        let root = json!({"nodeName": "doc", "children": [
            {"nodeName": "paragraph", "children": [
                "Ask ",
                {"nodeName": "atomic-data-resource-inline", "attributes": {"subject": "did:ad:agent:a"}, "children": []},
                "   about it"
            ]},
            {"nodeName": "atomic-data-resource", "attributes": {"subject": "did:ad:doc"}, "children": []},
            {"nodeName": "taskList", "children": [
                {"nodeName": "taskItem", "attributes": {"task": "did:ad:t1"}, "children": [
                    {"nodeName": "paragraph", "children": [
                        {"nodeName": "atomic-data-resource-inline", "attributes": {"subject": "did:ad:agent:b"}, "children": []}
                    ]}
                ]}
            ]}
        ]});
        let found = resource_mentions(&root);
        let subjects: Vec<&str> = found.iter().map(|m| m.subject.as_str()).collect();
        assert_eq!(subjects, ["did:ad:agent:a", "did:ad:doc", "did:ad:agent:b"]);
        assert_eq!(found[2].task.as_deref(), Some("did:ad:t1"));
        assert_eq!(found[0].task, None);
        let label = |s: &str| s.rsplit(':').next().unwrap_or_default().to_uppercase();
        assert_eq!(line_text(found[0].line, &label, 280), "Ask @A about it");
        assert_eq!(line_text(found[0].line, &label, 6), "Ask @…");
        assert_eq!(line_text(found[1].line, &label, 280), "@DOC");
    }

    #[test]
    fn tells_a_commit_that_writes_a_resource_node_from_one_that_types() {
        let doc = loro::LoroDoc::new();
        let write = |text: &str| {
            crate::document_markdown::write_document_text(&doc, text).unwrap();
            doc.commit();
        };
        write("Hello");
        let typed = doc.oplog_vv();
        write("Hello there");
        assert!(!writes_resource_node(&doc, &typed));

        let before = doc.oplog_vv();
        let children = doc
            .get_map("doc")
            .get("children")
            .and_then(|c| c.into_container().ok())
            .and_then(|c| c.into_list().ok())
            .unwrap();
        let node = children.push_container(loro::LoroMap::new()).unwrap();
        node.insert("nodeName", "atomic-data-resource-inline")
            .unwrap();
        let attrs = node
            .insert_container("attributes", loro::LoroMap::new())
            .unwrap();
        attrs.insert("subject", "did:ad:agent:a").unwrap();
        doc.commit();
        assert!(writes_resource_node(&doc, &before));
    }

    #[test]
    fn an_empty_body_is_empty() {
        assert_eq!(document_text(&json!({})), "");
    }
}
