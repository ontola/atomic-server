//! Blob-backed immutable manifests/files with lightweight activation state in KV.
//! Single-process mutations are serialized; redb exclusively owns the database file.
//! SaaS can reuse WebsitePackage with object storage and a transactional control-plane DB.
use super::trees::{Method, Operation, Tree};
use crate::{
    errors::AtomicResult,
    website::{address_slug, project_id, WebsiteManifest, WebsitePackage},
    Db,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
static WRITES: Mutex<()> = Mutex::new(());
/// Deployments kept per website, the active one included. Uploading more drops the oldest.
pub const MAX_DEPLOYMENTS: usize = 20;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteState {
    pub project: String,
    pub drive: String,
    pub revision: u64,
    pub active: Option<String>,
    pub deployments: Vec<String>,
    pub history: Vec<Activation>,
    #[serde(default)]
    pub versions: BTreeMap<String, i64>,
    /// Host label of the public address. Set at the first activation and never changed after,
    /// so that renaming the website keeps shared links working.
    #[serde(default)]
    pub label: Option<String>,
}
impl WebsiteState {
    /// The active deployment, or an earlier activated one that is still kept.
    /// Nothing is public while the website is unpublished.
    fn is_public(&self, deployment: &str) -> bool {
        self.active.as_deref().is_some_and(|active| {
            active == deployment
                || (self.deployments.iter().any(|d| d == deployment)
                    && self
                        .history
                        .iter()
                        .any(|h| h.deployment.as_deref() == Some(deployment)))
        })
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activation {
    pub deployment: Option<String>,
    pub actor: String,
    pub at: i64,
}
fn key(id: &str, suffix: &str) -> Vec<u8> {
    format!("website/v1/{id}/{suffix}").into_bytes()
}
/// Index from a public host label to the project id that owns it.
fn label_key(label: &str) -> Vec<u8> {
    format!("website-label/v1/{label}").into_bytes()
}
fn delete(key: Vec<u8>) -> Operation {
    Operation {
        tree: Tree::PluginMeta,
        method: Method::Delete,
        key,
        val: None,
    }
}
fn insert(key: Vec<u8>, val: Vec<u8>) -> Operation {
    Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key,
        val: Some(val),
    }
}
impl Db {
    pub async fn website_put_asset(
        &self,
        project: &str,
        hash: &str,
        bytes: &[u8],
    ) -> AtomicResult<()> {
        if bytes.len() > 2_000_000 || blake3::hash(bytes).to_hex().as_str() != hash {
            return Err("Invalid image hash or image exceeds the 2 MB derivative limit".into());
        }
        let key_bytes = hex::decode(hash).map_err(|e| e.to_string())?;
        self.put_blob(&key_bytes, bytes).await?;
        self.kv.apply_batch(&[insert(
            key(&project_id(project), &format!("assets/{hash}")),
            vec![1],
        )])?;
        self.kv.flush()?;
        Ok(())
    }
    pub async fn website_asset(&self, id: &str, hash: &str) -> AtomicResult<Option<Vec<u8>>> {
        if self
            .kv
            .get(Tree::PluginMeta, &key(id, &format!("assets/{hash}")))?
            .is_none()
        {
            return Ok(None);
        }
        self.get_blob(&hex::decode(hash).map_err(|e| e.to_string())?)
            .await
    }
    pub async fn website_public_asset(
        &self,
        id: &str,
        deployment: Option<&str>,
        path: &str,
    ) -> AtomicResult<Option<(String, Vec<u8>)>> {
        if !crate::website::valid_asset(path) {
            return Ok(None);
        }
        let Some(state) = self.website_state(id)? else {
            return Ok(None);
        };
        let Some(version) = deployment.or(state.active.as_deref()) else {
            return Ok(None);
        };
        if !state.is_public(version) {
            return Ok(None);
        }
        let assets = self.website_deployment_assets(id, version).await?;
        let Some(hash) = assets.get(path) else {
            return Ok(None);
        };
        Ok(self
            .website_asset(id, hash)
            .await?
            .map(|bytes| (version.to_owned(), bytes)))
    }
    /// Image paths and hashes of one deployment, stored as a manifest or a legacy package.
    async fn website_deployment_assets(
        &self,
        id: &str,
        deployment: &str,
    ) -> AtomicResult<BTreeMap<String, String>> {
        let manifest = key(id, &format!("manifests/{deployment}"));
        Ok(if self.kv.get(Tree::PluginMeta, &manifest)?.is_some() {
            self.website_manifest(id, deployment).await?.assets
        } else {
            self.website_package(id, deployment).await?.assets
        })
    }
    /// The project id that owns a public host label.
    pub fn website_id_for_label(&self, label: &str) -> AtomicResult<Option<String>> {
        self.kv
            .get(Tree::PluginMeta, &label_key(label))?
            .map(|id| String::from_utf8(id).map_err(|e| e.to_string().into()))
            .transpose()
    }
    /// `<slug>-<start of the project id>`, taking more of the id while the label is taken.
    /// At most 40 + 1 + 22 characters: the limit of a DNS label.
    fn website_free_label(&self, id: &str, name: &str) -> AtomicResult<String> {
        let slug = address_slug(name);
        for length in 6..=22.min(id.len()) {
            let label = format!("{slug}-{}", &id[..length]);
            if self
                .website_id_for_label(&label)?
                .is_none_or(|owner| owner == id)
            {
                return Ok(label);
            }
        }
        Err("No free public address for this website".into())
    }
    fn website_check_assets(&self, id: &str, package: &WebsitePackage) -> AtomicResult<()> {
        for hash in package.assets.values() {
            let asset = key(id, &format!("assets/{hash}"));
            if self.kv.get(Tree::PluginMeta, &asset)?.is_none() {
                return Err("Upload this project's image blobs before its deployment".into());
            }
        }
        Ok(())
    }
    pub fn website_state(&self, id: &str) -> AtomicResult<Option<WebsiteState>> {
        self.kv
            .get(Tree::PluginMeta, &key(id, "state"))?
            .map(|v| serde_json::from_slice(&v).map_err(Into::into))
            .transpose()
    }
    /// Whether visitors get this website: it is published, its drive is hosted
    /// here, and its resource exists and is not in the Trash, nor is anything
    /// around it. Reads stored rows only, as every public request asks this.
    pub fn website_is_online(&self, id: &str) -> AtomicResult<bool> {
        let Some(site) = self.website_state(id)? else {
            return Ok(false);
        };
        if site.active.is_none() || !self.sync_policy().drive_is_allowed(&site.drive) {
            return Ok(false);
        }
        let Ok(resource) = self.get_resource_shallow(&site.project.as_str().into()) else {
            return Ok(false);
        };
        Ok(!crate::trash::is_in_trash(self, &resource))
    }
    pub async fn website_upload(
        &self,
        project: &str,
        drive: &str,
        package: &WebsitePackage,
    ) -> AtomicResult<WebsiteState> {
        let deployment = package.id()?;
        let id = project_id(project);
        self.website_check_assets(&id, package)?;
        // Complete immutable writes before committing membership and the revision.
        // Failed writes leave the active pointer and history unchanged.
        let manifest = serde_json::to_vec(&package.manifest())?;
        for content in package.files.values() {
            let hash = blake3::hash(content.as_bytes());
            self.put_blob(hash.as_bytes(), content.as_bytes()).await?;
        }
        self.put_blob(blake3::hash(&manifest).as_bytes(), &manifest)
            .await?;
        // Blob reads are async, so list the images of existing deployments before taking the lock.
        let mut images: HashMap<String, Vec<String>> = HashMap::new();
        if let Some(state) = self.website_state(&id)? {
            if state.deployments.len() >= MAX_DEPLOYMENTS {
                for kept in state.deployments {
                    if let Ok(assets) = self.website_deployment_assets(&id, &kept).await {
                        images.insert(kept, assets.into_values().collect());
                    }
                }
            }
        }
        let _lock = WRITES
            .lock()
            .map_err(|_| "Website publication lock failed")?;
        let mut state = self.website_state(&id)?.unwrap_or_else(|| WebsiteState {
            project: project.into(),
            drive: drive.into(),
            ..Default::default()
        });
        if state.project != project || state.drive != drive {
            return Err("Website ownership binding differs".into());
        }
        if state.deployments.contains(&deployment) {
            return Ok(state);
        }
        // Again under the lock: a concurrent upload may have dropped an image with its deployment.
        self.website_check_assets(&id, package)?;
        let mut ops = Vec::new();
        images.insert(
            deployment.clone(),
            package.assets.values().cloned().collect(),
        );
        ops.push(insert(
            key(&id, &format!("manifests/{deployment}")),
            vec![1],
        ));
        state
            .versions
            .insert(deployment.clone(), crate::utils::now());
        state.deployments.push(deployment);
        self.website_drop_oldest(&id, &mut state, &images, &mut ops)?;
        state.revision += 1;
        ops.push(insert(key(&id, "state"), serde_json::to_vec(&state)?));
        self.kv.apply_batch(&ops)?;
        self.kv.flush()?;
        Ok(state)
    }
    /// Keep the newest deployments and always the active one. Removes every record that names
    /// a dropped deployment's blobs, so blob GC can collect the ones nothing else uses.
    fn website_drop_oldest(
        &self,
        id: &str,
        state: &mut WebsiteState,
        images: &HashMap<String, Vec<String>>,
        ops: &mut Vec<Operation>,
    ) -> AtomicResult<()> {
        let mut dropped = Vec::new();
        while state.deployments.len() > MAX_DEPLOYMENTS {
            let Some(oldest) = state
                .deployments
                .iter()
                .position(|d| state.active.as_ref() != Some(d))
            else {
                break;
            };
            let old = state.deployments.remove(oldest);
            state.versions.remove(&old);
            ops.push(delete(key(id, &format!("manifests/{old}"))));
            ops.push(delete(key(id, &format!("packages/{old}"))));
            let files = key(id, &format!("files/{old}/"));
            for entry in self.kv.scan_prefix(Tree::PluginMeta, &files) {
                ops.push(delete(entry?.0));
            }
            dropped.push(old);
        }
        // An image can be shared between deployments. When the images of a kept deployment
        // are unknown (unreadable, or uploaded since they were listed), keep all of them.
        let Some(kept) = state
            .deployments
            .iter()
            .map(|d| images.get(d))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(());
        };
        let used: HashSet<&String> = kept.into_iter().flatten().collect();
        for hash in dropped.iter().filter_map(|d| images.get(d)).flatten() {
            if !used.contains(hash) {
                ops.push(delete(key(id, &format!("assets/{hash}"))));
            }
        }
        Ok(())
    }
    /// `name` is the website's current name. It is only used for the first activation's address.
    pub fn website_activate(
        &self,
        id: &str,
        expected_revision: u64,
        deployment: Option<String>,
        actor: &str,
        name: &str,
    ) -> AtomicResult<Option<WebsiteState>> {
        let _lock = WRITES
            .lock()
            .map_err(|_| "Website publication lock failed")?;
        let mut state = self
            .website_state(id)?
            .ok_or("Website has no uploaded deployment")?;
        if state.revision != expected_revision {
            return Ok(None);
        }
        if deployment
            .as_ref()
            .is_some_and(|d| !state.deployments.contains(d))
        {
            return Err("Deployment does not belong to this website".into());
        }
        let mut ops = Vec::new();
        if deployment.is_some() && state.label.is_none() {
            let label = self.website_free_label(id, name)?;
            ops.push(insert(label_key(&label), id.into()));
            state.label = Some(label);
        }
        state.active = deployment.clone();
        state.history.push(Activation {
            deployment,
            actor: actor.into(),
            at: crate::utils::now(),
        });
        if state.history.len() > 100 {
            state.history.remove(0);
        }
        state.revision += 1;
        ops.push(insert(key(id, "state"), serde_json::to_vec(&state)?));
        self.kv.apply_batch(&ops)?;
        self.kv.flush()?;
        Ok(Some(state))
    }
    pub async fn website_package(
        &self,
        id: &str,
        deployment: &str,
    ) -> AtomicResult<WebsitePackage> {
        if self
            .kv
            .get(
                Tree::PluginMeta,
                &key(id, &format!("manifests/{deployment}")),
            )?
            .is_some()
        {
            let manifest = self.website_manifest(id, deployment).await?;
            let mut files = std::collections::BTreeMap::new();
            for (path, hash) in manifest.files {
                files.insert(
                    path,
                    String::from_utf8(self.website_verified_blob(&hash).await?)
                        .map_err(|e| e.to_string())?,
                );
            }
            return Ok(WebsitePackage {
                version: 1,
                files,
                assets: manifest.assets,
                metadata: manifest.metadata,
            });
        }
        let bytes = self
            .kv
            .get(
                Tree::PluginMeta,
                &key(id, &format!("packages/{deployment}")),
            )?
            .ok_or("Website deployment is missing")?;
        let package: WebsitePackage = serde_json::from_slice(&bytes)?;
        if blake3::hash(&serde_json::to_vec(&package)?)
            .to_hex()
            .as_str()
            != deployment
        {
            return Err("Website package integrity check failed".into());
        }
        Ok(package)
    }
    async fn website_verified_blob(&self, hash: &str) -> AtomicResult<Vec<u8>> {
        let bytes = self
            .get_blob(&hex::decode(hash).map_err(|e| e.to_string())?)
            .await?
            .ok_or("Website blob is missing")?;
        if blake3::hash(&bytes).to_hex().as_str() != hash {
            return Err("Website blob integrity check failed".into());
        }
        Ok(bytes)
    }
    async fn website_manifest(&self, id: &str, deployment: &str) -> AtomicResult<WebsiteManifest> {
        if self
            .kv
            .get(
                Tree::PluginMeta,
                &key(id, &format!("manifests/{deployment}")),
            )?
            .is_none()
        {
            return Err("Website deployment does not belong to project".into());
        }
        Ok(serde_json::from_slice(
            &self.website_verified_blob(deployment).await?,
        )?)
    }
    /// Whether a version was built as pages without scripts (`planning/website-pages.md`).
    pub async fn website_is_scriptless(&self, id: &str, deployment: &str) -> bool {
        self.website_manifest(id, deployment)
            .await
            .ok()
            .and_then(|manifest| manifest.metadata)
            .is_some_and(|metadata| metadata["renderer"] == "atomic-pages-v1")
    }
    async fn website_file(
        &self,
        id: &str,
        deployment: &str,
        path: &str,
    ) -> AtomicResult<Option<(String, Vec<u8>)>> {
        if self
            .kv
            .get(
                Tree::PluginMeta,
                &key(id, &format!("manifests/{deployment}")),
            )?
            .is_some()
        {
            let manifest = self.website_manifest(id, deployment).await?;
            return match manifest.files.get(path) {
                Some(hash) => Ok(Some((
                    deployment.into(),
                    self.website_verified_blob(hash).await?,
                ))),
                None => Ok(None),
            };
        }
        Ok(self
            .kv
            .get(
                Tree::PluginMeta,
                &key(id, &format!("files/{deployment}/{path}")),
            )?
            .map(|bytes| (deployment.into(), bytes)))
    }
    /// Versioned assets keep a page on one release during concurrent activation.
    /// Merely uploading an ID never makes that version public; unpublish hides all versions.
    pub async fn website_public_version_file(
        &self,
        id: &str,
        deployment: &str,
        path: &str,
    ) -> AtomicResult<Option<(String, Vec<u8>)>> {
        if !crate::website::valid_path(path) {
            return Ok(None);
        }
        let Some(state) = self.website_state(id)? else {
            return Ok(None);
        };
        if !state.is_public(deployment) {
            return Ok(None);
        }
        self.website_file(id, deployment, path).await
    }
    /// Only an active project can expose files. Private uploaded releases have no public path.
    pub async fn website_public_file(
        &self,
        id: &str,
        path: &str,
    ) -> AtomicResult<Option<(String, Vec<u8>)>> {
        if !crate::website::valid_path(path) {
            return Ok(None);
        }
        let Some(active) = self.website_state(id)?.and_then(|s| s.active) else {
            return Ok(None);
        };
        self.website_file(id, &active, path).await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn manifests_are_blobs_and_legacy_packages_remain_readable() {
        let db = Db::init_temp("website_manifest").await.unwrap();
        let package = WebsitePackage {
            version: 1,
            files: [("index.html".into(), "Hello".into())].into(),
            assets: Default::default(),
            metadata: Some(serde_json::json!({"private": "authoring"})),
        };
        let id = project_id("project");
        let uploaded = db
            .website_upload("project", "drive", &package)
            .await
            .unwrap();
        let deployment = package.id().unwrap();
        assert_eq!(uploaded.versions.len(), 1);
        assert!(db
            .kv
            .get(
                Tree::PluginMeta,
                &key(&id, &format!("packages/{deployment}"))
            )
            .unwrap()
            .is_none());
        assert!(db
            .kv
            .get(
                Tree::PluginMeta,
                &key(&id, &format!("files/{deployment}/index.html"))
            )
            .unwrap()
            .is_none());
        let manifest = db.website_verified_blob(&deployment).await.unwrap();
        assert_eq!(manifest, serde_json::to_vec(&package.manifest()).unwrap());
        assert_eq!(
            db.website_verified_blob(blake3::hash(b"Hello").to_hex().as_str())
                .await
                .unwrap(),
            b"Hello"
        );
        assert!(db
            .website_package(&project_id("other"), &deployment)
            .await
            .is_err());
        let duplicate = db
            .website_upload("project", "drive", &package)
            .await
            .unwrap();
        assert_eq!(duplicate.revision, uploaded.revision);
        assert_eq!(duplicate.versions, uploaded.versions);
        assert_eq!(
            db.website_package(&id, &deployment).await.unwrap().metadata,
            package.metadata
        );
        let legacy = WebsitePackage {
            metadata: None,
            ..package
        };
        let bytes = serde_json::to_vec(&legacy).unwrap();
        let legacy_id = blake3::hash(&bytes).to_hex().to_string();
        db.kv
            .insert(
                Tree::PluginMeta,
                &key(&id, &format!("packages/{legacy_id}")),
                &bytes,
            )
            .unwrap();
        assert_eq!(
            db.website_package(&id, &legacy_id).await.unwrap().files,
            legacy.files
        );
    }
    #[tokio::test]
    async fn upload_activate_rollback_unpublish_and_stale_writers() {
        let db = Db::init_temp("website_deployment").await.unwrap();
        let mut package = WebsitePackage {
            version: 1,
            assets: Default::default(),
            metadata: None,
            files: std::collections::BTreeMap::from([("index.html".into(), "First".into())]),
        };
        let id = project_id("project");
        let uploaded = db
            .website_upload("project", "drive", &package)
            .await
            .unwrap();
        assert!(db
            .website_public_file(&id, "index.html")
            .await
            .unwrap()
            .is_none());
        assert!(db
            .website_public_version_file(&id, &uploaded.deployments[0], "index.html")
            .await
            .unwrap()
            .is_none());
        let first = uploaded.deployments[0].clone();
        let published = db
            .website_activate(&id, uploaded.revision, Some(first.clone()), "owner", "Site")
            .unwrap()
            .unwrap();
        assert!(db
            .website_activate(&id, uploaded.revision, None, "stale", "Site")
            .unwrap()
            .is_none());
        package.files.insert("index.html".into(), "Second".into());
        let next = db
            .website_upload("project", "drive", &package)
            .await
            .unwrap();
        assert_eq!(
            db.website_public_file(&id, "index.html")
                .await
                .unwrap()
                .unwrap()
                .1,
            b"First"
        );
        assert!(db
            .website_public_version_file(&id, &next.deployments[1], "index.html")
            .await
            .unwrap()
            .is_none());
        let second = db
            .website_activate(
                &id,
                next.revision,
                Some(next.deployments[1].clone()),
                "owner",
                "Site",
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            db.website_public_file(&id, "index.html")
                .await
                .unwrap()
                .unwrap()
                .1,
            b"Second"
        );
        let rollback = db
            .website_activate(&id, second.revision, Some(first), "owner", "Site")
            .unwrap()
            .unwrap();
        assert_eq!(
            db.website_public_file(&id, "index.html")
                .await
                .unwrap()
                .unwrap()
                .1,
            b"First"
        );
        assert!(db
            .website_upload("project", "different drive", &package)
            .await
            .is_err());
        package.files.insert("../escape.js".into(), "Bad".into());
        assert!(db
            .website_upload("project", "drive", &package)
            .await
            .is_err());
        assert_eq!(
            db.website_state(&id).unwrap().unwrap().revision,
            rollback.revision
        );
        db.website_activate(&id, rollback.revision, None, "owner", "Site")
            .unwrap()
            .unwrap();
        assert!(db
            .website_public_file(&id, "index.html")
            .await
            .unwrap()
            .is_none());
        assert_eq!(published.history.len(), 1);
    }
    fn page(text: &str) -> WebsitePackage {
        WebsitePackage {
            version: 1,
            assets: Default::default(),
            metadata: None,
            files: [("index.html".into(), text.into())].into(),
        }
    }
    /// Upload and activate in one step, as the browser's Publish does.
    async fn publish(db: &Db, project: &str, name: &str, package: &WebsitePackage) -> WebsiteState {
        let state = db.website_upload(project, "drive", package).await.unwrap();
        db.website_activate(
            &project_id(project),
            state.revision,
            Some(package.id().unwrap()),
            "owner",
            name,
        )
        .unwrap()
        .unwrap()
    }
    #[tokio::test]
    async fn address_label_is_fixed_at_first_activation_and_unique() {
        let db = Db::init_temp("website_label").await.unwrap();
        let id = project_id("project");
        let uploaded = db
            .website_upload("project", "drive", &page("First"))
            .await
            .unwrap();
        assert_eq!(uploaded.label, None);
        // Another website already has the short label.
        let short = format!("my-bakery-{}", &id[..6]);
        db.kv
            .insert(Tree::PluginMeta, &label_key(&short), b"other")
            .unwrap();
        let label = Some(format!("my-bakery-{}", &id[..7]));
        assert_eq!(
            publish(&db, "project", "My Bakery", &page("First"))
                .await
                .label,
            label
        );
        let renamed = publish(&db, "project", "Renamed", &page("Second")).await;
        assert_eq!(renamed.label, label);
        let hidden = db
            .website_activate(&id, renamed.revision, None, "owner", "Renamed")
            .unwrap()
            .unwrap();
        assert_eq!(hidden.label, label);
        assert_eq!(
            db.website_id_for_label(label.as_deref().unwrap()).unwrap(),
            Some(id.clone())
        );
        assert_eq!(
            db.website_id_for_label(&short).unwrap().as_deref(),
            Some("other")
        );
        assert_eq!(db.website_id_for_label("unknown").unwrap(), None);

        // The longest slug still fits in a DNS label when almost every length is taken.
        let slug = "a".repeat(40);
        for length in 6..22 {
            let taken = label_key(&format!("{slug}-{}", &id[..length]));
            db.kv.insert(Tree::PluginMeta, &taken, b"other").unwrap();
        }
        assert_eq!(db.website_free_label(&id, &slug).unwrap().len(), 63);
    }
    #[tokio::test]
    async fn active_site_without_a_label_gets_one_at_its_next_activation() {
        let db = Db::init_temp("website_label_legacy").await.unwrap();
        let id = project_id("project");
        let state = publish(&db, "project", "Bakery", &page("First")).await;
        // As stored before labels existed.
        let mut old = serde_json::to_value(&state).unwrap();
        old.as_object_mut().unwrap().remove("label");
        db.kv
            .insert(
                Tree::PluginMeta,
                &key(&id, "state"),
                &serde_json::to_vec(&old).unwrap(),
            )
            .unwrap();
        assert_eq!(db.website_state(&id).unwrap().unwrap().label, None);
        let next = publish(&db, "project", "Bakery", &page("Second")).await;
        assert_eq!(next.label, Some(format!("bakery-{}", &id[..6])));
    }
    #[tokio::test]
    async fn publishing_keeps_the_newest_twenty_deployments() {
        let db = Db::init_temp("website_retention").await.unwrap();
        let id = project_id("project");
        let mut ids = Vec::new();
        let mut revision = 0;
        for n in 0..25 {
            let package = page(&format!("Version {n}"));
            let state = publish(&db, "project", "Site", &package).await;
            // One for the upload, one for the activation.
            assert_eq!(state.revision, revision + 2);
            revision = state.revision;
            ids.push(package.id().unwrap());
        }
        let state = db.website_state(&id).unwrap().unwrap();
        assert_eq!(state.active.as_ref(), ids.last());
        assert_eq!(state.deployments, ids[5..]);
        assert_eq!(state.versions.len(), MAX_DEPLOYMENTS);
        // The history still names a dropped deployment, but nothing of it is served.
        assert!(state
            .history
            .iter()
            .any(|h| h.deployment.as_ref() == Some(&ids[0])));
        assert!(db
            .website_public_version_file(&id, &ids[0], "index.html")
            .await
            .unwrap()
            .is_none());
        let image = format!("assets/{}.webp", "a".repeat(64));
        assert!(db
            .website_public_asset(&id, Some(&ids[0]), &image)
            .await
            .unwrap()
            .is_none());
        assert!(db
            .website_public_version_file(&id, &ids[5], "index.html")
            .await
            .unwrap()
            .is_some());
        assert!(db
            .website_activate(&id, revision, Some(ids[0].clone()), "owner", "Site")
            .is_err());

        // An active deployment stays, also when it is the oldest.
        db.website_activate(&id, revision, Some(ids[5].clone()), "owner", "Site")
            .unwrap()
            .unwrap();
        // Records of a deployment stored before manifests were blobs go with it.
        let legacy = [
            format!("packages/{}", ids[6]),
            format!("files/{}/index.html", ids[6]),
        ];
        for suffix in &legacy {
            db.kv
                .insert(Tree::PluginMeta, &key(&id, suffix), b"x")
                .unwrap();
        }
        let next = page("Version 25");
        let state = db.website_upload("project", "drive", &next).await.unwrap();
        assert_eq!(state.revision, revision + 2);
        assert_eq!(state.deployments.len(), MAX_DEPLOYMENTS);
        assert_eq!(state.deployments[..2], [ids[5].clone(), ids[7].clone()]);
        for suffix in &legacy {
            let stored = db.kv.get(Tree::PluginMeta, &key(&id, suffix)).unwrap();
            assert!(stored.is_none(), "{suffix}");
        }
        assert_eq!(
            db.website_public_file(&id, "index.html")
                .await
                .unwrap()
                .unwrap()
                .1,
            b"Version 5"
        );
        // Uploading a kept version again changes nothing.
        let again = db.website_upload("project", "drive", &next).await.unwrap();
        assert_eq!(again.revision, state.revision);
        assert_eq!(again.deployments, state.deployments);
    }
}
