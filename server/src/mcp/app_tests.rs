use actix_web::{http::Method, test, web::Data, App as ActixApp};
use atomic_lib::{agents::Agent, db::app_agent::AppAgentKey, urls, Storelike, Value};
use serde_json::{json, Value as Json};

use super::*;
use crate::{
    handlers::app_endpoints_test::{body_of, signed_as},
    mcp::sh::tests::{self, grant, host_only, sh, shared_drive},
    plugins::test_fixture::genesis,
};

const VIEW: &str = "export function view({ root }) { root.textContent = \"hi\"; }";
const CREATE: &str = "app create --name 'Baby 2 log' --emoji 🍼 --row Measurement/Measurements";

/// With the plugin runtime ready. It is compiled once per process, which on a
/// busy machine takes longer than a script may, and every test may have a
/// process of its own.
async fn appstate() -> AppState {
    #[cfg(feature = "wasm-plugins")]
    tokio::task::spawn_blocking(crate::plugins::js_runtime::embedded_runtime)
        .await
        .unwrap()
        .unwrap();
    tests::appstate().await
}

/// A drive as a person has it: with a default ontology.
async fn drive(appstate: &AppState, agent: &str, write: bool) -> String {
    let drive = shared_drive(appstate, agent, write).await;
    let ontology = genesis(
        &appstate.store,
        vec![
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::ONTOLOGY.into()]),
            ),
            (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
            (urls::SHORTNAME, Value::Slug("mine".into())),
            (urls::DESCRIPTION, Value::Markdown("Mine".into())),
        ],
    )
    .await;
    let mut resource = resource(appstate, &drive).await;
    resource
        .set_unsafe(
            urls::DEFAULT_ONTOLOGY.into(),
            Value::AtomicUrl(ontology.as_str().into()),
        )
        .unwrap();
    resource.save(&appstate.store).await.unwrap();
    drive
}

async fn resource(appstate: &AppState, subject: &str) -> atomic_lib::Resource {
    appstate.store.get_resource(&subject.into()).await.unwrap()
}

fn list(resource: &atomic_lib::Resource, property: &str) -> Vec<String> {
    resource
        .get(property)
        .map(|v| v.to_subjects(None).unwrap())
        .unwrap_or_default()
}

async fn ok(appstate: &AppState, grant: &Grant, script: &str) -> String {
    let ran = sh(appstate, grant, script).await;
    assert_eq!(ran.exit_code, 0, "{script}: {}", ran.output);
    ran.stdout
}

async fn refused(appstate: &AppState, grant: &Grant, script: &str) -> String {
    let ran = sh(appstate, grant, script).await;
    assert_ne!(ran.exit_code, 0, "{script}: {}", ran.output);
    ran.stderr
}

/// Creates an app and returns what the command said.
async fn create(appstate: &AppState, grant: &Grant, more: &str, source: &str) -> Json {
    let script = format!("{CREATE} {more} <<'EOF'\n{source}\nEOF");
    serde_json::from_str(&ok(appstate, grant, &script).await).unwrap()
}

/// What a listing prints for an app is what the `app` commands take.
#[actix_rt::test]
async fn the_short_ref_of_a_listing_names_an_app() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let made = create(&appstate, &grant, "", VIEW).await;
    let short = ok(&appstate, &grant, "query --class app | jq -r '.[\"@id\"]'").await;
    let short = short.trim();
    assert!(short.len() < 30, "{short}");
    assert!(made["app"].as_str().unwrap().starts_with(short));
    assert_eq!(
        ok(&appstate, &grant, &format!("app source {short}"))
            .await
            .trim(),
        VIEW
    );
    ok(&appstate, &grant, &format!("app check {short}")).await;
    assert!(refused(&appstate, &grant, "app source atomic:nosuchapp1")
        .await
        .contains("was not found"));
}

/// The drive has its terms already, so the app itself is the first commit.
#[actix_rt::test]
async fn no_app_is_made_or_changed_in_a_drive_that_is_not_hosted_here() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let stale = drive(&appstate, &grant.agent, true).await;
    let made = create(&appstate, &grant, "", VIEW).await;
    let hosted = drive(&appstate, &grant.agent, true).await;
    host_only(&appstate, &[&hosted]);

    let app = made["app"].as_str().unwrap();
    for script in [
        format!("{CREATE} --drive {stale} <<< '{VIEW}'"),
        format!("app update {app} <<< '{VIEW}//'"),
    ] {
        let error = refused(&appstate, &grant, &script).await;
        assert!(error.contains("does not host this drive"), "{error}");
    }
    let apps = ok(
        &appstate,
        &grant,
        &format!("query --class app --drive {stale}"),
    )
    .await;
    assert_eq!(apps.lines().count(), 1, "{apps}");
}

/// An app takes several commits. One that is refused halfway is named, so
/// that trying again does not leave a second one.
#[actix_rt::test]
async fn an_app_that_is_not_finished_is_named() {
    let mut appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    create(&appstate, &grant, "", VIEW).await;
    appstate.write_rate_limiter =
        std::sync::Arc::new(crate::rate_limit::WriteRateLimiter::new(3, 0));

    let error = refused(&appstate, &grant, &format!("{CREATE} <<< '{VIEW}'")).await;
    let app = error
        .split("Destroy it (destroy ")
        .nth(1)
        .and_then(|rest| rest.split(')').next())
        .unwrap_or_else(|| panic!("{error}"));
    resource(&appstate, app).await;
}

/// `app create` against the list `createApp` in `plugin-app.ts` is held to
/// (`plugin-app.test.ts` writes it).
#[actix_rt::test]
async fn an_app_is_made_of_the_same_resources_as_in_the_browser() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let drive = drive(&appstate, &grant.agent, true).await;
    let script = format!("printf '%s' '{VIEW}' | {CREATE} --description 'Weights and lengths'");
    is_made_as_in_the_browser(&appstate, &grant, &drive, &script, false).await;
}

/// The same without a source: an app that says it is being built.
#[actix_rt::test]
async fn an_app_without_a_source_is_being_built_until_a_check_passes() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let drive = drive(&appstate, &grant.agent, true).await;
    let script = format!("{CREATE} --description 'Weights and lengths'");
    is_made_as_in_the_browser(&appstate, &grant, &drive, &script, true).await;

    let made: Json = serde_json::from_str(&ok(&appstate, &grant, CREATE).await).unwrap();
    assert!(made["check"].is_null(), "{made}");
    assert!(
        made["next"].as_str().unwrap().contains("app update"),
        "{made}"
    );
    let app = made["app"].as_str().unwrap();
    let terms = drive_terms(&appstate.store, &drive).await.unwrap();
    let property = terms.property("building-since").unwrap();
    let since = async || {
        resource(&appstate, app)
            .await
            .get(property)
            .ok()
            .map(|value| value.to_string().parse::<i64>().unwrap())
    };
    let update = async |source: &str| {
        let script = format!("app update {app} <<'EOF'\n{source}\nEOF");
        serde_json::from_str::<Json>(&ok(&appstate, &grant, &script).await).unwrap()
    };

    let first = since().await.unwrap();
    let broken = update("export function view() { nope(); }").await;
    assert_eq!(broken["check"]["verdict"], "broken");
    assert!(since().await.unwrap() > first);
    assert_eq!(update(VIEW).await["check"]["verdict"], "ok");
    assert_eq!(since().await, None);
    // Finished: a later mistake does not close it for who uses it.
    let broken = update("export function view() { nope(); }").await;
    assert_eq!(broken["check"]["verdict"], "broken");
    assert_eq!(since().await, None);
}

