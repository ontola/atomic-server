use crate::{
    appstate::AppState, errors::AtomicServerResult, helpers::get_client_agent_for_signed_url,
};
use actix_web::http::header::{ContentDisposition, DispositionParam, DispositionType};
use actix_web::{web, HttpResponse};
use atomic_lib::export::{CsvExport, CsvExporter};
use serde::Deserialize;

#[serde_with::serde_as]
#[serde_with::skip_serializing_none]
#[derive(Deserialize, Debug)]
pub struct ExportParams {
    pub format: Option<String>,
    pub subject: Option<String>,
    pub display_refs_as_name: Option<bool>,
}

/// Exports a resource in the specified format.
#[tracing::instrument(skip(appstate, req))]
pub async fn handle_export(
    path: Option<web::Path<String>>,
    appstate: web::Data<AppState>,
    params: web::Query<ExportParams>,
    req: actix_web::HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let store = &appstate.store;

    let Some(subject) = params.subject.clone() else {
        return Err("No subject provided".into());
    };

    let Some(format) = params.format.clone() else {
        return Err("No format provided".into());
    };

    // Authenticated against the request URL, as the client signs it. The
    // session cookie names this server's origin, which an `atomic:` Table
    // subject has none of, so checking it against the subject refused every
    // signed-in export of such a Table ("Wrong requested subject").
    let for_agent = get_client_agent_for_signed_url(&req, &appstate).await?;
    let display_refs_as_name = params.display_refs_as_name.unwrap_or(false);

    match format.as_str() {
        "csv" => {
            let exporter = CsvExporter {
                store,
                agent: &for_agent,
                display_refs_as_name,
            };

            let CsvExport { name, csv } =
                exporter.resource_to_csv(&subject.as_str().into()).await?;
            let filename = format!(
                "{}.csv",
                sanitize_filename::sanitize(name).replace(' ', "-")
            );
            Ok(HttpResponse::Ok()
                .content_type("text/csv")
                .insert_header((
                    actix_web::http::header::CONTENT_DISPOSITION,
                    ContentDisposition {
                        disposition: DispositionType::Attachment,
                        parameters: vec![DispositionParam::Filename(filename)],
                    },
                ))
                .body(csv))
        }
        _ => Err(format!("Unsupported format: {}", format).into()),
    }
}

#[cfg(test)]
mod tests {
    use atomic_lib::export::rfc3339_from_millis;

    /// The exporter moved to `atomic_lib`, which has no `chrono`; its own
    /// formatter must write timestamps exactly as `chrono` did here.
    #[test]
    fn timestamps_match_chrono() {
        for ms in [
            0,
            1,
            999,
            1_000,
            1_679_315_696_789,
            951_782_400_000,
            4_102_444_799_999,
        ] {
            let chrono = chrono::DateTime::from_timestamp_millis(ms)
                .unwrap()
                .to_rfc3339();
            assert_eq!(rfc3339_from_millis(ms), Some(chrono), "{ms}");
        }
    }
}
