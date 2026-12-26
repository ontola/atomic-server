use atomic_lib::{urls, Storelike, Value};
use serde_json::{json, Value as Json};

use super::*;
use crate::{
    appstate::AppState,
    mcp::{
        sh::tests::{appstate, grant, host_only, sh, shared_drive},
        tokens::Grant,
        write::Writer,
    },
    plugins::test_fixture::genesis,
};

async fn ok(appstate: &AppState, grant: &Grant, script: &str) -> String {
    let ran = sh(appstate, grant, script).await;
    assert_eq!(ran.exit_code, 0, "{script}: {}", ran.output);
    ran.stdout
}

async fn said(appstate: &AppState, grant: &Grant, script: &str) -> Json {
    serde_json::from_str(&ok(appstate, grant, script).await).unwrap()
}

async fn refused(appstate: &AppState, grant: &Grant, script: &str) -> String {
    let ran = sh(appstate, grant, script).await;
    assert_ne!(ran.exit_code, 0, "{script}: {}", ran.output);
    ran.stderr
}

async fn design(appstate: &AppState, site: &str) -> Json {
    let site = appstate.store.get_resource(&site.into()).await.unwrap();
    serde_json::from_str(&site.get(DESIGN).unwrap().to_string()).unwrap()
}

async fn make(appstate: &AppState, class: &str, parent: &str, values: &[(&str, Value)]) -> String {
    let mut all = vec![
        (urls::IS_A, Value::ResourceArray(vec![class.into()])),
        (urls::PARENT, Value::AtomicUrl(parent.into())),
    ];
    all.extend(values.iter().cloned());
    genesis(&appstate.store, all).await
}

fn link(subject: &str) -> Value {
    Value::AtomicUrl(subject.into())
}

fn links(subjects: &[&str]) -> Value {
    Value::ResourceArray(subjects.iter().map(|subject| (*subject).into()).collect())
}

/// A drive with a table "Menu": the shared `name`, a price, a photo and a
/// status that is open or sold out. Returns the drive, the table and its row.
async fn bakery(appstate: &AppState, grant: &Grant, write: bool) -> (String, String, String) {
    let drive = shared_drive(appstate, &grant.agent, write).await;
    let column = async |shortname: &str, name: &str, datatype: &str, more: &[(&str, Value)]| {
        let mut values = vec![
            (urls::SHORTNAME, Value::Slug(shortname.into())),
            (urls::NAME, Value::String(name.into())),
            (urls::DESCRIPTION, Value::Markdown(name.into())),
            (urls::DATATYPE_PROP, link(datatype)),
        ];
        values.extend(more.iter().cloned());
        make(appstate, urls::PROPERTY, &drive, &values).await
    };
    let mut options = vec![];
    for (shortname, name) in [("for-sale", "For sale"), ("sold-out", "Sold out")] {
        let values = [
            (urls::SHORTNAME, Value::Slug(shortname.into())),
            (urls::NAME, Value::String(name.into())),
        ];
        options.push(make(appstate, urls::TAG, &drive, &values).await);
    }
    let price = column("price", "Price in euros", urls::FLOAT, &[]).await;
    let photo = column(
        "photo",
        "Photo",
        urls::ATOMIC_URL,
        &[(urls::CLASSTYPE_PROP, link(urls::FILE))],
    )
    .await;
    let status = column(
        "status",
        "Status",
        urls::RESOURCE_ARRAY,
        &[
            (urls::CLASSTYPE_PROP, link(urls::TAG)),
            (urls::ALLOWS_ONLY, links(&[&options[0], &options[1]])),
        ],
    )
    .await;
    let class = make(
        appstate,
        urls::CLASS,
        &drive,
        &[
            (urls::SHORTNAME, Value::Slug("dish".into())),
            (urls::DESCRIPTION, Value::Markdown("A dish".into())),
            (
                urls::RECOMMENDS,
                links(&[urls::NAME, &price, &photo, &status]),
            ),
        ],
    )
    .await;
    let table = make(
        appstate,
        urls::TABLE,
        &drive,
        &[
            (urls::NAME, Value::String("Menu".into())),
            (urls::CLASSTYPE_PROP, link(&class)),
        ],
    )
    .await;
    let row = make(
        appstate,
        &class,
        &table,
        &[(urls::NAME, Value::String("Bread".into()))],
    )
    .await;
    (drive, table, row)
}