async fn is_made_as_in_the_browser(
    appstate: &AppState,
    grant: &Grant,
    drive: &str,
    script: &str,
    building: bool,
) {
    let (appstate, grant, drive) = (appstate.clone(), grant, drive.to_string());
    let made: Json = serde_json::from_str(&ok(&appstate, grant, script).await).unwrap();
    if !building {
        assert_eq!(made["check"]["verdict"], "ok", "{made}");
    }

    let text = |key: &str| made[key].as_str().unwrap().to_string();
    let terms = drive_terms(&appstate.store, &drive).await.unwrap();
    let app = resource(&appstate, &text("app")).await;
    let drive_resource = resource(&appstate, &drive).await;
    let identities = drive_resource
        .get(terms.property("app-identities").unwrap())
        .unwrap()
        .to_string();
    let roles = [
        ("drive", drive.clone()),
        ("app", text("app")),
        (
            "ontology",
            app.get(urls::DEFAULT_ONTOLOGY).unwrap().to_string(),
        ),
        ("entrypoint", text("entrypoint")),
        ("rowClass", text("rowClass")),
        ("table", text("table")),
        ("identities", identities),
        ("agent", text("agent")),
    ];
    let named = |subject: &str| {
        roles
            .iter()
            .find(|(_, s)| s == subject)
            .map(|(role, _)| format!("{{{role}}}"))
            .or_else(|| {
                terms
                    .properties
                    .iter()
                    .chain(&terms.classes)
                    .find(|(_, s)| *s == subject)
                    .map(|(shortname, _)| format!("{{term {shortname}}}"))
            })
            .unwrap_or_else(|| subject.to_string())
    };
    // One subject and a list of one are the same value here.
    let shape = |value: &Json| match value {
        Json::Array(items) => Json::Array(
            items
                .iter()
                .map(|item| json!(named(item.as_str().unwrap())))
                .collect(),
        ),
        Json::String(one) => json!(named(one)),
        other => other.clone(),
    };
    let single = |value: Json| match value {
        Json::String(one) => json!([one]),
        other => other,
    };

    let mut expected: Json =
        serde_json::from_str(include_str!("../../../lib/tests/fixtures/app-create.json")).unwrap();
    if building {
        let differs = expected["withoutSource"].take();
        for (role, props) in differs.as_object().unwrap() {
            for (property, value) in props.as_object().unwrap() {
                expected[role][property] = value.clone();
            }
        }
    }
    // What the server adds to anything it stores, and the key itself.
    const EVERY: [&str; 8] = [
        urls::CREATED_AT,
        urls::CREATED_BY,
        urls::DRIVE_PROP,
        urls::GENESIS,
        urls::LAST_COMMIT,
        urls::LORO_UPDATE,
        urls::PUBLIC_KEY,
        "@id",
    ];
    for (role, subject) in &roles[1..] {
        let stored = resource(&appstate, subject).await;
        let json: Json = serde_json::from_str(&stored.to_json_ad(None).unwrap()).unwrap();
        let mut found = Map::new();
        for (property, value) in json.as_object().unwrap() {
            if EVERY.contains(&property.as_str()) {
                continue;
            }
            let mut value = shape(value);
            // The one who signed a resource may write it: in the browser that
            // is the person, here the connection.
            if property == urls::WRITE {
                value
                    .as_array_mut()
                    .unwrap()
                    .retain(|agent| *agent != json!(grant.agent));
                if value == json!([]) {
                    continue;
                }
            }
            if named(property) == "{term building-since}" {
                assert!(value.is_i64(), "{value}");
                value = json!("{now}");
            }
            found.insert(named(property), single(value));
        }
        let mut wanted = expected[role].as_object().unwrap().clone();
        for value in wanted.values_mut() {
            *value = single(value.take());
        }
        assert_eq!(json!(found), json!(wanted), "{role}");
    }

    // The app's key is held by this node, and opens as that agent.
    let key = AppAgentKey::new(&drive, &text("app"));
    let signs_as = appstate
        .store
        .with_app_agent(&key, |agent| agent.subject.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(signs_as, text("agent"));

    // A second app shares the terms and the folder of the first.
    let second = create(&appstate, grant, "", VIEW).await;
    let again = drive_terms(&appstate.store, &drive).await.unwrap();
    assert_eq!(again.properties, terms.properties);
    assert_eq!(again.classes, terms.classes);
    let agent = resource(&appstate, second["agent"].as_str().unwrap()).await;
    assert_eq!(
        named(&agent.get(urls::PARENT).unwrap().to_string()),
        "{identities}"
    );
    assert_ne!(second["agent"], made["agent"]);
}

#[actix_rt::test]
async fn fields_become_columns_and_the_source_round_trips() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    // Reads its columns by name while opening, as the guide says.
    let source = "export async function view({ root, store }) {\n  const { rowClass } = await store.getData();\n  const columns = await store.getColumns(rowClass);\n  if (!columns.weight || !columns.mood) throw new Error('no columns');\n  root.append(document.createElement('h1'));\n}";
    let fields = r#"--fields '{"weight": {"type": "number", "description": "In kg"}, "taken-on": {"type": "string", "format": "date"}, "mood": {"enum": ["good", "bad"]}, "name": {"type": "string"}}'"#;
    let made = create(&appstate, &grant, fields, source).await;
    assert_eq!(made["check"]["verdict"], "ok", "{made}");
    let class = resource(&appstate, made["rowClass"].as_str().unwrap()).await;
    let columns = made["columns"].as_object().unwrap();
    assert_eq!(columns.len(), 3, "{made}");
    assert_eq!(
        list(&class, urls::RECOMMENDS),
        [
            urls::NAME,
            columns["weight"].as_str().unwrap(),
            columns["taken-on"].as_str().unwrap(),
            columns["mood"].as_str().unwrap(),
        ]
    );
    // A row takes them.
    let app = made["app"].as_str().unwrap();
    let row = ok(
        &appstate,
        &grant,
        &format!(
            "create --class {} --parent {} name=One weight=3.4 taken-on=2026-12-24 | jq -r '.[\"@id\"]' | xargs cat | jq -r .weight",
            made["rowClass"].as_str().unwrap(),
            made["table"].as_str().unwrap()
        ),
    )
    .await;
    assert_eq!(row, "3.4\n");

    // Out, changed, and in again: rows, fields and rights stay.
    let out = ok(&appstate, &grant, &format!("app source {app}")).await;
    assert_eq!(out.trim_end(), source);
    let before = resource(&appstate, app).await;
    let updated = ok(
        &appstate,
        &grant,
        &format!(
            "app source {app} | sed 's/h1/h2/' > view.js; app update {app} --name Log < view.js"
        ),
    )
    .await;
    let updated: Json = serde_json::from_str(&updated).unwrap();
    assert_eq!(updated["updated"], json!(["source", "name"]));
    assert_eq!(updated["check"]["verdict"], "ok", "{updated}");
    let out = ok(&appstate, &grant, &format!("app source {app}")).await;
    assert_eq!(out.trim_end(), source.replace("h1", "h2"));
    let after = resource(&appstate, app).await;
    assert_eq!(after.get(urls::NAME).unwrap().to_string(), "Log");
    for property in [urls::READ, urls::WRITE] {
        assert_eq!(list(&after, property), list(&before, property));
    }

    let url = ok(&appstate, &grant, &format!("app open {app}")).await;
    assert_eq!(
        url,
        format!(
            "http://localhost/app/show?subject={}\n",
            urlencoding::encode(app)
        )
    );

    // A source as large as a bundled app, at once and in parts.
    let line = format!("// {}\n", "x".repeat(996));
    let large = format!("{}{VIEW}", line.repeat(180));
    let size = "wc -c | tr -d ' '";
    let at_once = ok(
        &appstate,
        &grant,
        &format!("app update {app} <<'EOF' >/dev/null\n{large}\nEOF\napp source {app} | {size}"),
    )
    .await;
    assert_eq!(at_once.trim(), (large.len() + 1).to_string());
    ok(
        &appstate,
        &grant,
        &format!("cat > big.js <<'EOF'\n{}EOF", line.repeat(200)),
    )
    .await;
    let parts = ok(
        &appstate,
        &grant,
        &format!(
            "cat >> big.js <<'EOF'\n{}{VIEW}\nEOF\napp update {app} < big.js | jq -r .check.verdict; app source {app} | {size}",
            line.repeat(200)
        ),
    )
    .await;
    assert_eq!(parts, format!("ok\n{}\n", 400 * 1000 + VIEW.len() + 1));
}

