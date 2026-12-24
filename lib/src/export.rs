//! CSV export of a Table: its rows, with the columns in the order the Table's
//! class lists them. The server's `/export` endpoint and the browser's client
//! database (for a drive no server hosts) both call this, so they give the
//! same file.

use std::collections::HashMap;

use crate::agents::ForAgent;
use crate::db::drive_prefix_from_subject;
use crate::errors::AtomicResult;
use crate::storelike::Query;
use crate::values::SubResource;
use crate::{urls, Db, Resource, Storelike, Subject, Value};

/// A Table as CSV, and the Table's name to make a filename from.
pub struct CsvExport {
    pub name: String,
    pub csv: String,
}

pub struct CsvExporter<'a> {
    pub store: &'a Db,
    pub agent: &'a ForAgent,
    /// Write a referenced resource as its name instead of its subject.
    pub display_refs_as_name: bool,
}

impl CsvExporter<'_> {
    pub async fn resource_to_csv(&self, subject: &Subject) -> AtomicResult<CsvExport> {
        tracing::debug!("Exporting resource to CSV: {}", subject);
        let resource = self
            .store
            .get_resource_extended(subject, false, self.agent)
            .await?
            .to_single();

        let binding = resource.get_classes(self.store).await?;

        let classes: Vec<&str> = binding.iter().map(|c| c.subject.as_str()).collect();

        // Check the classes of the resource to determine how to export it.
        if classes.contains(&urls::TABLE) {
            let prop_order = self.get_prop_order_from_table(&resource).await?;

            let csv = self
                .build_csv_from_children(&resource, Some(prop_order))
                .await?;
            let Ok(Value::String(name)) = resource.get(urls::NAME) else {
                return Err("Resource does not have a name".into());
            };

            Ok(CsvExport {
                name: name.clone(),
                csv,
            })
        } else {
            Err("Resource does not have any supported classes".into())
        }
    }

    async fn get_prop_order_from_table(&self, resource: &Resource) -> AtomicResult<Vec<String>> {
        let class_value = resource.get(urls::CLASSTYPE_PROP)?;

        let propvals = match class_value {
            Value::AtomicUrl(subject) => self
                .store
                .get_resource_extended(&subject.clone(), false, self.agent)
                .await?
                .to_single()
                .get_propvals()
                .clone(),
            Value::NestedResource(nested) => match nested {
                SubResource::Subject(subject) => self
                    .store
                    .get_resource_extended(&subject.clone(), false, self.agent)
                    .await?
                    .to_single()
                    .get_propvals()
                    .clone(),
                SubResource::Nested(props) => props.clone(),
            },
            _ => return Err("Resource does not have any supported classtype".into()),
        };

        let mut requires = Value::ResourceArray(vec![]);
        if let Some(req) = propvals.get(urls::REQUIRES) {
            requires = req.clone();
        }

        let mut recommends = Value::ResourceArray(vec![]);
        if let Some(rec) = propvals.get(urls::RECOMMENDS) {
            recommends = rec.clone();
        }

        match (requires, recommends) {
            (Value::ResourceArray(requires), Value::ResourceArray(recommends)) => {
                let mut order = vec![];
                for value in requires.iter().chain(recommends.iter()) {
                    match value {
                        SubResource::Subject(subject) => {
                            order.push(subject.to_string());
                        }
                        SubResource::Nested(_) => {}
                    }
                }

                Ok(order)
            }
            _ => Err("Requires and Recommends must be arrays".into()),
        }
    }

    async fn build_csv_from_children(
        &self,
        resource: &Resource,
        prop_order: Option<Vec<String>>,
    ) -> AtomicResult<String> {
        let query = Query {
            property: Some(urls::PARENT.into()),
            value: Some(Value::String(resource.get_subject().to_string())),
            filters: Vec::new(),
            limit: None,
            start_val: None,
            end_val: None,
            offset: 0,
            sort_by: Some(urls::CREATED_AT.into()),
            sort_desc: false,
            include_external: false,
            include_nested: true,
            exclude_trashed: false,
            for_agent: self.agent.clone(),
            // Indexed queries must be drive-scoped. Same derivation as the
            // forms and collections paths: the resource's `drive` propval,
            // else the prefix of its subject.
            drive: Some(
                resource
                    .get_drive()
                    .unwrap_or_else(|| drive_prefix_from_subject(resource.get_subject())),
            ),
            aggregation: None,
            count_limit: None,
            expression_filters: Vec::new(),
        };

        let results = self.store.query(&query).await?;
        let mut body_csv = String::new();
        let mut encountered_properties = prop_order.unwrap_or_default();

        for item in results.resources.iter() {
            let mut line_vec: Vec<String> = vec![String::new(); encountered_properties.len()];
            line_vec.insert(0, escape_csv_value(item.get_subject().to_string()));

            for (prop, value) in item.get_propvals().iter() {
                // Bookkeeping, not data: a row a browser wrote carries its
                // Loro bytes and genesis signature as propvals.
                if [
                    urls::PARENT,
                    urls::LAST_COMMIT,
                    urls::LORO_UPDATE,
                    urls::GENESIS,
                ]
                .contains(&prop.as_str())
                {
                    continue;
                }

                let fixed_value = escape_csv_value(self.value_to_string(value).await);

                if let Some(index) = encountered_properties.iter().position(|p| p == prop) {
                    line_vec[index + 1] = fixed_value;
                } else {
                    encountered_properties.push(prop.clone());
                    line_vec.push(fixed_value);
                }
            }

            let line = line_vec.join(",");
            body_csv.push_str(&format!("\n{}", line));
        }

        let header = self
            .create_csv_header_from_props(&encountered_properties)
            .await?;
        let csv = format!("{}{}", header, body_csv);

        Ok(csv)
    }

    async fn create_csv_header_from_props(&self, props: &[String]) -> AtomicResult<String> {
        let mut header = "subject".to_string();
        for prop in props.iter() {
            let name: String = if let Ok(resource_response) = self
                .store
                .get_resource_extended(&prop.clone().into(), true, self.agent)
                .await
            {
                resource_response
                    .to_single()
                    .get(urls::SHORTNAME)?
                    .to_string()
            } else {
                prop.to_string()
            };
            header.push_str(&format!(",{}", escape_csv_value(name)));
        }

        Ok(header)
    }

    async fn value_to_string(&self, value: &Value) -> String {
        match value {
            Value::Timestamp(ts) => rfc3339_from_millis(*ts).unwrap_or_else(|| ts.to_string()),
            Value::ResourceArray(values) => {
                let mut names = Vec::new();
                for v in values {
                    match v {
                        SubResource::Subject(subject) => {
                            names.push(self.get_name_from_subject(subject.as_str()).await)
                        }
                        SubResource::Nested(nested) => {
                            names.push(self.get_name_from_propvals(nested, "".to_string()))
                        }
                    }
                }
                names.join(", ")
            }
            Value::AtomicUrl(subject) => self.get_name_from_subject(subject.as_str()).await,
            _ => value.to_string(),
        }
    }

    async fn get_name_from_subject(&self, subject: &str) -> String {
        let Ok(resource_response) = self
            .store
            .get_resource_extended(&subject.into(), true, self.agent)
            .await
        else {
            return subject.to_string();
        };

        let resource = resource_response.to_single();

        self.get_name_from_propvals(resource.get_propvals(), resource.get_subject().to_string())
    }

    fn get_name_from_propvals(&self, propvals: &HashMap<String, Value>, subject: String) -> String {
        if !self.display_refs_as_name {
            return subject;
        }

        if let Some(value) = propvals.get(urls::DOWNLOAD_URL) {
            return value.to_string();
        }
        if let Some(value) = propvals.get(urls::NAME) {
            return value.to_string();
        }
        if let Some(value) = propvals.get(urls::SHORTNAME) {
            return value.to_string();
        }
        if let Some(value) = propvals.get(urls::FILENAME) {
            return value.to_string();
        }

        subject
    }
}