fn page(body: &str) -> String {
    format!("<!doctype html><html lang=\"en\"><head><title>Bakery</title></head><body>{body}</body></html>")
}

/// The whole of it, as an agent works: made empty, a broken page, a fixed one.
#[actix_rt::test]
async fn a_website_is_made_broken_and_fixed() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (drive, table, _) = bakery(&appstate, &grant, true).await;

    let made = said(&appstate, &grant, "website create --name 'My bakery'").await;
    let site = made["website"].as_str().unwrap();
    assert!(made["check"].is_null(), "{made}");
    assert!(made["next"].as_str().unwrap().contains("being built"));
    assert!(made["url"].as_str().unwrap().contains("/app/show?subject="));
    let stored = design(&appstate, site).await;
    let since = stored["buildingSince"].as_i64().unwrap();
    assert_eq!(
        stored,
        json!({"version": 2, "title": "My bakery", "files": {}, "buildingSince": since})
    );
    let resource = appstate.store.get_resource(&site.into()).await.unwrap();
    assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "My bakery");
    assert_eq!(resource.get(urls::PARENT).unwrap().to_string(), drive);
    assert_eq!(resource.class_subjects(), [PROJECT_CLASS]);

    // Files in the scratch space, the table by the short ref of a listing.
    let short = ok(
        &appstate,
        &grant,
        "query --class table | jq -r '.[\"@id\"]'",
    )
    .await;
    let short = short.trim();
    assert!(short.len() < 30 && table.starts_with(short), "{short}");
    let write = |field: &str| {
        let home = page(&format!("<link rel=\"stylesheet\" href=\"/style.css\"><a href=\"/about/\">About</a><ul><template data-each=\"{short}\" data-sort=\"-Price in euros\"><li><b data-field=\"Name\"></b> <i data-field=\"{field}\"></i></li></template></ul>"));
        let about = page("<h1>About</h1>");
        format!("mkdir -p site/about; cat > site/index.html <<'EOF'\n{home}\nEOF\ncat > site/about/index.html <<'EOF'\n{about}\nEOF\necho 'h1 {{ color: red }}' > site/style.css; echo x > site/notes.txt")
    };
    ok(&appstate, &grant, &write("Prijs")).await;
    // In another call: the files are kept.
    let ran = sh(&appstate, &grant, &format!("website update {site} site")).await;
    assert!(ran.stderr.contains("notes.txt"), "{}", ran.output);
    let broken: Json = serde_json::from_str(&ran.stdout).unwrap();
    assert_eq!(broken["check"]["verdict"], "broken", "{broken}");
    assert_eq!(
        broken["check"]["errors"],
        json!(["index.html: <i data-field=\"Prijs\">: there is no column \"Prijs\" in \"Menu\". Its columns are: name, Price in euros, Photo, Status."])
    );
    assert!(broken["next"].as_str().unwrap().contains("Fix the errors"));
    let stored = design(&appstate, site).await;
    assert!(stored["buildingSince"].as_i64().unwrap() >= since);
    let home = stored["files"]["index.html"].as_str().unwrap();
    assert!(home.contains(&format!("data-each=\"{table}\"")), "{home}");
    let ran = sh(&appstate, &grant, &format!("website check {site}")).await;
    assert_eq!(ran.exit_code, 1, "{}", ran.output);

    let fixed = said(
        &appstate,
        &grant,
        &format!("cd site; sed -i 's/Prijs/price/' index.html; website update {site} index.html"),
    )
    .await;
    assert_eq!(fixed["check"]["verdict"], "ok", "{fixed}");
    assert_eq!(fixed["updated"], json!(["index.html"]));
    assert!(fixed["next"].as_str().unwrap().contains("Publish button"));
    let stored = design(&appstate, site).await;
    assert!(stored.get("buildingSince").is_none(), "{stored}");
    assert_eq!(stored["files"].as_object().unwrap().len(), 3);

    // Finished once: a later mistake does not close it. By stdin this time.
    let broken = said(
        &appstate,
        &grant,
        &format!("website update {site} --name Bakery --remove about/index.html --file ./index.html <<< '<title>x</title><a href=/about/>x</a>'"),
    )
    .await;
    assert_eq!(broken["check"]["verdict"], "broken", "{broken}");
    let stored = design(&appstate, site).await;
    assert!(stored.get("buildingSince").is_none(), "{stored}");
    assert_eq!(stored["title"], "Bakery");
    let resource = appstate.store.get_resource(&site.into()).await.unwrap();
    assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "Bakery");

    // And read back.
    let files = ok(
        &appstate,
        &grant,
        &format!("website source {site} | jq -r .file"),
    )
    .await;
    assert_eq!(files, "index.html\nstyle.css\n");
    let css = ok(
        &appstate,
        &grant,
        &format!("website source {site} --file style.css"),
    )
    .await;
    assert_eq!(css, "h1 { color: red }\n");
    let error = refused(
        &appstate,
        &grant,
        &format!("website source {site} --file x.css"),
    )
    .await;
    assert!(
        error.contains("The files are: index.html style.css"),
        "{error}"
    );
    let url = ok(&appstate, &grant, &format!("website open {site}")).await;
    assert_eq!(json!(url.trim()), made["url"]);
    // A listing finds it, by the class the messages name.
    let listed = ok(
        &appstate,
        &grant,
        "query --class website-project | jq -r .name",
    )
    .await;
    assert_eq!(listed, "Bakery\n");
}