#[actix_rt::test]
async fn a_check_tells_broken_from_unknown() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let check = async |source: &str| {
        let ran = sh(
            &appstate,
            &grant,
            &format!("app check <<'EOF'\n{source}\nEOF"),
        )
        .await;
        let verdict: Json = serde_json::from_str(&ran.stdout).unwrap_or_else(|e| {
            panic!("{e}: {}", ran.output);
        });
        assert!(
            verdict["note"]
                .as_str()
                .unwrap()
                .contains("not a real browser"),
            "{verdict}"
        );
        let broken = matches!(verdict["verdict"].as_str(), Some("broken" | "blank"));
        assert_eq!(ran.exit_code, i32::from(broken), "{verdict}");
        verdict
    };

    assert_eq!(check(VIEW).await["verdict"], "ok");
    for (source, message, line) in [
        // Syntax.
        ("\nexport function view({ root }) { root.append(; }", "SyntaxError", Some(2)),
        ("export const app = 1;", "exports no view()", None),
        // The author's own mistakes, also after an await.
        (
            "export async function view({ root, store }) {\n  await store.getApp();\n  refresh();\n}",
            "refresh is not defined",
            Some(3),
        ),
        (
            "export function view({ root }) {\n  const rows = undefined;\n  root.append(rows.length);\n}",
            "TypeError",
            Some(3),
        ),
        (
            "export function view({ root }) {\n  root.textContent = 'hi';\n  setTimeout(() => {\n    nope();\n  });\n}",
            "nope is not defined",
            Some(4),
        ),
    ] {
        let verdict = check(source).await;
        assert_eq!(verdict["verdict"], "broken", "{source}: {verdict}");
        assert!(
            verdict["message"].as_str().unwrap().contains(message),
            "{verdict}"
        );
        assert_eq!(verdict["line"].as_u64(), line, "{verdict}");
    }
    // What the stand-in lacks says nothing about the app.
    for source in [
        "export function view({ root }) { const c = document.createElement('canvas'); root.append(c); c.getContext('2d').fillRect(0, 0, 1, 1); }",
        "export function view({ root }) { new ResizeObserver(() => {}).observe(root); }",
        "export function view({ root }) { root.append('x'); if (root.clientWidth === 0) throw new Error('too small'); }",
        "export async function view({ root, store }) { root.append((await store.getResource('did:ad:x')).title); }",
        "export function view() { while (true) {} }",
        "export async function view() { await new Promise(() => {}); }",
    ] {
        let verdict = check(source).await;
        assert_eq!(verdict["verdict"], "could not tell", "{source}: {verdict}");
    }
    assert_eq!(check("export function view() {}").await["verdict"], "blank");

    // Saved all the same, and said so.
    let made = create(&appstate, &grant, "", "export function view() { nope(); }").await;
    assert_eq!(made["check"]["verdict"], "broken");
    assert!(made["next"].as_str().unwrap().contains("does not work"));
    let app = made["app"].as_str().unwrap();
    let ran = sh(&appstate, &grant, &format!("app check {app}")).await;
    assert_eq!(ran.exit_code, 1, "{}", ran.output);
}

/// An app that finds its second table as the guide says always failed the
/// check. Now it can also save and read back; what is there for real it cannot.
#[actix_rt::test]
async fn a_check_knows_the_tables_of_the_app_and_not_what_is_in_them() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let drive = drive(&appstate, &grant.agent, true).await;
    let fields = r#"--fields '{"notatie": {"type": "string"}, "uitslag": {"enum": ["Gewonnen"]}}'"#;
    let made = create(&appstate, &grant, fields, VIEW).await;
    let elsewhere = create(&appstate, &grant, fields, VIEW).await;
    let of = |made: &Json, key: &str| made[key].as_str().unwrap().to_string();
    let (app, table, row_class) = (of(&made, "app"), of(&made, "table"), of(&made, "rowClass"));
    let foreign = json!({"table": of(&elsewhere, "table"), "rowClass": of(&elsewhere, "rowClass")});

    let games = genesis(
        &appstate.store,
        vec![
            (urls::IS_A, Value::ResourceArray(vec![urls::TABLE.into()])),
            (urls::PARENT, Value::AtomicUrl(app.as_str().into())),
            (urls::NAME, Value::String("Partijen".into())),
            (
                urls::CLASSTYPE_PROP,
                Value::AtomicUrl(row_class.as_str().into()),
            ),
        ],
    )
    .await;
    let terms = drive_terms(&appstate.store, &drive).await.unwrap();
    let mut changed = resource(&appstate, &app).await;
    changed
        .set_unsafe(
            terms.property("plugin-schemas").unwrap().into(),
            Value::Json(json!({"tables": {
                "zetten": {"table": table, "rowClass": row_class},
                "partijen": {"table": games, "rowClass": row_class},
                "ander": foreign,
            }})),
        )
        .unwrap();
    changed.save(&appstate.store).await.unwrap();
    let row = ok(
        &appstate,
        &grant,
        &format!("create --class {row_class} --parent {table} name=Echt | jq -r '.[\"@id\"]'"),
    )
    .await;
    let row = row.trim();
    let foreign_class = of(&elsewhere, "rowClass");

    let check = async |source: &str| -> Json {
        let script = format!("app check {app} <<'EOF'\n{source}\nEOF");
        serde_json::from_str(&sh(&appstate, &grant, &script).await.stdout).unwrap()
    };
    let verdict = check(&format!(
        "export async function view({{ root, store }}) {{
  const games = (await store.getData()).tables['partijen'];
  const columns = await store.getColumns(games.rowClass);
  const add = notatie => store.newResource({{ parent: games.table, isA: [games.rowClass], propVals: {{ [columns.notatie]: notatie }} }});
  if ((await store.getRows((await store.getData()).tables['zetten'])).length) throw new Error('sees rows');
  await add('e4');
  const [row] = await store.getRows(games);
  if (row.get(columns.notatie) !== 'e4') throw new Error('lost');
  await row.destroy();
  for (const subject of ['{row}', '{foreign_class}', '{drive}']) {{
    const [found] = await store.getMany([subject]);
    if (!found.error) throw new Error('reached ' + subject);
  }}
  root.append('x');
}}"
    ))
    .await;
    assert_eq!(verdict["verdict"], "ok", "{verdict}");
    // The row that was there is there, and no other.
    let rows = ok(
        &appstate,
        &grant,
        &format!("query --class {row_class} --parent {games}"),
    )
    .await;
    assert_eq!(rows.trim(), "", "{rows}");

    // A mistake about its own tables is the app's; one after a question the
    // check has no answer to need not be.
    let verdict = check(
        "export async function view({ store }) { (await store.getData()).tables['zet'].table; }",
    )
    .await;
    assert_eq!(verdict["verdict"], "broken", "{verdict}");
    let verdict = check(&format!(
        "export async function view({{ store }}) {{ const [row] = await store.getMany(['{row}']); row.get('x').length; }}"
    ))
    .await;
    assert_eq!(verdict["verdict"], "could not tell", "{verdict}");
}

