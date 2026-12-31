//! People by name: `assignees=Anna` for the agent called Anna. Who is on a
//! drive is read from the rights of the resource and of everything it is in,
//! as the agent; an agent it may not read has no name here.

use serde_json::{json, Value};

use super::{read::display_name, tasks::listed, Backend};
use crate::{errors::AtomicResult, identifiers::canonicalize_scheme, schema::Property, urls};

const ASSIGNEES: &str = "https://atomicdata.dev/task/v1/assignees";

/// Whether a property holds agents, so that a name can stand for one.
pub fn holds_agents(property: &Property) -> bool {
    property.class_type.as_deref() == Some(urls::AGENT) || property.subject == ASSIGNEES
}

/// `(name, subject)` of the agents that have rights on `near` or on anything
/// it is in, and of the person behind this connection.
async fn people<B: Backend>(b: &B, near: &[String]) -> Vec<(String, String)> {
    let mut agents: Vec<String> = b.person().into_iter().collect();
    for start in near {
        let mut current = start.clone();
        for _ in 0..32 {
            let Ok(resource) = b.get_json(&current).await else {
                break;
            };
            for property in [urls::READ, urls::WRITE, urls::APPEND] {
                for agent in resource[property].as_array().into_iter().flatten() {
                    agents.extend(agent.as_str().map(str::to_string));
                }
            }
            match resource[urls::PARENT].as_str() {
                Some(parent) => current = parent.to_string(),
                None => break,
            }
        }
    }
    let mut found: Vec<(String, String)> = Vec::new();
    for agent in agents {
        let agent = canonicalize_scheme(&agent);
        if agent == urls::PUBLIC_AGENT || found.iter().any(|(_, known)| *known == agent) {
            continue;
        }
        if let Ok(resource) = b.get_json(&agent).await {
            if let Some(name) = display_name(&resource, b.store()).await.as_str() {
                found.push((name.trim().to_string(), agent));
            }
        }
    }
    found
}

/// The agent called `name` on one of `near`, or the subject given. A part of
/// a name (`Anna` for Anna de Vries) counts when nobody has it in full.
pub async fn person_named<B: Backend>(b: &B, name: &str, near: &[String]) -> AtomicResult<String> {
    if name.contains(':') {
        return Ok(canonicalize_scheme(name));
    }
    let people = people(b, near).await;
    let wanted = name.trim().to_lowercase();
    let full = |known: &str| known.to_lowercase() == wanted;
    let part = |known: &str| {
        known
            .to_lowercase()
            .split_whitespace()
            .any(|word| word == wanted)
    };
    let mut found: Vec<&(String, String)> = people.iter().filter(|(n, _)| full(n)).collect();
    if found.is_empty() {
        found = people.iter().filter(|(n, _)| part(n)).collect();
    }
    match found.as_slice() {
        [(_, agent)] => Ok(agent.clone()),
        [] => Err(format!(
            "Nobody called '{name}' has access here{}. Use a name from that list or an agent's subject.",
            match people.len() {
                0 => " that this connection can see by name".to_string(),
                _ => format!(". Who does: {}", listed(&people)),
            }
        )
        .into()),
        many => Err(format!(
            "{} people are called '{name}'. Pass the subject of the one you mean: {}.",
            many.len(),
            listed(many.iter().copied())
        )
        .into()),
    }
}

/// A value of a property that [`holds_agents`], with each name in it made the
/// subject of that person.
pub async fn agents_by_name<B: Backend>(
    b: &B,
    value: &Value,
    near: &[String],
) -> AtomicResult<Value> {
    let mut agents = Vec::new();
    let list = match value {
        Value::Array(list) => list.clone(),
        Value::String(text) if text.trim_start().starts_with('[') => {
            serde_json::from_str(text).unwrap_or_else(|_| vec![value.clone()])
        }
        Value::String(text) if text.trim().is_empty() => return Ok(value.clone()),
        other => vec![other.clone()],
    };
    for item in list {
        agents.push(match item.as_str() {
            Some(name) if !name.contains(':') => json!(person_named(b, name, near).await?),
            _ => item,
        });
    }
    Ok(match value {
        Value::Array(_) => json!(agents),
        Value::String(text) if text.trim_start().starts_with('[') => {
            json!(json!(agents).to_string())
        }
        _ => agents.pop().unwrap_or(Value::Null),
    })
}
