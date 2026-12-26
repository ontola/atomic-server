//! Which agent the embedded node acts as, and the secrets of the other
//! accounts on this device.
//!
//! The webview stores its keys non-extractable, so it cannot hand a secret over
//! a second time when the person switches back to an account. The node keeps it
//! instead, in a file beside its config, which holds the secret of the agent in
//! use the same way: readable by the owner only. Never returned to the webview.

use crate::mcp_store::{read_list, write_list};
use atomic_lib::{agents::Agent, config::read_config, identifiers::canonicalize_scheme, Db};
use std::path::{Path, PathBuf};

fn file(config_file: &Path) -> PathBuf {
  config_file.with_file_name("kept-agents.json")
}

fn is_agent(secret: &str, subject: &str) -> bool {
  Agent::from_secret(secret)
    .is_ok_and(|a| canonicalize_scheme(&a.subject.to_string()) == canonicalize_scheme(subject))
}

/// Act as the agent of `secret`, also after a restart. The secret of the agent
/// it replaces is kept first when that is one of the `kept` accounts, so a
/// failure in between never loses it.
pub async fn adopt(
  store: &Db,
  config_file: &Path,
  secret: String,
  kept: &[String],
) -> Result<(), String> {
  use atomic_lib::Storelike;

  let mut config =
    read_config(Some(config_file)).map_err(|e| format!("Could not read the node config: {e}"))?;
  let leaving = std::mem::replace(&mut config.shared.agent_secret, secret.clone());
  let file = file(config_file);
  let mut secrets: Vec<String> = read_list(&file)?;

  if !secrets.contains(&leaving) && kept.iter().any(|subject| is_agent(&leaving, subject)) {
    secrets.push(leaving.clone());
    write_list(&file, &secrets)?;
  }

  store
    .load_agent_from_secret(&secret)
    .await
    .map_err(|e| format!("Could not adopt that agent: {e}"))?;
  let agent = store.get_default_agent().map_err(|e| e.to_string())?;
  config.shared.initial_drive = agent.initial_drive.map(|d| d.to_string());

  if let Err(e) = config.save(config_file) {
    let _ = store.load_agent_from_secret(&leaving).await;

    return Err(format!("Could not persist the node agent: {e}"));
  }

  println!("[identity] the local node now acts as the signed-in agent");

  forget(config_file, &agent.subject.to_string())
}

/// False when no secret is held for `subject`.
pub async fn adopt_kept(
  store: &Db,
  config_file: &Path,
  subject: &str,
  kept: &[String],
) -> Result<bool, String> {
  let config =
    read_config(Some(config_file)).map_err(|e| format!("Could not read the node config: {e}"))?;

  // After "Add account" the node still acts as the account that was left.
  if is_agent(&config.shared.agent_secret, subject) {
    return Ok(true);
  }

  let secrets: Vec<String> = read_list(&file(config_file))?;

  match secrets.into_iter().find(|s| is_agent(s, subject)) {
    Some(secret) => adopt(store, config_file, secret, kept).await.map(|_| true),
    None => Ok(false),
  }
}

/// Delete the kept secret of `subject`. The agent in use stays in the config.
pub fn forget(config_file: &Path, subject: &str) -> Result<(), String> {
  let file = file(config_file);
  let mut secrets: Vec<String> = read_list(&file)?;
  let before = secrets.len();
  secrets.retain(|secret| !is_agent(secret, subject));

  if secrets.len() == before {
    return Ok(());
  }

  write_list(&file, &secrets)
}

#[cfg(test)]
mod tests {
  use super::*;
  use atomic_lib::{
    config::{Config, SharedConfig},
    Storelike,
  };

  struct Node {
    store: Db,
    config_file: PathBuf,
  }

  impl Node {
    async fn acting_as(name: &str, agent: &Agent) -> Self {
      let store = Db::init_temp(name).await.unwrap();
      let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
      let _ = std::fs::remove_dir_all(&dir);
      let config_file = dir.join("config.toml");
      let secret = agent.build_secret().unwrap();
      store.load_agent_from_secret(&secret).await.unwrap();
      Config {
        shared: SharedConfig {
          agent_secret: secret,
          initial_drive: None,
        },
        client: None,
      }
      .save(&config_file)
      .unwrap();

      Self { store, config_file }
    }

    /// The agent the node signs as, which must also be the one in its config.
    fn acts_as(&self, agent: &Agent) -> bool {
      let config = read_config(Some(&self.config_file)).unwrap();
      let subject = agent.subject.to_string();

      self.store.get_default_agent().unwrap().subject == agent.subject
        && is_agent(&config.shared.agent_secret, &subject)
    }

    fn holds(&self) -> Vec<String> {
      read_list(&file(&self.config_file)).unwrap()
    }
  }

  fn agents() -> (Agent, Agent) {
    (Agent::new(None).unwrap(), Agent::new(None).unwrap())
  }

  #[tokio::test]
  async fn switches_between_kept_accounts() {
    let (a, b) = agents();
    let (a_id, b_id) = (a.subject.to_string(), b.subject.to_string());
    let both = [a_id.clone(), b_id.clone()];
    let node = Node::acting_as("kept_switch", &a).await;

    adopt(
      &node.store,
      &node.config_file,
      b.build_secret().unwrap(),
      std::slice::from_ref(&a_id),
    )
    .await
    .unwrap();
    assert!(node.acts_as(&b));
    assert_eq!(node.holds(), [a.build_secret().unwrap()]);

    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let mode = std::fs::metadata(file(&node.config_file))
        .unwrap()
        .permissions()
        .mode();
      assert_eq!(mode & 0o777, 0o600);
    }

    let legacy = atomic_lib::identifiers::to_legacy_scheme(&a_id);
    assert!(adopt_kept(&node.store, &node.config_file, &legacy, &both)
      .await
      .unwrap());
    assert!(node.acts_as(&a));
    assert_eq!(node.holds(), [b.build_secret().unwrap()]);
  }

  #[tokio::test]
  async fn an_account_it_holds_no_secret_for_changes_nothing() {
    let (a, b) = agents();
    let (a_id, b_id) = (a.subject.to_string(), b.subject.to_string());
    let node = Node::acting_as("kept_missing", &a).await;

    assert!(!adopt_kept(&node.store, &node.config_file, &b_id, &[a_id])
      .await
      .unwrap());
    assert!(node.acts_as(&a));
    assert!(node.holds().is_empty());
  }

  #[tokio::test]
  async fn only_kept_accounts_leave_a_secret_and_forgetting_removes_it() {
    let (a, b) = agents();
    let a_id = a.subject.to_string();
    let node = Node::acting_as("kept_forget", &a).await;
    let secret = |agent: &Agent| agent.build_secret().unwrap();

    adopt(&node.store, &node.config_file, secret(&b), &[])
      .await
      .unwrap();
    assert!(node.holds().is_empty());

    adopt(&node.store, &node.config_file, secret(&a), &[])
      .await
      .unwrap();
    adopt(
      &node.store,
      &node.config_file,
      secret(&b),
      std::slice::from_ref(&a_id),
    )
    .await
    .unwrap();
    assert_eq!(node.holds().len(), 1);
    forget(&node.config_file, &a_id).unwrap();
    assert!(node.holds().is_empty());
  }

  #[tokio::test]
  async fn a_bad_secret_leaves_the_node_as_it_was() {
    let (a, _) = agents();
    let node = Node::acting_as("kept_bad", &a).await;

    assert!(
      adopt(&node.store, &node.config_file, "nonsense".into(), &[])
        .await
        .is_err()
    );
    assert!(node.acts_as(&a));
  }
}