#[actix_rt::test]
async fn what_a_page_shows_is_looked_up() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (drive, table, row) = bakery(&appstate, &grant, true).await;
    let name = |name: &str| (urls::NAME, Value::String(name.into()));
    let document = make(&appstate, urls::DOCUMENT_V2, &drive, &[name("Story")]).await;
    let file = async |mime: &str| {
        let values = [
            name("F"),
            (urls::MIMETYPE, Value::String(mime.into())),
            (urls::FILENAME, Value::String("f".into())),
            (urls::FILESIZE, Value::Integer(1)),
            (urls::INTERNAL_ID, Value::String("f".into())),
            (urls::DOWNLOAD_URL, link("https://example.com/f")),
        ];
        make(&appstate, urls::FILE, &drive, &values).await
    };
    let (picture, pdf) = (file("image/png").await, file("application/pdf").await);
    // In a folder that is in the Trash.
    let folder = make(&appstate, urls::FOLDER, &drive, &[name("Old")]).await;
    let trashed = make(&appstate, urls::DOCUMENT_V2, &folder, &[name("Gone")]).await;
    atomic_lib::trash::trash(&appstate.store, &folder, &drive)
        .await
        .unwrap();

    let made = said(
        &appstate,
        &grant,
        "website create --name X --file index.html <<< '<title>x</title>'",
    )
    .await;
    // Good at once, so it is finished at once.
    let site = made["website"].as_str().unwrap();
    assert_eq!(made["check"]["verdict"], "ok", "{made}");
    assert!(design(&appstate, site).await.get("buildingSince").is_none());

    let each = |options: &str, inside: &str| {
        format!("<template data-each=\"{table}\" {options}>{inside}</template>")
    };
    for (body, errors, warnings) in [
        (
            each(
                "data-where=\"Status=Sold out\" data-limit=\"3\"",
                "<img alt=\"\" data-field=\"Photo\"><b data-field=\"NAME\"></b>",
            ),
            "",
            "",
        ),
        (each("data-where=\"status=for sale\"", ""), "", ""),
        (
            each("data-where=\"Status=Gone\"", ""),
            "The options are: For sale, Sold out",
            "",
        ),
        (
            each("data-where=\"State=Gone\"", ""),
            "no column \"State\"",
            "",
        ),
        (
            each("data-sort=\"-Cost\"", ""),
            "data-sort=\"-Cost\": there is no column \"Cost\"",
            "",
        ),
        (
            each("", "<img alt=\"\" data-field=\"price\">"),
            "does not hold files",
            "",
        ),
        (
            format!("<template data-each=\"{row}\"></template>"),
            "\"Bread\" is not a table",
            "",
        ),
        (
            format!("<p data-resource=\"{row}\"><b data-field=\"Price in euros\"></b></p>"),
            "",
            "",
        ),
        (
            format!("<p data-resource=\"{row}\"><b data-field=\"parent\"></b></p>"),
            "no column \"parent\"",
            "",
        ),
        (
            format!("<article data-document=\"{document}\"></article>"),
            "",
            "",
        ),
        (
            format!("<article data-document=\"{table}\"></article>"),
            "\"Menu\" is not a document",
            "",
        ),
        (format!("<img alt=\"\" data-file=\"{picture}\">"), "", ""),
        (
            format!("<img alt=\"\" data-file=\"{pdf}\">"),
            "is not a picture",
            "",
        ),
        (
            format!("<img alt=\"\" data-file=\"{table}\">"),
            "is not a file",
            "",
        ),
        (
            format!("<p data-resource=\"{trashed}\"></p>"),
            "it is in the Trash",
            "",
        ),
    ] {
        let script = format!(
            "website update {site} --file index.html <<'EOF'\n{}\nEOF",
            page(&body)
        );
        let done = said(&appstate, &grant, &script).await;
        for (kind, says) in [("errors", errors), ("warnings", warnings)] {
            let found = done["check"][kind].as_array().unwrap();
            assert_eq!(found.len(), usize::from(!says.is_empty()), "{body}: {done}");
            assert!(
                found.iter().all(|m| m.as_str().unwrap().contains(says)),
                "{body}: {done}"
            );
        }
    }
}

