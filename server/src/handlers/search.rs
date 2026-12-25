//! Full-text search over the KV inverted index in `atomic_lib::search`.
//! The index updates on every commit. `--rebuild-indexes search` rebuilds it.

use crate::{
    appstate::AppState,
    context::RequestContext,
    errors::AtomicServerResult,
    helpers::{get_client_agent, get_own_resource},
};
use actix_web::{web, HttpResponse};
use atomic_lib::{agents::ForAgent, client::search::SearchOpts, urls, Db, Resource, Storelike};
use serde::Deserialize;
use serde_with::{formats::CommaSeparator, StringWithSeparator};
use simple_server_timing_header::Timer;

// All this serde stuff is to allow comma separated lists in the query params.
#[serde_with::serde_as]
#[serde_with::skip_serializing_none]
#[derive(Deserialize, Debug)]
pub struct SearchQuery {
    /// The text search query entered by the user in the search box
    pub q: Option<String>,
    /// Maximum amount of results
    pub limit: Option<usize>,
    /// Only include resources that have one of these resources as its ancestor
    #[serde_as(as = "Option<StringWithSeparator::<CommaSeparator, String>>")]
    pub parents: Option<Vec<String>>,
    /// Filter on exact property-value pairs: `prop:"value" AND prop2:"value2"`.
    pub filters: Option<String>,
    pub include: Option<bool>,
    /// Also return resources in the drive's Trash folder (hidden by default).
    pub include_trashed: Option<bool>,
}

const DEFAULT_RETURN_LIMIT: usize = 30;
/// Upper bound for a client-supplied `limit`.
const MAX_RETURN_LIMIT: usize = 500;
// We fetch extra documents, as the user may not have the rights to the first ones!
// We filter these results later.
// https://github.com/atomicdata-dev/atomic-server/issues/279.
const UNAUTHORIZED_RESULTS_FACTOR: usize = 3;

/// Parses a search query and responds with a list of resources
#[tracing::instrument(skip(appstate, req))]
pub async fn search_query(
    appstate: web::Data<AppState>,
    params: web::Query<SearchQuery>,
    req: actix_web::HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let mut timer = Timer::new();
    let limit = match params.limit {
        // Bounded: the caller is unauthenticated, and `limit` feeds
        // multiplications and a result loop below.
        Some(l) if l > 0 => l.min(MAX_RETURN_LIMIT),
        _ => DEFAULT_RETURN_LIMIT,
    };

    let origin = RequestContext::new(&req, &appstate).origin;
    let store = &appstate.store;

    let fetch_limit = (limit * UNAUTHORIZED_RESULTS_FACTOR) as u32;
    let mut opts = SearchOpts {
        limit: Some(fetch_limit),
        parents: params.parents.clone(),
        include_trashed: params.include_trashed.unwrap_or(false),
        ..Default::default()
    };
    if let Some(filter) = &params.filters {
        opts.filter_pairs = Some(atomic_lib::search::parse_search_filters(filter));
    }

    let q = params.q.as_deref().unwrap_or("");
    let (hits, timings) = atomic_lib::search::query_timed(store, q, &opts)?;
    timer.add("execute_query");
    crate::metrics::search_performed();

    let subjects: Vec<String> = hits.into_iter().map(|h| h.subject.to_string()).collect();
    tracing::debug!(
        "search_query: kv index returned {} subjects for params={:?}",
        subjects.len(),
        params
    );

    let path_and_query = req
        .uri()
        .path_and_query()
        .ok_or("Add a query param")?
        .to_string();
    let subject =
        atomic_lib::Subject::from_raw(&path_and_query, store.get_base_domain().as_deref());

    let mut results_resource = crate::plugins::search::search_endpoint()
        .to_resource(store, &subject.to_string())
        .await?;
    results_resource.set_subject(subject.to_string());

    timer.add("build_endpoint");
    let signed_url = format!("{origin}{path_and_query}");
    let for_agent = get_client_agent(req.headers(), &appstate, &signed_url).await?;
    let resources = store
        .resolve_search_hits(subjects.clone(), for_agent.clone(), limit)
        .await;
    timer.add("get_resources");
    tracing::info!(
        "search_query: after auth filter -> {} resources (was {} subjects)",
        resources.len(),
        subjects.len()
    );

    let filtered_subjects: Vec<String> = resources
        .iter()
        .map(|r| r.get_subject().resolve(&origin))
        .collect();

    results_resource
        .set(
            urls::ENDPOINT_RESULTS.into(),
            filtered_subjects.into(),
            store,
        )
        .await?;

    if timings.incomplete
        && may_read_all(store, params.parents.as_deref().unwrap_or(&[]), &for_agent).await
    {
        results_resource
            .set(urls::SEARCH_INCOMPLETE.into(), true.into(), store)
            .await?;
    }

    let mut result_vec: Vec<Resource> = if params.include.unwrap_or(false) {
        resources
    } else {
        vec![]
    };

    result_vec.push(results_resource);

    let mut builder = HttpResponse::Ok();
    let server_timing = search_server_timing(&timer.header_value(), &timings);
    builder.append_header(("Server-Timing", server_timing));
    builder.content_type("application/ad+json");

    Ok(builder.body(Resource::vec_to_json_ad(&result_vec, Some(&origin))?))
}

/// The `Server-Timing` value of a search: the handler's own steps plus the
/// sub-steps of `execute_query`. Durations only. How many documents matched
/// or were in scope is counted over the whole index, before any rights check,
/// so it is not this caller's to know.
fn search_server_timing(steps: &str, timings: &atomic_lib::search::QueryTimings) -> String {
    let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.0;
    format!(
        "{}, score;dur={:.1}, scope;dur={:.1}, rank;dur={:.1}",
        steps,
        ms(timings.score),
        ms(timings.scope),
        ms(timings.rank),
    )
}

/// Whether everything a search under `parents` looked at is this agent's to
/// read. An incomplete search says that hundreds of documents hold the words,
/// counted before any rights check. Rights only add up along the parent
/// chain, so whoever may read a parent may read what is under it. Without
/// parents the whole server was searched.
async fn may_read_all(store: &Db, parents: &[String], for_agent: &ForAgent) -> bool {
    for parent in parents {
        let Ok(resource) = get_own_resource(store, parent).await else {
            return false;
        };
        if atomic_lib::hierarchy::check_read(store, &resource, for_agent)
            .await
            .is_err()
        {
            return false;
        }
    }
    !parents.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `Server-Timing` reports durations and nothing about the size of the
    /// index or of the result set before rights are applied.
    #[test]
    fn server_timing_carries_durations_only() {
        let timings = atomic_lib::search::QueryTimings {
            score: std::time::Duration::from_millis(3),
            scope: std::time::Duration::from_millis(2),
            rank: std::time::Duration::from_millis(1),
            candidates: 987_654,
            in_scope: 123_456,
            incomplete: true,
        };
        let header = search_server_timing("parse;dur=0.1", &timings);

        assert_eq!(
            header,
            "parse;dur=0.1, score;dur=3.0, scope;dur=2.0, rank;dur=1.0"
        );
        assert!(!header.contains("987654") && !header.contains("123456"));
        assert!(!header.contains("incomplete"));
        assert!(!header.contains("candidates") && !header.contains("desc="));
        for metric in header.split(", ") {
            let (_, value) = metric
                .split_once(";dur=")
                .expect("every metric is a duration");
            value.parse::<f64>().expect("a number of milliseconds");
        }
    }
}