#[actix_rt::test]
async fn a_check_opens_an_app_with_rows_in_it_too() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let made = create(&appstate, &grant, "", VIEW).await;
    let app = made["app"].as_str().unwrap();
    let check = async |then: &str| -> Json {
        let script = format!(
            "app check {app} <<'EOF'
export async function view({{ root, store }}) {{
  const data = await store.getData();
  if (!data.columns || Object.values(data.tables)[0].table !== data.table) throw new Error('no columns');
  root.append('Rounds');
  for (const row of await store.getRows(data)) {{ {then} }}
}}
EOF"
        );
        serde_json::from_str(&sh(&appstate, &grant, &script).await.stdout).unwrap()
    };

    let verdict = check("data.nothing.Tafel;").await;
    assert_eq!(verdict["verdict"], "ok", "{verdict}");
    let said = verdict["withRows"].as_str().unwrap();
    assert!(
        said.starts_with("With rows in its tables the app does NOT work: "),
        "{said}"
    );
    assert!(said.contains("(line 5)"), "{said}");
    // An app that keeps JSON or a date in a column never wrote "Example 1" there.
    for fine in [
        "root.append(row.title);",
        "JSON.parse(row.title);",
        "new Date(row.title).toISOString();",
        "new Intl.DateTimeFormat().format(new Date(row.title));",
        "if (row.title) throw new Error('This value is not allowed');",
    ] {
        let verdict = check(fine).await;
        assert_eq!(verdict["verdict"], "ok", "{verdict}");
        assert!(verdict["withRows"].is_null(), "{verdict}");
    }
    // A column that is not there is not made up. An app may ask whether it is.
    for (read, wants) in [
        ("row.get(data.columns.Seats)", "broken"),
        ("row.text(data.columns.Seats)", "broken"),
        ("data.columns.Seats && row.get(data.columns.Seats)", "ok"),
    ] {
        let verdict = check(&format!("root.append({read});")).await;
        assert_eq!(verdict["verdict"], wants, "{verdict}");
        let message = verdict["message"].as_str().unwrap_or_default();
        assert_eq!(
            message.contains("There is no column \"Seats\" in columns, which has: "),
            wants == "broken",
            "{verdict}"
        );
    }

    let report = try_source(
        &appstate,
        &grant,
        app,
        "export async function view({ root, store }) {
  const rows = await store.getRows(await store.getData());
  root.innerHTML = `<button>Done</button><p>History (${rows.length})</p>`;
}",
        json!([{"press": "Done"}, {"reopen": true}, {"see": "History (1)"}]),
    )
    .await;
    assert_eq!(report["tried"], "failed", "{report:#}");
    assert!(
        report["savedNothing"]
            .as_str()
            .unwrap()
            .contains("no create, set or delete was called"),
        "{report:#}"
    );
}

/// An app as a model writes one: it adds rows with a form, and counts.
const LOG: &str = r#"export async function view({ root, store }) {
  const { table, rowClass } = await store.getData();
  const columns = await store.getColumns(rowClass);
  let count = 0;
  root.innerHTML = `<style>.away { display: none } .dialog { display: flex }</style>
    <button id="plus">Plus</button><p id="count">0 times</p><button disabled>Later</button>
    <form><label>Name <input name="name" required></label><button>Save</button></form>
    <ul></ul><input placeholder="Search"><p id="found"></p>
    <p class="away">In the drawer</p><p hidden>By attribute</p><p style="visibility: hidden">By style</p>`;
  const $ = selector => root.querySelector(selector);
  $('#plus').onclick = () => { $('#count').textContent = `${++count} times`; };
  $('[placeholder]').addEventListener('keydown', event => {
    if (event.key === 'Enter') $('#found').textContent = `Nothing like ${event.target.value}`;
  });
  const draw = async () => {
    const rows = await store.getRows({ table, rowClass });
    $('ul').replaceChildren(...rows.map(row =>
      Object.assign(document.createElement('li'), { textContent: row.title })));
  };
  $('form').addEventListener('submit', async event => {
    event.preventDefault();
    const name = new FormData(event.target).get('name');
    await store.newResource({ parent: table, isA: [rowClass], propVals: { [columns.name]: name } });
    event.target.reset();
    await store.ui.toast('Saved it');
    await draw();
  });
  await draw();
}"#;

/// The ready-made parts of an app (`store.ui.list`, `store.ui.form`) in a page
/// without a browser: the form of the host is drawn in it, and saves.
#[actix_rt::test]
async fn a_ready_made_list_is_used_as_a_person_does() {
    const BOOK: &str =
        "export async function view({ root, store }) { await store.ui.list({ root }); }";
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let fields = r#"--fields '{"soort": {"enum": ["Soep", "Taart"]}, "aantal": {"type": "integer"}, "gemaakt": {"type": "string", "format": "date"}, "lekker": {"type": "boolean"}}'"#;
    let made = create(&appstate, &grant, fields, BOOK).await;
    assert_eq!(made["check"]["verdict"], "ok", "{made}");
    let app = made["app"].as_str().unwrap();

    let add = json!([
        {"press": "Add Measurement"}, {"see": "New Measurement"}, {"type": "Oma", "into": "Name"},
        {"type": "Taart", "into": "Soort"}, {"type": "3", "into": "Aantal"},
        {"press": "Lekker"}, {"press": "Save"}, {"see": "Oma"}, {"see": "Taart"},
    ]);
    let report = try_source(&appstate, &grant, app, BOOK, add.clone()).await;
    assert_eq!(report["tried"], "ok", "{report:#}");
    assert_eq!(
        report["saved"]["Measurements"]["values"],
        json!([{"name": "Oma", "soort": "Taart", "aantal": 3, "lekker": true}])
    );
    // The list has buttons for all of it, so there is nothing to build.
    assert!(report["notSeen"].is_null(), "{report:#}");
    assert!(report["seen"].is_null(), "{report:#}");

    // An app that shows and saves one of the texts a column has.
    let own = "export async function view({ root, store }) {
  const { table, rowClass, columns, options } = await store.getData();
  const kind = options.soort[1];
  await store.newResource({ parent: table, isA: [rowClass], propVals: { [columns.soort]: 'Soep' } });
  const [row] = await store.getRows({ table, rowClass });
  root.innerHTML = '<p></p><button>Swap</button>';
  const [text, button] = root.children;
  const draw = () => { text.textContent = `${row.title}: ${row.text(columns.soort)}`; };
  button.onclick = async () => { row.set(columns.soort, kind.subject); await row.save(); draw(); };
  draw();
}";
    let steps = json!([
        {"see": "Measurement: Soep"}, {}, {"click": "Swap"}, {"see": "Measurement: Taart"},
    ]);
    let report = try_source(&appstate, &grant, app, own, steps).await;
    assert_eq!(report["tried"], "ok", "{report:#}");
    assert!(step(&report, 1).contains("it was skipped"), "{report:#}");
    assert_eq!(step(&report, 2), "3. press \"Swap\": done");
    assert!(report["showsId"].is_null(), "{report:#}");
    let report = try_source(
        &appstate,
        &grant,
        app,
        &own.replace("row.text(columns.soort)", "row.subject"),
        json!([{"press": "Swap"}]),
    )
    .await;
    assert_eq!(report["tried"], "failed", "{report:#}");
    assert!(
        report["showsId"]
            .as_str()
            .unwrap()
            .contains("row.text(column)"),
        "{report:#}"
    );

    // A write that was refused is said, also when the app keeps it to itself.
    let quiet = "export async function view({ root, store }) {
  const { table, rowClass, columns } = await store.getData();
  root.innerHTML = '<select aria-label=\"Kind\"><option>None</option><option>Soup</option></select><button>Done</button>';
  root.querySelector('button').onclick = async () => {
    try { await store.newResource({ parent: table, isA: [rowClass], propVals: { [columns.aantal.property]: 3, [columns.Kleur]: 'rood' } }); } catch {}
  };
}";
    let steps = json!([{"select": "Soup"}, {"press": "Done"}]);
    let report = try_source(&appstate, &grant, app, quiet, steps).await;
    assert_eq!(report["tried"], "failed", "{report:#}");
    assert!(
        report["steps"].to_string().contains(
            "Atomic REFUSED a write, and the app caught the error: \\\"undefined\\\" is not a property. There is no column \\\"Kleur\\\""
        ),
        "{report:#}"
    );
    assert!(
        report["note"]
            .as_str()
            .unwrap()
            .contains("there is nothing to clean up"),
        "{report:#}"
    );

    // Editing starts from what the row has, and Cancel changes nothing.
    let mut steps = add.as_array().unwrap().clone();
    steps.extend(
        json!([
            {"press": "Edit Oma"}, {"see": "Edit Oma"}, {"type": "Opa", "into": "Name"}, {"press": "Cancel"}, {"see": "Oma"},
            {"press": "Edit Oma"}, {"type": "Tante", "into": "Name"}, {"press": "Save"}, {"see": "Tante"}, {"see": "Taart"},
            {"reopen": true}, {"see": "Tante"},
            {"press": "Add Measurement"}, {"type": "Neef", "into": "Name"}, {"press": "Save"}, {"see": "Neef"},
            {"press": "Delete Tante"}, {"press": "Delete Neef"}, {"see": "Nothing here yet."},
        ])
        .as_array()
        .unwrap()
        .clone(),
    );
    let report = try_source(&appstate, &grant, app, BOOK, Json::Array(steps)).await;
    assert_eq!(report["tried"], "ok", "{report:#}");
    assert_eq!(report["saved"]["Measurements"], "no rows");
    assert!(report["notSeen"].is_null(), "{report:#}");

    // How a browser writes a date is not known here.
    let dated = json!([
        {"press": "Add Measurement"}, {"type": "Oma", "into": "Name"},
        {"type": "2026-12-26", "into": "Gemaakt"}, {"press": "Save"}, {"see": "Dec 26, 2026"},
    ]);
    let report = try_source(&appstate, &grant, app, BOOK, dated).await;
    assert_eq!(report["tried"], "unknown", "{report:#}");

    // While it only opens, a form is filled in with an example.
    let verdict = |source: String| {
        let (appstate, grant) = (&appstate, &grant);
        async move {
            let script = format!("app check {app} <<'EOF'\n{source}\nEOF");
            serde_json::from_str::<Json>(&sh(appstate, grant, &script).await.stdout).unwrap()
        }
    };
    let filled = "export async function view({ root, store }) {
  const { table, rowClass } = await store.getData();
  const added = await store.ui.form({ class: rowClass, parent: table });
  const [row] = await store.getRows({ table, rowClass });
  if (row.subject !== added || row.title !== 'Example 1') throw new Error(`lost: ${row.title}`);
  await store.ui.list({ root });
}";
    let found = verdict(filled.into()).await;
    assert_eq!(found["verdict"], "ok", "{found}");

    // What this check does not have is not a fault of the app.
    for source in [
        "export async function view({ root, store }) { await store.ui.form({ subject: 'did:ad:x' }); root.append('x'); await store.ui.list({ root, table: 'did:ad:x' }); }",
        "export async function view({ root, store }) { await store.ui.list({ root, table: 'did:ad:x' }); }",
    ] {
        let found = verdict(source.into()).await;
        assert_eq!(found["verdict"], "could not tell", "{source}: {found}");
    }
}