/// A Unix timestamp in milliseconds as RFC 3339 in UTC, the way
/// `chrono::DateTime::<Utc>::to_rfc3339` writes it
/// (`2023-03-20T12:34:56.789+00:00`; no fraction when it is zero). `None`
/// outside the years 0 to 9999.
pub fn rfc3339_from_millis(ms: i64) -> Option<String> {
    let seconds = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let secs_of_day = seconds.rem_euclid(86_400);

    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);

    if !(0..=9999).contains(&year) {
        return None;
    }

    let fraction = if millis == 0 {
        String::new()
    } else {
        format!(".{millis:03}")
    };

    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}{fraction}+00:00",
        secs_of_day / 3600,
        secs_of_day / 60 % 60,
        secs_of_day % 60,
    ))
}

/// One CSV field. Text a spreadsheet would read as a formula (it starts
/// with `=`, `+`, `-`, `@`, a tab or a carriage return) gets a leading
/// `'`, so it opens as the text it is; a plain number such as `-5` is
/// left alone. A field holding a quote, a comma or a line break is
/// quoted, with its quotes doubled.
fn escape_csv_value(value: String) -> String {
    let is_number = value.parse::<f64>().is_ok_and(f64::is_finite);
    let value = if value.starts_with(['=', '+', '-', '@', '\t', '\r']) && !is_number {
        format!("'{value}")
    } else {
        value
    };

    if value.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::init_store;

    #[test]
    fn csv_fields_are_quoted_and_never_open_as_formulas() {
        let escape = |value: &str| escape_csv_value(value.to_string());

        // Text that a spreadsheet would evaluate is marked as text.
        assert_eq!(escape("=1+1"), "'=1+1");
        assert_eq!(escape("+1+1"), "'+1+1");
        assert_eq!(escape("-1+1"), "'-1+1");
        assert_eq!(escape("@name"), "'@name");
        assert_eq!(escape("\tx"), "'\tx");
        assert_eq!(escape("\rx"), "\"'\rx\"");
        assert_eq!(escape("=a,b"), "\"'=a,b\"");
        // Numbers stay numbers.
        assert_eq!(escape("-5"), "-5");
        assert_eq!(escape("+5"), "+5");
        assert_eq!(escape("-1.5e3"), "-1.5e3");
        assert_eq!(escape("-inf"), "'-inf");
        // Quoting: quotes, commas and both line breaks.
        assert_eq!(escape("a\"b"), "\"a\"\"b\"");
        assert_eq!(escape("a,b"), "\"a,b\"");
        assert_eq!(escape("a\nb"), "\"a\nb\"");
        assert_eq!(escape("a\rb"), "\"a\rb\"");
        // Ordinary text is untouched.
        assert_eq!(escape("plain text"), "plain text");
        assert_eq!(escape("a-b=c"), "a-b=c");
        assert_eq!(escape(""), "");
    }

    #[test]
    fn timestamps_are_written_as_rfc3339() {
        assert_eq!(
            rfc3339_from_millis(0).as_deref(),
            Some("1970-01-01T00:00:00+00:00")
        );
        assert_eq!(
            rfc3339_from_millis(1_679_315_696_789).as_deref(),
            Some("2023-03-20T12:34:56.789+00:00")
        );
        // A leap day, and a time before 1970.
        assert_eq!(
            rfc3339_from_millis(951_782_400_000).as_deref(),
            Some("2000-02-29T00:00:00+00:00")
        );
        assert_eq!(
            rfc3339_from_millis(-1).as_deref(),
            Some("1969-12-31T23:59:59.999+00:00")
        );
        assert_eq!(rfc3339_from_millis(i64::MAX), None);
    }

    /// Exporting a Table runs a `parent` query for its rows. Indexed queries
    /// must be drive-scoped, so this fails with "Indexed queries require a
    /// drive scope" if the exporter leaves `Query::drive` unset.
    #[tokio::test]
    async fn exports_table_rows_to_csv() {
        let store = init_store().await;

        let mut property = Resource::new_instance(urls::PROPERTY, &store)
            .await
            .unwrap();
        property
            .set(urls::SHORTNAME.into(), Value::Slug("email".into()), &store)
            .await
            .unwrap();
        property
            .set(
                urls::DESCRIPTION.into(),
                Value::Markdown("An email address".into()),
                &store,
            )
            .await
            .unwrap();
        property
            .set(
                urls::DATATYPE_PROP.into(),
                Value::AtomicUrl(urls::STRING.into()),
                &store,
            )
            .await
            .unwrap();
        property.save_locally(&store).await.unwrap();
        let property_subject = property.get_subject().to_string();

        let mut class = Resource::new_instance(urls::CLASS, &store).await.unwrap();
        class
            .set(
                urls::SHORTNAME.into(),
                Value::Slug("contact".into()),
                &store,
            )
            .await
            .unwrap();
        class
            .set(
                urls::DESCRIPTION.into(),
                Value::Markdown("A contact".into()),
                &store,
            )
            .await
            .unwrap();
        class
            .set(
                urls::REQUIRES.into(),
                Value::ResourceArray(vec![property_subject.clone().into()]),
                &store,
            )
            .await
            .unwrap();
        class.save_locally(&store).await.unwrap();
        let class_subject = class.get_subject().to_string();

        let mut table = Resource::new_instance(urls::TABLE, &store).await.unwrap();
        table
            .set(urls::NAME.into(), Value::String("Contacts".into()), &store)
            .await
            .unwrap();
        table
            .set(
                urls::CLASSTYPE_PROP.into(),
                Value::AtomicUrl(class_subject.clone().into()),
                &store,
            )
            .await
            .unwrap();
        table.save_locally(&store).await.unwrap();
        let table_subject = table.get_subject().clone();

        for email in ["alice@example.com", "bob@example.com"] {
            let mut row = Resource::new_instance(&class_subject, &store)
                .await
                .unwrap();
            row.set(
                urls::PARENT.into(),
                Value::AtomicUrl(table_subject.clone()),
                &store,
            )
            .await
            .unwrap();
            row.set(
                property_subject.clone(),
                Value::String(email.into()),
                &store,
            )
            .await
            .unwrap();
            row.save_locally(&store).await.unwrap();
        }

        let exporter = CsvExporter {
            store: &store,
            agent: &ForAgent::Sudo,
            display_refs_as_name: false,
        };

        let CsvExport { name, csv } = exporter.resource_to_csv(&table_subject).await.unwrap();

        assert_eq!(name, "Contacts");
        let mut lines = csv.lines();
        let header = lines.next().unwrap();
        assert!(header.starts_with("subject,email"), "{header}");
        let rows: Vec<&str> = lines.collect();
        assert_eq!(rows.len(), 2, "one CSV line per table row: {csv}");
        assert!(csv.contains("alice@example.com"), "{csv}");
        assert!(csv.contains("bob@example.com"), "{csv}");
    }
}