/// A person puts this in a website, with rights the connection may not have.
async fn edit(appstate: &AppState, site: &str, files: &[(&str, &str)]) {
    let mut stored = design(appstate, site).await;
    for (path, text) in files {
        stored["files"][path] = json!(text);
    }
    let mut site = appstate.store.get_resource(&site.into()).await.unwrap();
    site.set(
        DESIGN.into(),
        Value::String(stored.to_string()),
        &appstate.store,
    )
    .await
    .unwrap();
    site.save(&appstate.store).await.unwrap();
}

/// A person publishes with rights of their own, so a page only names what the
/// connection that writes it can read.
#[actix_rt::test]
async fn what_a_connection_cannot_read_is_not_put_on_a_page() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (_, table, _) = bakery(&appstate, &grant, true).await;
    let made = said(
        &appstate,
        &grant,
        "website create --name X --file index.html <<< '<title>x</title>'",
    )
    .await;
    let site = made["website"].as_str().unwrap();
    let before = design(&appstate, site).await;
    let private = atomic_lib::test_utils::create_test_drive(&appstate.store)
        .await
        .unwrap()
        .to_string();
    let with = |command: &str, body: &str| {
        format!(
            "website {command} --file index.html <<'EOF'\n{}\nEOF",
            page(body)
        )
    };
    let update = format!("update {site}");

    // The same is said whether or not it exists.
    let absent = "atomic:nosuchthing1";
    let mut reasons = vec![];
    for subject in [&private, absent, "http://localhost:1/x", "/x", "Menu"] {
        for body in [
            format!("<p data-resource=\"{subject}\"></p>"),
            format!("<template data-each=\"{subject}\"></template>"),
            format!("<article data-document=\"{subject}\"></article>"),
            format!("<img alt=\"\" data-file=\"{subject}\">"),
            // Also in a part that is not on the page now.
            format!("<form><p data-resource=\"{subject}\"></p></form>"),
            format!(
                "<article data-document=\"{table}\"><p data-resource=\"{subject}\"></p></article>"
            ),
        ] {
            for command in [&update, "create --name Y"] {
                let error = refused(&appstate, &grant, &with(command, &body)).await;
                assert!(error.contains("nothing was saved"), "{body}: {error}");
                assert!(error.contains(subject), "{body}: {error}");
                reasons.push(error.replace(subject, "IT"));
            }
        }
    }
    let same = reasons.len() / 5;
    assert_eq!(reasons[..same], reasons[same..2 * same]);
    assert_eq!(design(&appstate, site).await, before);
    let sites = ok(&appstate, &grant, "query --class website-project").await;
    assert_eq!(sites.lines().count(), 1, "{sites}");

    // What a person put there stays, as long as it shows no more than it did.
    let theirs = format!("<p data-resource=\"{private}\"><b data-field=\"name\"></b></p>");
    edit(&appstate, site, &[("index.html", &page(&theirs))]).await;
    let kept = with(&update, &format!("<h1>Hi</h1>{theirs}"));
    let done = said(&appstate, &grant, &kept).await;
    let errors = done["check"]["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "{done}");
    let before = design(&appstate, site).await;
    let more = theirs.replace("</p>", "<i data-field=\"write\"></i></p>");
    let error = refused(&appstate, &grant, &with(&update, &more)).await;
    assert!(error.contains("nothing was saved"), "{error}");
    assert_eq!(design(&appstate, site).await, before);
}

