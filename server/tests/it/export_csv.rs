//! `GET /export?format=csv&subject=` for a signed-in agent. Table subjects are
//! `did:ad:` / `atomic:` identifiers, with no origin, while the browser's
//! session cookie names the server's origin and a signed request names its
//! URL. Checking either against the Table subject refused every signed-in
//! export with "Wrong requested subject in auth token".
//!
//! Run: cargo test -p atomic-server --test it export_csv

use atomic_lib::{client::connected::Client, errors::AtomicResult, urls, Value};
use base64::Engine;

use crate::common::{start_server, wait_for_server};

fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{:02X}", b),
        })
        .collect()
}

/// The `atomic_session` cookie the web app sets: auth values signed for the
/// server's origin.
fn session_cookie(server_url: &str, agent: &atomic_lib::agents::Agent) -> AtomicResult<String> {
    let headers: std::collections::HashMap<String, String> =
        atomic_lib::client::get_authentication_headers(server_url, agent)?
            .into_iter()
            .map(|(k, v)| (k.to_lowercase(), v))
            .collect();
    let values = serde_json::json!({
        "https://atomicdata.dev/properties/auth/agent": headers["x-atomic-agent"],
        "https://atomicdata.dev/properties/auth/requestedSubject": server_url,
        "https://atomicdata.dev/properties/auth/publicKey": headers["x-atomic-public-key"],
        "https://atomicdata.dev/properties/auth/timestamp": headers["x-atomic-timestamp"].parse::<i64>().unwrap(),
        "https://atomicdata.dev/properties/auth/signature": headers["x-atomic-signature"],
    });
    let encoded = base64::engine::general_purpose::STANDARD.encode(values.to_string());
    Ok(format!("atomic_session={encoded}"))
}

#[tokio::test]
async fn a_signed_in_agent_exports_a_table_by_cookie_or_signed_url() -> AtomicResult<()> {
    let port = start_server("export_csv");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{port}");

    let client = Client::new(&server_url).await?;
    let alice = client.new_agent("Alice").await?;
    let drive = client.new_drive(&alice, "Export Drive").await?;

    let mut class = client.new_resource(&drive)?;
    class.set_unsafe(
        urls::IS_A.into(),
        Value::ResourceArray(vec![urls::CLASS.into()]),
    )?;
    class.set_unsafe(urls::SHORTNAME.into(), Value::Slug("measurement".into()))?;
    class.set_unsafe(
        urls::DESCRIPTION.into(),
        Value::Markdown("A measurement".into()),
    )?;
    class.set_unsafe(
        urls::RECOMMENDS.into(),
        Value::ResourceArray(vec![urls::DESCRIPTION.into()]),
    )?;
    let class = class.save_remote(client.store()).await?;

    let mut table = client.new_resource(&drive)?;
    table.set_unsafe(
        urls::IS_A.into(),
        Value::ResourceArray(vec![urls::TABLE.into()]),
    )?;
    table.set_name("Lab experiments")?;
    table.set_unsafe(
        urls::CLASSTYPE_PROP.into(),
        Value::AtomicUrl(class.as_str().into()),
    )?;
    let table = table.save_remote(client.store()).await?;

    let mut row = client.new_resource(&table)?;
    row.set_unsafe(
        urls::IS_A.into(),
        Value::ResourceArray(vec![class.as_str().into()]),
    )?;
    row.set_unsafe(
        urls::DESCRIPTION.into(),
        Value::Markdown("Trial 1 at 22.5".into()),
    )?;
    row.save_remote(client.store()).await?;

    let url = format!(
        "{server_url}/export?format=csv&subject={}&display_refs_as_name=true",
        url_encode(&table)
    );
    let http = reqwest::Client::new();

    let anonymous = http.get(&url).send().await.map_err(|e| e.to_string())?;
    assert_eq!(anonymous.status().as_u16(), 401, "a private table");

    let by_cookie = http
        .get(&url)
        .header("Cookie", session_cookie(&server_url, &alice)?)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = by_cookie.status().as_u16();
    let csv = by_cookie.text().await.unwrap_or_default();
    assert_eq!(status, 200, "the web app's download link: {csv}");
    assert!(csv.starts_with("subject,description"), "{csv}");
    assert!(csv.contains("Trial 1 at 22.5"), "{csv}");

    let mut signed = http.get(&url);
    for (k, v) in atomic_lib::client::get_authentication_headers(&url, &alice)? {
        signed = signed.header(k, v);
    }
    let signed = signed.send().await.map_err(|e| e.to_string())?;
    assert_eq!(
        signed.status().as_u16(),
        200,
        "a request signed for its URL"
    );

    Ok(())
}