/// `app try` of a source that is not saved, or not yet in `app`. Holds the
/// exit code to the report.
async fn try_source(
    appstate: &AppState,
    grant: &Grant,
    app: &str,
    source: &str,
    steps: Json,
) -> Json {
    let script = format!("app try {app} '{steps}' <<'EOF'\n{source}\nEOF");
    let ran = sh(appstate, grant, &script).await;
    let report: Json = serde_json::from_str(&ran.stdout)
        .unwrap_or_else(|e| panic!("{steps}: {e}: {}", ran.output));
    let failed = report["tried"] == "failed";
    assert_eq!(ran.exit_code, i32::from(failed), "{report}");
    report
}

fn step(report: &Json, at: usize) -> &str {
    report["steps"][at]
        .as_str()
        .unwrap_or_else(|| panic!("no step {at}: {report:#}"))
}

#[actix_rt::test]
async fn an_app_is_used_as_a_person_does() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let made = create(&appstate, &grant, "", LOG).await;
    assert_eq!(made["check"]["verdict"], "ok", "{made}");
    let app = made["app"].as_str().unwrap();
    let steps = json!([
        {"press": "Plus"}, {"press": "Plus"}, {"see": "2 times"},
        {"type": "Oma", "into": "Name"}, {"press": "Save"}, {"see": "oma"}, {"see": "Saved it"},
        {"type": "Opa", "into": "Search", "key": "Enter"}, {"see": "Nothing like Opa"},
        {"reopen": true}, {"see": "Oma"}, {"see": "0 times"},
    ]);
    // Steps as an argument or on stdin.
    let given = ok(&appstate, &grant, &format!("app try {app} '{steps}'")).await;
    let piped = ok(&appstate, &grant, &format!("app try {app} <<< '{steps}'")).await;
    assert_eq!(given, piped);
    let report: Json = serde_json::from_str(&given).unwrap();
    assert_eq!(report["tried"], "ok", "{report:#}");
    assert_eq!(step(&report, 0), "1. press \"Plus\": done");
    assert_eq!(step(&report, 2), "3. see \"2 times\": there");
    assert_eq!(step(&report, 5), "   the app told the person: Saved it");
    assert_eq!(
        step(&report, 7),
        "7. see \"Saved it\": there, in a message to the person"
    );
    assert_eq!(
        report["saved"],
        json!({"Measurements": {"rows": 1, "values": [{"name": "Oma"}]}})
    );
    assert!(report["couldNotTell"].is_null(), "{report:#}");

    // Nothing of it reached the drive.
    let class = made["rowClass"].as_str().unwrap();
    let rows = ok(&appstate, &grant, &format!("query --class {class}")).await;
    assert_eq!(rows.trim(), "");

    // Who may read the app may try it, as with `app check`.
    let reader = Grant {
        write: false,
        ..grant.clone()
    };
    ok(&appstate, &reader, &format!("app try {app} '{steps}'")).await;
}

#[actix_rt::test]
async fn a_try_fails_when_the_app_does_not_do_it() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let made = create(&appstate, &grant, "", VIEW).await;
    let app = made["app"].as_str().unwrap();
    let fails = async |source: &str, steps: Json, says: &str| {
        let report = try_source(&appstate, &grant, app, source, steps).await;
        assert_eq!(report["tried"], "failed", "{report:#}");
        assert!(report.to_string().contains(says), "{says}: {report:#}");
        assert!(
            report["next"].is_string() || report["error"].is_string(),
            "{report:#}"
        );
    };
    fails(
        LOG,
        json!([{"press": "Later"}]),
        "is there, but it is disabled",
    )
    .await;
    fails(LOG, json!([{"press": "Delete"}]), "What can be pressed:").await;
    // The form checks its fields first, as in a browser.
    fails(
        LOG,
        json!([{"press": "Save"}, {"see": "Saved it"}]),
        "Please fill out this field.",
    )
    .await;
    // Text that is there, but not for a person.
    for hidden in ["In the drawer", "By attribute", "By style"] {
        fails(LOG, json!([{"see": hidden}]), "NOT there. The app shows:").await;
    }
    // A message from before the last thing that was done proves nothing.
    fails(
        "export const view = ({ root, store }) => { root.innerHTML = '<button>A</button><button>B</button>'; root.firstChild.onclick = () => store.ui.toast('Saved'); };",
        json!([{"press": "A"}, {"see": "Saved"}, {"press": "B"}, {"see": "Saved"}]),
        "4. see \\\"Saved\\\": NOT there",
    )
    .await;
    // Broken on purpose: it draws the row and does not keep it.
    fails(
        "export function view({ root }) {
  root.innerHTML = '<input placeholder=\"Name\"><button>Save</button><ul></ul>';
  root.querySelector('button').onclick = () => {
    const row = document.createElement('li');
    row.textContent = root.querySelector('input').value;
    root.querySelector('ul').append(row);
  };
}",
        json!([{"type": "Oma", "into": "Name"}, {"press": "Save"}, {"see": "Oma"}, {"reopen": true}, {"see": "Oma"}]),
        "5. see \\\"Oma\\\": NOT there",
    )
    .await;
    // An error in a handler, with its line, also after an await.
    for handler in ["", "async "] {
        fails(
            &format!(
                "export function view({{ root, store }}) {{
  root.innerHTML = '<button>Go</button>';
  root.firstChild.addEventListener('click', {handler}() => {{
    {}nope();
  }});
}}",
                if handler.is_empty() {
                    ""
                } else {
                    "await store.getApp(); "
                }
            ),
            json!([{"press": "Go"}]),
            "the app THREW: nope is not defined (app:4:",
        )
        .await;
    }
    fails(
        "export function view() { nope(); }",
        json!([{"press": "Go"}]),
        "The app does not open: ",
    )
    .await;
    fails(
        "export function view({ root }) { root.innerHTML = '<button onclick=\"go()\">Go</button>'; }",
        json!([{"press": "Go"}]),
        "never runs",
    )
    .await;
}