/// What a person changes during the check of an update is not lost.
#[actix_rt::test]
async fn an_update_keeps_what_changed_meanwhile() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    bakery(&appstate, &grant, true).await;
    let made = said(
        &appstate,
        &grant,
        "website create --name X --file index.html <<< '<title>x</title>'",
    )
    .await;
    let site = made["website"].as_str().unwrap();
    edit(&appstate, site, &[("a.css", "a"), ("b.css", "b")]).await;

    let backend = atomic_lib::verbs::DbBackend::new(&appstate.store, &grant.agent, "")
        .with_signer(grant.agent_key(&appstate).unwrap());
    let host = AppHost {
        verbs: atomic_lib::verbs::ShellHost { backend },
        appstate: &appstate,
        origin: "http://localhost",
        grant: &grant,
        drive: None,
    };
    let check = async || {
        let given = Files::from([("a.css".to_string(), "agent".to_string())]);
        let remove = ["b.css".to_string()];
        host.check_update(site, &remove, given, &Clock::unlimited())
            .await
            .unwrap()
    };

    let update = check().await;
    edit(
        &appstate,
        site,
        &[("index.html", "person"), ("new.css", "person")],
    )
    .await;
    let done = host.save_update(site, None, update).await.unwrap();
    assert_eq!(done["updated"], json!(["a.css", "b.css"]));
    assert_eq!(
        design(&appstate, site).await["files"],
        json!({"a.css": "agent", "index.html": "person", "new.css": "person"})
    );

    edit(&appstate, site, &[("b.css", "b")]).await;
    for file in ["a.css", "b.css"] {
        let update = check().await;
        edit(&appstate, site, &[(file, "person")]).await;
        let before = design(&appstate, site).await;
        let error = host.save_update(site, None, update).await.unwrap_err();
        assert!(
            error.contains(file) && error.contains("Read it again"),
            "{error}"
        );
        assert_eq!(design(&appstate, site).await, before);
    }
}

#[actix_rt::test]
async fn a_connection_only_changes_websites_it_may_edit() {
    let appstate = appstate().await;
    let owner = grant(&appstate, true);
    let (drive, ..) = bakery(&appstate, &owner, true).await;
    let made = said(&appstate, &owner, "website create --name X").await;
    let site = made["website"].as_str().unwrap();
    let before = design(&appstate, site).await;
    let update = format!("website update {site} --file index.html <<< '<title>x</title>'");
    let create = format!("website create --name Y --drive {drive}");

    // Somebody without any rights here, and without a drive.
    let stranger = grant(&appstate, true);
    for script in [
        &update,
        &create,
        &format!("website source {site}"),
        &format!("website check {site}"),
        &format!("website open {site}"),
    ] {
        let error = refused(&appstate, &stranger, script).await;
        assert!(!error.contains("title"), "{error}");
    }
    assert!(refused(&appstate, &stranger, "website create --name Y")
        .await
        .contains("no drive is shared"));

    // Somebody who may look, with a connection that may edit and one that
    // may not.
    for (writes, says) in [(true, ""), (false, "read-only")] {
        let reader = grant(&appstate, writes);
        let mut resource = appstate
            .store
            .get_resource(&drive.as_str().into())
            .await
            .unwrap();
        let mut readers = resource.get_subjects(urls::READ);
        readers.push(reader.agent.clone());
        resource
            .set(urls::READ.into(), readers.into(), &appstate.store)
            .await
            .unwrap();
        resource.save(&appstate.store).await.unwrap();
        ok(&appstate, &reader, &format!("website source {site}")).await;
        for script in [&update, &create] {
            let error = refused(&appstate, &reader, script).await;
            assert!(error.contains(says), "{error}");
        }
    }
    assert_eq!(design(&appstate, site).await, before);
    let sites = ok(&appstate, &owner, "query --class website-project").await;
    assert_eq!(sites.lines().count(), 1, "{sites}");

    // A drive that is not hosted here.
    host_only(&appstate, &[]);
    for script in [&update, &create] {
        let error = refused(&appstate, &owner, script).await;
        assert!(error.contains("does not host this drive"), "{error}");
    }
    assert_eq!(design(&appstate, site).await, before);
}

/// As listings print them, as the assistant in the app has them, and only
/// where a page names something of the drive.
#[actix_rt::test]
async fn short_refs_are_written_out() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (_, table, row) = bakery(&appstate, &grant, true).await;
    let short = |subject: &str| subject.rsplit(':').next().unwrap()[..10].to_string();
    let (t, r) = (short(&table), short(&row));
    let price = "atomic:nosuchthing1";
    let made = said(
        &appstate,
        &grant,
        &format!(
            "website create --name X --file index.html <<'EOF'\n<p id=\"#{r}\" data-resource='#{r}'>atomic:{r}</p><p data-resource=did:ad:{r}></p><template data-each = \"atomic:{t}\" data-sort=\"-{price}\"></template>\nEOF"
        ),
    )
    .await;
    let stored = design(&appstate, made["website"].as_str().unwrap()).await;
    assert_eq!(
        stored["files"]["index.html"],
        format!("<p id=\"#{r}\" data-resource='{row}'>atomic:{r}</p><p data-resource={row}></p><template data-each = \"{table}\" data-sort=\"-{price}\"></template>\n")
    );
    let errors = made["check"]["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "{made}");
    assert!(errors[0].as_str().unwrap().contains(price), "{made}");
}

/// Neither a command nor a commit puts a website online or shares it.
#[actix_rt::test]
async fn a_connection_cannot_publish() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (drive, ..) = bakery(&appstate, &grant, true).await;
    let made = said(
        &appstate,
        &grant,
        "website create --name X --file index.html <<< '<title>x</title>'",
    )
    .await;
    let site = made["website"].as_str().unwrap();
    let error = refused(&appstate, &grant, &format!("website publish {site}")).await;
    assert!(error.contains("only a person"), "{error}");
    assert!(!ok(&appstate, &grant, "website --help")
        .await
        .contains("website publish"));
    refused(&appstate, &grant, &format!("share {site} --public")).await;
    let resource = appstate.store.get_resource(&site.into()).await.unwrap();
    for property in [urls::READ, urls::APPEND] {
        assert!(resource.get(property).is_err(), "{property}");
    }
    let id = atomic_lib::website::project_id(site);
    assert!(appstate.store.website_state(&id).unwrap().is_none());

    // Nor is a draft made, or worked on, where everyone can read it.
    let mut public = appstate
        .store
        .get_resource(&drive.as_str().into())
        .await
        .unwrap();
    let mut readers = public.get_subjects(urls::READ);
    readers.push(urls::PUBLIC_AGENT.into());
    public
        .set(urls::READ.into(), readers.into(), &appstate.store)
        .await
        .unwrap();
    public.save(&appstate.store).await.unwrap();
    let folder = make(
        &appstate,
        urls::FOLDER,
        &drive,
        &[(urls::NAME, Value::String("F".into()))],
    )
    .await;
    for script in [
        "website create --name Y".to_string(),
        format!("website create --name Y --parent {folder}"),
        format!("website update {site} --name Y"),
    ] {
        let error = refused(&appstate, &grant, &script).await;
        assert!(error.contains("Choose a private drive"), "{error}");
    }
}