#[actix_rt::test]
async fn time_passes_at_once_in_a_try() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let source = "export function view({ root }) {
  root.innerHTML = '<button>Start</button><p></p>';
  root.firstChild.onclick = () => {
    const from = Date.now();
    const show = () => { root.lastChild.textContent = `${Math.floor((Date.now() - from) / 1000)} seconds`; };
    setInterval(show, 1000);
    setTimeout(() => root.append('The egg is done'), 5 * 60 * 1000);
  };
}";
    let report = try_source(
        &appstate,
        &grant,
        "",
        source,
        json!([{"press": "Start"}, {"wait": 60}, {"see": "60 seconds"}, {"wait": "240"}, {"see": "The egg is done"}]),
    )
    .await;
    assert_eq!(report["tried"], "ok", "{report:#}");
    let hour = json!([{"press": "Start"}, {"wait": 3600}, {"see": "3600 seconds"}]);
    try_source(&appstate, &grant, "", source, hour).await;
}

/// What only a browser can do or show is no fault of the app.
#[actix_rt::test]
async fn a_try_says_what_it_could_not_tell() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    let app = |body: &str| {
        format!("export function view({{ root, store }}) {{\n  root.innerHTML = '<button>Go</button><p>Here</p><div id=\"a\">Card</div><div id=\"b\">Done</div>';\n  const go = root.firstChild;\n  {body}\n}}")
    };
    for (body, steps, says) in [
        // An endless loop, of any kind, and what was done before it.
        ("go.onclick = () => { while (true) {} };", json!([{"see": "Here"}, {"press": "Go"}, {"see": "Here"}]), "as with an endless loop"),
        // On a very busy server the time of the whole try is over first.
        ("go.onclick = async () => { while (true) await null; };", json!([{"press": "Go"}]), "1. press \\\"Go\\\": not done"),
        ("while (true) {}", json!([{"press": "Go"}]), "as with an endless loop"),
        // A canvas.
        ("root.append(document.createElement('canvas'));", json!([{"see": "Score"}]), "cannot read a canvas"),
        ("root.append(document.createElement('canvas'));", json!([{"drag": "canvas"}]), "no layout"),
        ("document.createElement('canvas').getContext('2d').fillRect(0, 0, 1, 1);", json!([{"press": "Go"}]), "getContext"),
        // Where things are.
        ("root.querySelector('#a').onpointerdown = event => { if (event.clientX < 1) throw new Error('left'); };", json!([{"drag": "Card", "to": "Done"}]), "no layout"),
        ("go.onclick = () => { if (!go.offsetWidth) throw new Error('narrow'); };", json!([{"press": "Go"}]), "layout (offsetWidth)"),
        ("go.onclick = () => { new ResizeObserver(() => {}); };", json!([{"press": "Go"}]), "ResizeObserver"),
        // How a browser writes it, and what a style it cannot read hides.
        ("go.onclick = () => root.append((1234.5).toLocaleString('nl-NL'));", json!([{"press": "Go"}, {"see": "1.234,5"}]), "writes dates and numbers"),
        ("root.insertAdjacentHTML('beforeend', '<style>p:has(b) { display: none }</style>');", json!([{"see": "Here"}]), "p:has(b)"),
        // A window of Atomic itself.
        ("go.onclick = () => store.ui.pickFile();", json!([{"press": "Go"}]), "store.ui.pickFile()"),
    ] {
        let report = try_source(&appstate, &grant, "", &app(body), steps).await;
        assert_eq!(report["tried"], "unknown", "{body}: {report:#}");
        assert!(report.to_string().contains(says), "{says}: {report:#}");
        if report["error"].is_null() {
            assert!(
                report["couldNotTell"].to_string().contains("Open the app"),
                "{report:#}"
            );
        }
    }
    // A style that this cannot read may show what is hidden here.
    for style in [
        ".t:has(b) .p { display: block }",
        ".t:has(#one:checked) .p { visibility: visible; display: flex }",
        ".t { & .p { display: block } }",
        ".p:nth-child(even) { display: block }",
        ".p:last-of-type { display: block }",
        "@container (width > 1px) { .p { display: block } }",
        "@media (orientation: landscape) { .p { display: block } }",
    ] {
        let source = format!("export function view({{ root }}) {{ root.innerHTML = `<style>.p {{ display: none }} {style}</style><div class=\"t\"><b>Tab</b><input type=\"checkbox\" id=\"one\" checked><div class=\"p\">Balance <button>Pay</button><input placeholder=\"Amount\"></div></div>`; }}");
        for steps in [
            json!([{"see": "balance"}]),
            json!([{"press": "Pay"}]),
            json!([{"type": "5", "into": "Amount"}]),
        ] {
            let report = try_source(&appstate, &grant, "", &source, steps).await;
            assert_eq!(report["tried"], "unknown", "{style}: {report:#}");
            assert!(
                report.to_string().contains("may show it"),
                "{style}: {report:#}"
            );
        }
        // What is nowhere in the app is not there, whatever the style.
        for steps in [json!([{"see": "Total"}]), json!([{"press": "Refund"}])] {
            let report = try_source(&appstate, &grant, "", &source, steps).await;
            assert_eq!(report["tried"], "failed", "{style}: {report:#}");
        }
    }
    // Dragging what the browser itself drags needs no layout.
    let dragged = app("const [card, done] = [root.querySelector('#a'), root.querySelector('#b')];
  card.draggable = true;
  card.ondragstart = event => event.dataTransfer.setData('text/plain', card.textContent);
  done.ondragover = event => event.preventDefault();
  done.ondrop = event => { done.textContent = `Done: ${event.dataTransfer.getData('text/plain')}`; };");
    let steps = json!([{"drag": "Card", "to": "Done"}, {"see": "Done: Card"}]);
    let report = try_source(&appstate, &grant, "", &dragged, steps).await;
    assert_eq!(report["tried"], "ok", "{report:#}");

    // Markup that is added is no reason for a doubt.
    let added = app("root.insertAdjacentHTML('beforeend', '<svg><g></g></svg><i>More</i>');");
    let report = try_source(&appstate, &grant, "", &added, json!([{"see": "More"}])).await;
    assert_eq!(report["tried"], "ok", "{report:#}");
    let report = try_source(&appstate, &grant, "", &added, json!([{"see": "Less"}])).await;
    assert_eq!(report["tried"], "failed", "{report:#}");

    // Much work in many small parts: time ends it, with what was done by then.
    let busy = app("setInterval(() => { for (let i = 0; i < 20000; i++) Math.sqrt(i); }, 10);");
    let mut steps = vec![json!({"wait": 3600}); 30];
    steps.insert(0, json!({"press": "Go"}));
    let steps = Json::Array(steps);
    let report = try_source(&appstate, &grant, "", &busy, steps).await;
    assert_eq!(report["tried"], "unknown", "{report:#}");
    assert_eq!(step(&report, 0), "1. press \"Go\": done", "{report:#}");

    // The app and what writes the report share no objects.
    let apart = app("globalThis.__atomicHostPort.then(port => port.addEventListener('message', ({ data }) => {
    if (data.step) root.querySelector('p').textContent = `${typeof globalThis.__desk} ${data.step.constructor === Object}`;
  }));");
    let steps = json!([{"press": "Go"}, {"see": "undefined true"}]);
    let report = try_source(&appstate, &grant, "", &apart, steps).await;
    assert_eq!(report["tried"], "ok", "{report:#}");

    let steps = Json::Array(vec![json!({"press": "Go"}); 42]);
    let report = try_source(&appstate, &grant, "", &app(""), steps).await;
    assert_eq!(report["tried"], "unknown", "{report:#}");
    assert_eq!(step(&report, 39), "40. press \"Go\": done");
    assert!(
        step(&report, 40).ends_with("2 more not tried."),
        "{report:#}"
    );
}