#[actix_rt::test]
async fn an_older_website_has_to_be_opened_by_a_person() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (drive, ..) = bakery(&appstate, &grant, true).await;
    let old = json!({"version": 1, "title": "Old", "pages": []}).to_string();
    let name = (urls::NAME, Value::String("Old".into()));
    let design_v1 = (DESIGN, Value::String(old.clone()));
    let fixed = make(&appstate, PROJECT_CLASS, &drive, &[name.clone(), design_v1]).await;
    // From before the shared vocabulary.
    let class = make(
        &appstate,
        urls::CLASS,
        &drive,
        &[
            (urls::SHORTNAME, Value::Slug("website-project".into())),
            (urls::DESCRIPTION, Value::Markdown("A website".into())),
        ],
    )
    .await;
    let legacy = make(&appstate, &class, &drive, &[name]).await;
    for site in [&fixed, &legacy] {
        for script in [
            format!("website update {site} --file index.html <<< x"),
            format!("website update {site} --name New"),
            format!("website source {site}"),
            format!("website check {site}"),
        ] {
            let error = refused(&appstate, &grant, &script).await;
            assert!(
                error.contains("open it in Atomic once"),
                "{script}: {error}"
            );
        }
        ok(&appstate, &grant, &format!("website open {site}")).await;
    }
    assert_eq!(design(&appstate, &fixed).await.to_string(), old);
}

#[actix_rt::test]
async fn a_mistake_says_what_to_do() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (_, table, _) = bakery(&appstate, &grant, true).await;
    let help = ok(&appstate, &grant, "website --help").await;
    for word in [
        "website update SITE",
        "data-each=\"TABLE\"",
        "NO SCRIPTS",
        "does not draw",
    ] {
        assert!(help.contains(word), "{word}");
    }
    for tool in ["create_website", "update_website", "describe_website"] {
        assert!(!help.contains(tool), "{tool}");
    }
    assert!(ok(&appstate, &grant, "help")
        .await
        .contains("website create"));

    let made = said(&appstate, &grant, "website create --name X").await;
    let site = made["website"].as_str().unwrap();
    ok(
        &appstate,
        &grant,
        "mkdir -p s; echo x > s/index.html; echo x > a.js; echo x > about.html; mkdir -p none",
    )
    .await;
    for (script, says) in [
        ("website make".to_string(), "There is: create"),
        ("website create".into(), "needs --name"),
        (
            "website create --name X --drive $DRIVE --parent $DRIVE".into(),
            "not both",
        ),
        (
            format!("website create --name X --drive {table}"),
            "is not a drive",
        ),
        (
            "website create --name X <<< '<title>x</title>'".into(),
            "--file index.html",
        ),
        ("website create --name X a.js".into(), "only .html and .css"),
        (
            "website create --name X about.html".into(),
            "about/index.html",
        ),
        (
            "website create --name X nope.html".into(),
            "no scratch file nope.html",
        ),
        (
            "website create --name X /work/s/index.html".into(),
            "name that directory",
        ),
        (
            "website create --emoji x".into(),
            "website create has no option --emoji. See: website --help",
        ),
        (format!("website update {site}"), "nothing to update"),
        (
            format!("website update {site} --file index.html"),
            "nothing on stdin",
        ),
        (
            format!("website update {site} --remove x.css"),
            "no files yet",
        ),
        (
            format!("website update {table} --name Y"),
            "is not a website",
        ),
        ("website update index.html".into(), "nothing to update"),
        (
            "website update index.html style.css".into(),
            "is not a subject",
        ),
        ("website check".into(), "needs the subject"),
        (
            "website source http://localhost:1/x".into(),
            "not found on this server",
        ),
    ] {
        let error = refused(&appstate, &grant, &script).await;
        assert!(error.contains(says), "{script}: {error}");
    }
    let sites = ok(&appstate, &grant, "query --class website-project").await;
    assert_eq!(sites.lines().count(), 1, "{sites}");
}

#[actix_rt::test]
async fn the_files_only_change_with_the_website_command() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    let (drive, ..) = bakery(&appstate, &grant, true).await;
    let site = said(&appstate, &grant, "website create --name Bakery").await;
    let site = site["website"].as_str().unwrap();
    let before = design(&appstate, site).await;

    let error = refused(&appstate, &grant, &format!("set {site} '{DESIGN}={{}}'")).await;
    assert!(error.contains("website update"), "{error}");
    let writer = Writer::new(&appstate, "http://localhost", &grant).unwrap();
    let edit = json!({"subject": site, "property": DESIGN, "value": "{}"});
    let error = writer.edit(&edit).await.unwrap_err();
    assert!(error.contains("website update"), "{error}");
    let create = json!({"resources": [
        {"@class": PROJECT_CLASS, "@parent": drive, "name": "X", DESIGN: "{}"}
    ]});
    let error = writer.create(&create).await.unwrap_err();
    assert!(error.contains("website update"), "{error}");
    assert_eq!(design(&appstate, site).await, before);

    // Other things about it are like those of anything else.
    let rename = json!({"subject": site, "property": "name", "value": "Baker"});
    writer.edit(&rename).await.unwrap();
}

#[actix_rt::test]
async fn every_change_to_a_website_is_kept_with_its_signer() {
    let appstate = appstate().await;
    let grant = grant(&appstate, true);
    bakery(&appstate, &grant, true).await;
    let site = said(&appstate, &grant, "website create --name Bakery").await;
    let site = site["website"].as_str().unwrap();
    let script = format!(
        "echo '{}' > index.html; website update {site} index.html",
        page("Hi")
    );
    ok(&appstate, &grant, &script).await;

    // The person, who is the last to change it.
    let store = &appstate.store;
    let person = store.get_default_agent().unwrap();
    let mut resource = store.get_resource(&site.into()).await.unwrap();
    resource
        .set(urls::NAME.into(), Value::String("Mine".into()), store)
        .await
        .unwrap();
    let commit = resource
        .sign_pending(&person, store)
        .await
        .unwrap()
        .unwrap();
    crate::mcp::write::submit_commit(&appstate, "http://localhost", commit)
        .await
        .unwrap();

    let history = atomic_lib::envelopes::attribute_history(store, site)
        .await
        .unwrap();
    assert!(history.complete, "{history:?}");
    let signers: Vec<&str> = history
        .attributions
        .iter()
        .map(|change| change.signer.as_str())
        .collect();
    let person = person.subject.to_string();
    assert_eq!(signers, [grant.agent.as_str(), &grant.agent, &person]);
}

/// The app builds these websites in `buildWebsite.test.ts` and has to find the
/// same: a rule of one that is not a rule of the other fails there or here.
#[test]
fn the_app_and_the_server_find_the_same() {
    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        files: website_check::Files,
        problems: Vec<Problem>,
    }
    #[derive(serde::Deserialize)]
    struct Problem {
        level: String,
        file: String,
        says: String,
    }
    let cases: Vec<Case> = serde_json::from_str(include_str!(
        "../../../browser/data-browser/src/chunks/Website/websiteCases.json"
    ))
    .unwrap();

    for Case {
        name,
        files,
        problems,
    } in cases
    {
        let mut left = website_check::problems(&files);
        for Problem { level, file, says } in problems {
            let start = format!("{file}: ");
            let at = left.iter().position(|(found, message)| {
                *found == level && message.starts_with(&start) && message.contains(&says)
            });
            assert!(
                at.is_some(),
                "{name}: no {level} in {file} about {says}, in {left:?}"
            );
            left.remove(at.unwrap());
        }
        assert!(left.is_empty(), "{name}: {left:?}");
    }
}