#[actix_rt::test]
async fn steps_that_are_wrong_are_explained() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    drive(&appstate, &grant.agent, true).await;
    for (steps, says) in [
        ("[{\"hover\": \"Save\"}]", "step 1: there is no \"hover\""),
        (
            "[{\"see\": \"x\"}, \"y\"]",
            "step 2: it is not an object that says what to do",
        ),
        ("[{\"press\": [\"Save\"]}]", "\"press\" takes text"),
        ("[{\"wait\": \"long\"}]", "number of seconds"),
        ("[]", "at least one step"),
        ("{\"press\": \"Save\"}", "JSON list"),
        ("[{press: 1}]", "not valid JSON"),
    ] {
        let error = refused(
            &appstate,
            &grant,
            &format!("app try '{steps}' <<< '{VIEW}'"),
        )
        .await;
        assert!(error.contains(says), "{steps}: {error}");
        assert!(error.contains("Example: '[{\"type\":\"Oma\""), "{error}");
    }
    let error = refused(&appstate, &grant, "app try '[{\"press\": \"Save\"}]'").await;
    assert!(error.contains("needs the subject of an app"), "{error}");
}

/// No network, no store and no secrets: a check cannot do anything.
#[actix_rt::test]
async fn a_check_reaches_nothing() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let drive = drive(&appstate, &grant.agent, true).await;
    let source = format!(
        "export async function view({{ root, store }}) {{
  root.append('x');
  const tried = [
    () => store.getResource('{drive}'),
    () => store.newResource({{ parent: '{drive}', isA: [], propVals: {{}} }}),
    () => store.proxy.fetch({{ platform: 'x', path: '/' }}),
    () => fetch('http://localhost'),
  ];
  for (const attempt of tried) {{
    let failed = false;
    try {{ await attempt(); }} catch {{ failed = true; }}
    if (!failed) throw new Error('reached ' + attempt);
  }}
}}"
    );
    let verdict = ok(
        &appstate,
        &grant,
        &format!("app check <<'EOF'\n{source}\nEOF"),
    )
    .await;
    let verdict: Json = serde_json::from_str(&verdict).unwrap();
    assert_eq!(verdict["verdict"], "ok", "{verdict}");
}

#[actix_rt::test]
async fn making_an_app_takes_the_right_to_edit() {
    let appstate = appstate().await;
    let command = format!("{CREATE} <<< '{VIEW}'");

    // The person did not allow editing.
    let reader = grant(&appstate, false);
    drive(&appstate, &reader.agent, true).await;
    let error = refused(&appstate, &reader, &command).await;
    assert!(error.contains("read-only"), "{error}");

    // The drive was shared for reading.
    let guest = grant(&appstate, true);
    let shared = drive(&appstate, &guest.agent, false).await;
    let error = refused(&appstate, &guest, &command).await;
    assert!(error.contains("may not edit that drive"), "{error}");

    // Adding to a drive is less than editing it.
    let mut resource = resource(&appstate, &shared).await;
    resource
        .set_unsafe(
            urls::APPEND.into(),
            Value::ResourceArray(vec![guest.agent.as_str().into()]),
        )
        .unwrap();
    resource.save(&appstate.store).await.unwrap();
    ok(&appstate, &guest, "create --class folder name=Mine").await;
    let error = refused(&appstate, &guest, &command).await;
    assert!(error.contains("may not edit that drive"), "{error}");
    assert!(appstate.store.app_agents_in_drive(&shared).is_empty());

    // A drive that is not shared at all, named in full.
    let stranger = grant(&appstate, true);
    refused(
        &appstate,
        &stranger,
        &format!("{CREATE} --drive {shared} <<< '{VIEW}'"),
    )
    .await;
}

/// The exception for an app's own agent is that and nothing more.
#[actix_rt::test]
async fn app_create_gives_rights_to_nobody_else() {
    let appstate = appstate().await;
    let writer = grant(&appstate, true);
    let drive = drive(&appstate, &writer.agent, true).await;
    let friend = Agent::new(Some("friend")).unwrap().subject.to_string();
    let ran = sh(&appstate, &writer, &format!("{CREATE} <<< '{VIEW}'")).await;
    let made: Json = serde_json::from_str(&ran.stdout).unwrap();
    let app = made["app"].as_str().unwrap();
    let own = made["agent"].as_str().unwrap();

    // The key is nowhere in what a script can see.
    let secret = appstate
        .store
        .with_app_agent(&AppAgentKey::new(&drive, app), |agent| {
            (
                agent.build_secret().unwrap(),
                agent.private_key.clone().unwrap(),
            )
        })
        .unwrap()
        .unwrap();
    let everything = sh(
        &appstate,
        &writer,
        &format!("cat {app} {own} {drive}; log {app}; log {own}; ls {app}"),
    )
    .await;
    for text in [&ran.output, &everything.output] {
        assert!(!text.contains(&secret.0) && !text.contains(&secret.1));
    }

    // No option names an agent, and the app's rights stay what they are.
    for option in ["--write", "--read", "--agent", "--append"] {
        let error = refused(
            &appstate,
            &writer,
            &format!("{CREATE} {option} {friend} <<< '{VIEW}'"),
        )
        .await;
        assert!(error.contains("has no option"), "{error}");
    }
    let class = drive_terms(&appstate.store, &drive)
        .await
        .unwrap()
        .class("app")
        .unwrap()
        .to_string();
    for script in [
        format!("share {app} --write {friend}"),
        format!("share {app} --revoke {own}"),
        format!("set {app} {}='[\"{friend}\"]'", urls::WRITE),
        // An app made by hand, with rights on it.
        format!(
            "create --class {class} --parent {drive} name=Mine {}='[\"{friend}\"]'",
            urls::WRITE
        ),
        // The app's own agent on something else.
        format!("share {drive} --write {own}"),
        format!(
            "create --class folder --parent {drive} name=Mine {}='[\"{own}\"]'",
            urls::WRITE
        ),
    ] {
        refused(&appstate, &writer, &script).await;
    }
    let rights = resource(&appstate, app).await;
    assert_eq!(list(&rights, urls::READ), [own]);
    let mut writers = list(&rights, urls::WRITE);
    writers.sort();
    let mut expected = vec![own.to_string(), writer.agent.clone()];
    expected.sort();
    assert_eq!(writers, expected);
    assert!(!list(&resource(&appstate, &drive).await, urls::WRITE).contains(&own.to_string()));

    // And the last look at the commit refuses any other shape.
    let signer = writer.agent_key(&appstate).unwrap();
    let store = &appstate.store;
    let one = |agent: &str| super::subjects(&[agent]);
    let shapes = [
        (
            "somebody else",
            class.as_str(),
            drive.as_str(),
            vec![(urls::READ, one(own)), (urls::WRITE, one(&friend))],
        ),
        (
            "somebody extra",
            class.as_str(),
            drive.as_str(),
            vec![
                (urls::READ, one(own)),
                (urls::WRITE, super::subjects(&[own, &friend])),
            ],
        ),
        (
            "everybody reads",
            class.as_str(),
            drive.as_str(),
            vec![
                (urls::READ, one(urls::PUBLIC_AGENT)),
                (urls::WRITE, one(own)),
            ],
        ),
        (
            "append too",
            class.as_str(),
            drive.as_str(),
            vec![
                (urls::READ, one(own)),
                (urls::WRITE, one(own)),
                (urls::APPEND, one(own)),
            ],
        ),
        (
            "not an app",
            urls::FOLDER,
            drive.as_str(),
            vec![(urls::READ, one(own)), (urls::WRITE, one(own))],
        ),
        (
            "somewhere else",
            class.as_str(),
            app,
            vec![(urls::READ, one(own)), (urls::WRITE, one(own))],
        ),
    ];
    for (what, made_class, parent, values) in shapes {
        let commit = super::genesis(store, &signer, made_class, parent, values)
            .await
            .unwrap();
        super::grants_only(store, &commit, &class, &drive, own)
            .await
            .expect_err(what);
    }
    let right = vec![(urls::READ, one(own)), (urls::WRITE, one(own))];
    let commit = super::genesis(store, &signer, &class, &drive, right)
        .await
        .unwrap();
    super::grants_only(store, &commit, &class, &drive, own)
        .await
        .expect("the shape app create makes");
    // Not for an app that exists.
    let mut existing = resource(&appstate, app).await;
    existing.set_unsafe(urls::WRITE.into(), one(own)).unwrap();
    let commit = existing
        .sign_pending(&signer, store)
        .await
        .unwrap()
        .unwrap();
    super::grants_only(store, &commit, &class, &drive, own)
        .await
        .expect_err("a change of an existing app");
}

/// From the browser's report to `app errors`, over the real route.
#[actix_rt::test]
async fn errors_are_reported_and_read_by_writers() {
    let appstate = appstate().await;
    let writer = grant(&appstate, true);
    let drive = drive(&appstate, &writer.agent, true).await;
    let made = create(&appstate, &writer, "", VIEW).await;
    let app = made["app"].as_str().unwrap();
    let errors = format!("app errors {app}");
    let ran = sh(&appstate, &writer, &errors).await;
    assert!(ran.stdout.is_empty());
    assert!(
        ran.stderr.contains("Nothing was reported")
            && ran.stderr.contains("does not mean the app works"),
        "{}",
        ran.stderr
    );

    let service = test::init_service(
        ActixApp::new()
            .app_data(Data::new(appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let post = async |agent: &Agent, path: &str, body: Json| {
        let request = signed_as(path, &appstate, agent)
            .method(Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(body.to_string())
            .to_request();
        let response = test::call_service(&service, request).await;
        let status = response.status().as_u16();
        (
            status,
            serde_json::from_str::<Json>(&body_of(response)).unwrap_or_default(),
        )
    };

    // Somebody who may edit the app too opens it.
    let visitor = Agent::new(Some("visitor")).unwrap();
    let mut shared = resource(&appstate, app).await;
    for right in [urls::READ, urls::WRITE] {
        let mut agents = list(&shared, right);
        agents.push(visitor.subject.to_string());
        shared.set_unsafe(right.into(), agents.into()).unwrap();
    }
    shared.save(&appstate.store).await.unwrap();
    let (status, token) = post(
        &visitor,
        "/plugin-view-token",
        json!({"drive": drive, "plugin": made["entrypoint"]}),
    )
    .await;
    assert_eq!(status, 200, "{token}");
    let source = token["codeHash"].as_str().expect("the hash of the code");
    let stack = format!(
        "TypeError: x\n    at view (http://localhost/plugin-ui?drive=a&token={}&format=js:3:5)",
        token["token"].as_str().unwrap()
    );
    let report = |source: &str, message: &str| {
        json!({"drive": drive, "app": app, "source": source, "errors": [
            {"phase": "runtime", "message": message, "stack": stack, "count": 2},
            {"phase": "made-up", "message": "ignored"},
        ]})
    };
    for _ in 0..2 {
        let (status, body) = post(&visitor, "/app-errors", report(source, "x is null")).await;
        assert_eq!(status, 200, "{body}");
    }
    post(&visitor, "/app-errors", report("anoldsource", "older one")).await;

    let out = ok(&appstate, &writer, &errors).await;
    let rows: Vec<Json> = out
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(rows.len(), 2, "{out}");
    let of = |message: &str| rows.iter().find(|row| row["message"] == message).unwrap();
    assert_eq!(of("x is null")["source"], "current");
    assert_eq!(of("x is null")["count"], 4);
    assert_eq!(of("x is null")["phase"], "runtime");
    assert_eq!(
        of("x is null")["stack"],
        "TypeError: x\n    at view (app:3:5)"
    );
    assert_eq!(of("older one")["source"], "older");
    let one = ok(&appstate, &writer, &format!("{errors} --limit 1")).await;
    assert_eq!(one.lines().count(), 1);

    // After a fix, what is there came from the source before it.
    let ran = sh(
        &appstate,
        &writer,
        &format!("app update {app} <<< '{VIEW} // fixed' >/dev/null; {errors}"),
    )
    .await;
    assert!(!ran.stdout.contains("\"current\""), "{}", ran.output);
    assert!(ran.stderr.contains("None of these"), "{}", ran.output);

    // Who may only read the app may not read what others ran into: another
    // connection, or one the person did not allow to edit.
    let reader = grant(&appstate, true);
    let mut shared = resource(&appstate, app).await;
    let mut readers = list(&shared, urls::READ);
    readers.push(reader.agent.clone());
    let only_reads = Agent::new(Some("only reads")).unwrap();
    readers.push(only_reads.subject.to_string());
    shared
        .set_unsafe(urls::READ.into(), readers.into())
        .unwrap();
    shared.save(&appstate.store).await.unwrap();
    ok(&appstate, &reader, &format!("app source {app} >/dev/null")).await;
    let error = refused(&appstate, &reader, &errors).await;
    assert!(error.contains("only a connection that may edit"), "{error}");
    let same_agent = Grant {
        write: false,
        ..writer.clone()
    };
    let error = refused(&appstate, &same_agent, &errors).await;
    assert!(error.contains("only a connection that may edit"), "{error}");
    let stranger = grant(&appstate, true);
    let error = refused(&appstate, &stranger, &errors).await;
    assert!(!error.contains("x is null"), "{error}");

    // An app reads what the person who opens it may read. What it says of
    // somebody who may only read the app never gets to who writes the app.
    let (status, _) = post(
        &only_reads,
        "/app-errors",
        report(source, "from my own drive"),
    )
    .await;
    assert_eq!(status, 401);
    let out = ok(&appstate, &writer, &errors).await;
    assert!(!out.contains("from my own drive"), "{out}");

    // Nobody reports on what they cannot read, or on what is not an app.
    let outsider = Agent::new(Some("outsider")).unwrap();
    let (status, _) = post(&outsider, "/app-errors", report(source, "from outside")).await;
    assert_eq!(status, 401);
    let mut elsewhere = report(source, "on a table");
    elsewhere["app"] = made["table"].clone();
    let (status, _) = post(&visitor, "/app-errors", elsewhere).await;
    assert_eq!(status, 400);
    let unsigned = test::TestRequest::post()
        .uri("/app-errors")
        .insert_header(("Host", "localhost"))
        .set_payload(report(source, "unsigned").to_string())
        .to_request();
    assert_eq!(test::call_service(&service, unsigned).await.status(), 401);

    // One reporter is held to a budget of its own.
    let mut last = 0;
    for _ in 0..25 {
        last = post(&visitor, "/app-errors", report(source, "again"))
            .await
            .0;
    }
    assert_eq!(last, 429);

    // They go with the app.
    ok(&appstate, &writer, &format!("destroy {app}")).await;
    assert!(appstate.store.app_errors(app).unwrap().is_empty());
}

#[actix_rt::test]
async fn the_help_is_a_guide_without_tools_that_are_not_here() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let help = ok(&appstate, &grant, "app --help").await;
    for word in [
        "export async function view",
        "store.getData()",
        "store.ui.confirm",
        "store.ui.list",
        "store.getColumns",
        "STORE EACH THING AS ITS OWN RESOURCE",
        "app check",
        "app try",
        "No demo data",
        "--fields",
    ] {
        assert!(help.to_lowercase().contains(&word.to_lowercase()), "{word}");
    }
    for tool in [
        "create_app",
        "update_app",
        "create_plugin",
        "create_table",
        "add_table_columns",
        "configure_view",
        "rowNamePlural",
    ] {
        assert!(!help.contains(tool), "{tool}");
    }
    assert!(ok(&appstate, &grant, "help").await.contains("app create"));

    // A mistake says what to do.
    for (script, says) in [
        ("app", ""),
        ("app make x", "There is: create"),
        ("app create --name X", "needs --emoji"),
        ("app source Log", "query --class app"),
        ("app source $DRIVE", "needs the subject"),
        // Never fetched: a script does not make the server call other hosts.
        (
            "app source http://localhost:1/x",
            "not found on this server",
        ),
        ("app check", "a source on stdin"),
    ] {
        let ran = sh(&appstate, &grant, script).await;
        assert!(ran.stderr.contains(says), "{script}: {}", ran.output);
    }
}
