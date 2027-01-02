use atomic_lib::agents::Agent;
use atomic_lib::config::ClientConfig;
use atomic_lib::config::Config;
use atomic_lib::mapping::Mapping;
use atomic_lib::serialize::Format;
use atomic_lib::{errors::AtomicResult, verbs, Storelike};
use clap::{crate_version, Parser, Subcommand, ValueEnum};
use colored::*;
use dirs::home_dir;
use remote::RemoteBackend;
use std::{path::PathBuf, sync::Mutex};

mod connect;
mod get;
mod new;
mod print;
mod remote;
mod schema;

use print::OutputFormat;

#[derive(Parser)]
#[command(
    name = "atomic-cli",
    version = crate_version!(),
    author = "Joep Meindertsma <joep@ontola.io>",
    about = "Create, share, fetch and model Atomic Data!",
    after_help = "\
The core loop, against the server and drive in ~/.config/atomic/config.toml:

  atomic-cli ls [SUBJECT]                       what is in the drive or a folder
  atomic-cli query --class invoice --where paid=false   find resources of a class
  atomic-cli cat SUBJECT...                     whole resources
  atomic-cli set SUBJECT paid=true amount=12.5  change properties
  atomic-cli create --class task --parent SUBJECT name=\"Call Anna\" status=todo
  atomic-cli share SUBJECT --read AGENT         rights (--write, --revoke, --public)
  atomic-cli log SUBJECT / revert SUBJECT VERSION   history

Output in a pipe is one JSON object per line, for jq; properties are keyed by
shortname. Every command takes --help with examples. Errors go to stderr with a
non-zero exit code. More: https://docs.atomicdata.dev",
    arg_required_else_help = true
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Clone)]
enum Commands {
    /// Create a resource by answering prompts (in a script, use `create`)
    #[command(after_help = "\
        Asks for every required and recommended property of the class. \n\n\
        Examples: \n\n\
        $ atomic-cli new class\n\
        $ atomic-cli new https://atomicdata.dev/classes/Property\
    ")]
    New {
        /// The URL or shortname of the Class that should be created
        #[arg(required = true)]
        class: String,
    },
    /// Get a Resource or Value by using Atomic Paths (for JSON lines, use `cat`)
    #[command(after_help = "\
        Traverses a Path and prints the resulting Resource or Value. \n\n\
        Examples: \n\n\
        $ atomic get class https://atomicdata.dev/properties/description\n\
        $ atomic get class description\n\
        $ atomic get https://example.com \n\n\
        Visit https://docs.atomicdata.dev/core/paths.html for more info about paths. \
    ")]
    Get {
        /// The subject URL
        #[arg(required = true)]
        subject: String,

        /// Serialization format
        #[arg(long, value_enum, default_value = "pretty")]
        as_: SerializeOptions,
    },
    /// Change one or more properties of a resource, as one commit
    #[command(after_help = "\
        Properties may be URLs or shortnames (also the drive's own, like paid or status). \
        Values are read as the property's datatype: true/false, numbers, YYYY-MM-DD dates, \
        subjects, and a JSON array for a list of subjects. Prints the values that were set. \n\n\
        Examples: \n\n\
        $ atomic-cli set atomic:<invoice> paid true\n\
        $ atomic-cli set atomic:<task> status=done due=2026-12-01 assignee=atomic:<person>\n\
        $ atomic-cli query --class invoice --where paid=false | jq -r '.\"@id\"' | xargs -I{} atomic-cli set {} paid=true\
    ")]
    Set {
        /// Subject (atomic:<id>) or bookmark of the resource
        #[arg(required = true)]
        subject: String,

        /// PROPERTY VALUE, or one or more property=value pairs
        #[arg(required = true, num_args = 1.., allow_hyphen_values = true)]
        values: Vec<String>,
    },
    /// Remove properties from a resource, as one commit
    #[command(after_help = "\
        Examples: \n\n\
        $ atomic-cli remove atomic:<task> due\n\
        $ atomic-cli remove atomic:<task> due assignee\
    ")]
    Remove {
        /// Subject (atomic:<id>) or bookmark of the resource
        #[arg(required = true)]
        subject: String,

        /// Property URLs or shortnames to remove
        #[arg(required = true, num_args = 1..)]
        properties: Vec<String>,
    },
    /// Edit one property of a resource in your text editor
    #[command(after_help = "\
        Opens $EDITOR with the current value, and saves what you write as one commit. \n\n\
        Examples: \n\n\
        $ atomic-cli edit atomic:<document> description\n\
        $ EDITOR=nano atomic-cli edit atomic:<task> name\
    ")]
    Edit {
        /// Subject (atomic:<id>) or bookmark of the resource
        #[arg(required = true)]
        subject: String,

        /// Property URL or shortname of the property to be edited
        #[arg(required = true)]
        property: String,
    },
    /// Permanently remove resources (and what is inside them)
    #[command(after_help = "\
        Prints one line per destroyed resource. \n\n\
        Examples: \n\n\
        $ atomic-cli destroy atomic:<task>\n\
        $ atomic-cli query --class task --where status=cancelled | jq -r '.\"@id\"' | xargs atomic-cli destroy\
    ")]
    Destroy {
        /// Subjects (atomic:<id>) or bookmarks of the resources to destroy
        #[arg(required = true, num_args = 1..)]
        subjects: Vec<String>,
    },
    /// Create resources of a class, and print their subjects
    #[command(after_help = "\
        Properties may be URLs or shortnames; values are read as in `set`. Every resource \
        is checked (required properties, datatypes) before any is created. Prints one line \
        per new resource, {\"@id\", \"name\"}, in input order. \n\n\
        Examples: \n\n\
        $ atomic-cli create --class folder name=Archive\n\
        $ atomic-cli create --parent atomic:<table> name='Call Anna'\n\
        $ atomic-cli create --class task --parent atomic:<project> --json '{\"name\": \"Call Anna\", \"status\": \"todo\"}'\n\
        $ jq -c '.[]' invoices.json | atomic-cli create --class invoice --parent atomic:<folder> --json - | jq -r '.\"@id\"'\
    ")]
    Create {
        /// The class: a shortname (task, folder, document) or a URL. Leave it out to add a row to the table that --parent names
        #[arg(long, required_unless_present = "parent")]
        class: Option<String>,
        /// Where the new resources go. Defaults to the drive in the config.
        #[arg(long)]
        parent: Option<String>,
        /// The properties as one JSON object, or - to read one object per line (NDJSON) from stdin
        #[arg(long)]
        json: Option<String>,
        /// The properties as property=value pairs
        #[arg(allow_hyphen_values = true)]
        values: Vec<String>,
    },
    /// Give or take away read and write rights on a resource (and what is inside it)
    #[command(after_help = "\
        Agents look like atomic:agent:<key>; a person's agent is usually one of their \
        properties. Write does not include read. --revoke removes the agent from both. \
        Prints the resulting {\"@id\", \"read\", \"write\"}. \n\n\
        Examples: \n\n\
        $ atomic-cli share atomic:<folder> --read atomic:agent:<key>\n\
        $ atomic-cli share atomic:<folder> --write atomic:agent:<a> --revoke atomic:agent:<b>\n\
        $ atomic-cli share atomic:<document> --public\
    ")]
    Share {
        /// Subject (atomic:<id>) or bookmark of the resource
        #[arg(required = true)]
        subject: String,
        /// An agent that may read. Repeat for more.
        #[arg(long)]
        read: Vec<String>,
        /// An agent that may write. Repeat for more.
        #[arg(long)]
        write: Vec<String>,
        /// An agent to remove from both read and write. Repeat for more.
        #[arg(long)]
        revoke: Vec<String>,
        /// Let everyone read (the public agent)
        #[arg(long)]
        public: bool,
    },
    /// Full-text search in the drive, one line per hit (like `ls`)
    #[command(after_help = "\
        Matches words in names, descriptions and document text, best first. \
        Searches the drive in the config unless --parent or --drive says otherwise. \n\n\
        Examples: \n\n\
        $ atomic-cli search wifi\n\
        $ atomic-cli search \"expense policy\" --parent atomic:<folder>\n\
        $ atomic-cli search bram | jq -r 'select(.class[] == \"person\") | .\"@id\"'\
    ")]
    Search {
        /// The words to search for
        #[arg(required = true)]
        query: String,
        /// Only inside this resource (a folder, say)
        #[arg(long)]
        parent: Option<String>,
        /// The drive to search. Defaults to the drive in the config.
        #[arg(long)]
        drive: Option<String>,
        /// The most hits to print
        #[arg(long, default_value = "20")]
        limit: usize,
        /// ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// List the children of a resource (default: the configured drive)
    #[command(after_help = "\
        One line per child: subject, name and class. \n\n\
        Examples: \n\n\
        $ atomic-cli ls\n\
        $ atomic-cli ls atomic:<folder> --as pretty\n\
        $ atomic-cli ls | jq -r 'select(.class[] == \"folder\") | .\"@id\"'\
    ")]
    Ls {
        /// The resource whose children to list. Defaults to the drive in the config.
        subject: Option<String>,
        /// Also print when each child changed last
        #[arg(short = 'l', long)]
        long: bool,
        /// The most children to list
        #[arg(long, default_value = "500")]
        limit: usize,
        /// ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// Print whole resources, one JSON line each, keyed by property shortname
    #[command(after_help = "\
        Examples: \n\n\
        $ atomic-cli cat atomic:<subject>\n\
        $ atomic-cli cat atomic:<a> atomic:<b> | jq -r .name\n\
        $ atomic-cli cat --text atomic:<document> | grep -i deadline\
    ")]
    Cat {
        /// One or more subjects
        #[arg(required = true)]
        subjects: Vec<String>,
        /// Print a document's body as Markdown instead of its properties
        #[arg(long)]
        text: bool,
        /// Print the resource as it was at this version (from `atomic-cli log`)
        #[arg(long)]
        at: Option<String>,
        /// Key properties by their URL instead of their shortname
        #[arg(long)]
        full_urls: bool,
        /// ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// Find resources of a class, one JSON line each
    #[command(after_help = "\
        Conditions: prop=value, prop>value, prop>=value, prop<value, prop<=value, \
        prop~text (contains). Properties and classes may be shortnames. \n\n\
        Examples: \n\n\
        $ atomic-cli query --class folder\n\
        $ atomic-cli query --class task --where status=done --sort name --limit 5\n\
        $ atomic-cli query --class document | jq -r .name | head -3\
    ")]
    Query {
        /// The class: a shortname (task, folder, document) or a URL
        #[arg(long, required = true)]
        class: String,
        /// A condition, prop=value. Repeat for more (all must hold).
        #[arg(long = "where")]
        conditions: Vec<String>,
        /// Only direct children of this resource
        #[arg(long)]
        parent: Option<String>,
        /// The drive to search. Defaults to the drive in the config.
        #[arg(long)]
        drive: Option<String>,
        /// Sort by this property
        #[arg(long)]
        sort: Option<String>,
        /// Sort descending
        #[arg(long)]
        desc: bool,
        /// The most resources to return
        #[arg(long, default_value = "100")]
        limit: usize,
        /// Key properties by their URL instead of their shortname
        #[arg(long)]
        full_urls: bool,
        /// ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// Call an app's export in a drive, and print its result as one JSON line
    #[command(after_help = "\
        The app runs with your rights at most: a write export needs write on the drive. \n\n\
        Examples: \n\n\
        $ atomic-cli call --list | jq -r '.interface + \" \" + .function'\n\
        $ atomic-cli call atomic:example/counter@1 increment --arg by=2\n\
        $ echo '{\"by\": 2}' | atomic-cli call atomic:example/counter@1 increment --json - | jq .count\
    ")]
    Call {
        /// The interface, like atomic:example/counter@1
        #[arg(required_unless_present = "list")]
        interface: Option<String>,
        /// The function to call
        #[arg(required_unless_present = "list")]
        function: Option<String>,
        /// An argument, key=value. A value that is valid JSON (3, true) is used as such.
        #[arg(long = "arg")]
        args: Vec<String>,
        /// All arguments as a JSON object, or - to read it from stdin
        #[arg(long)]
        json: Option<String>,
        /// The drive whose apps to use. Defaults to the drive in the config.
        #[arg(long)]
        drive: Option<String>,
        /// List the exports the drive's apps offer instead of calling one
        #[arg(long, conflicts_with_all = ["interface", "function", "args", "json"])]
        list: bool,
        /// For --list: ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// Show the versions of a resource, newest first
    #[command(after_help = "\
        One line per version: an id to pass to `revert` or `cat --at`, the signer \
        (when the server kept it), the time, and `changed`: per property the \
        value before and after (`text` is a document's body). Versions that \
        changed nothing are left out. \n\n\
        Examples: \n\n\
        $ atomic-cli log atomic:<subject>\n\
        $ atomic-cli log atomic:<subject> --limit 1 | jq .changed\n\
        $ atomic-cli log atomic:<subject> --limit 2 | jq -r .version\
    ")]
    Log {
        subject: String,
        /// The most versions to show
        #[arg(long, default_value = "50")]
        limit: usize,
        /// ndjson (default in a pipe), json or pretty (default on a terminal)
        #[arg(long = "as", value_enum)]
        as_: Option<OutputFormat>,
    },
    /// Make a resource equal to an earlier version, as a new commit
    #[command(after_help = "\
        History is kept: the revert is a new edit, signed by this agent. \n\n\
        Examples: \n\n\
        $ atomic-cli revert atomic:<subject> 12@3456\n\
        $ atomic-cli revert atomic:<subject> \"$(atomic-cli log atomic:<subject> | jq -r .version | sed -n 2p)\"\
    ")]
    Revert {
        subject: String,
        /// A version id from `atomic-cli log`
        version: String,
    },
    /// Make a schema file a real ontology, and pin its property IDs in a lockfile
    #[command(after_help = "\
        Reads a JSON Schema or an ontology JSON ({ shortname, classes }). \n\n\
        Examples: \n\n\
        $ atomic-cli schema push shop.schema.json --parent <drive subject>\n\
        $ atomic-cli schema lock shop.schema.json --ontology <ontology subject>\n\
        $ atomic-cli schema check shop.schema.json \n\
        $ atomic-cli schema diff shop.schema.json \n\n\
        The lockfile is written next to the schema file as <file>.lock.json. \
    ")]
    Schema {
        #[command(subcommand)]
        command: SchemaCommands,
    },
    /// List all bookmarks
    #[command(after_help = "\
        Bookmarks are shortnames for subjects, in ~/.config/atomic/mapping.amp. \n\n\
        Examples: \n\n\
        $ atomic-cli list\n\
        $ atomic-cli cat \"$(atomic-cli list | grep -m1 class | awk '{print $2}')\"\
    ")]
    List,
    /// Validates the store
    #[command(hide = true)]
    Validate,
    /// Print the current agent
    #[command(after_help = "\
        The agent that signs every request and commit of this CLI. Others share \
        resources with this id. \n\n\
        Examples: \n\n\
        $ atomic-cli agent\n\
        $ atomic-cli share atomic:<folder> --read \"$(atomic-cli agent)\"\
    ")]
    Agent,
    /// Connect this machine with its own key, approved in the app. Your agent
    /// secret is never needed.
    #[command(after_help = "\
        Makes a key on this machine and prints a link to your Atomic app. There \
        you pick which drives it may reach and whether it may edit, and click \
        Allow. Revoke it any time under Apps and keys in your account settings. \n\n\
        Examples: \n\n\
        $ atomic-cli connect --server https://atomicdata.dev\n\
        $ atomic-cli connect --server http://localhost:9883 --write --name laptop\
    ")]
    Connect {
        /// The server your drives live on, e.g. https://atomicdata.dev
        #[arg(long)]
        server: Option<String>,
        /// Where the app runs, for the approval link. Defaults to --server.
        #[arg(long)]
        app: Option<String>,
        /// The name you see in the app. Defaults to "atomic-cli on <host>".
        #[arg(long)]
        name: Option<String>,
        /// Ask for edit rights too. You still decide in the app.
        #[arg(long)]
        write: bool,
    },
}

#[derive(Subcommand, Clone)]
enum SchemaCommands {
    /// Create or update the ontology on the configured server, and write the lockfile
    Push {
        /// A JSON Schema or an ontology JSON file
        #[arg(required = true)]
        file: PathBuf,
        /// Subject of the resource (usually a drive) that holds the ontology.
        /// Defaults to the initial drive in the config.
        #[arg(long)]
        parent: Option<String>,
        /// The ontology's shortname. Defaults to the one in the file.
        #[arg(long)]
        shortname: Option<String>,
        /// Lockfile path. Defaults to <file>.lock.json
        #[arg(long)]
        lockfile: Option<PathBuf>,
        /// Push even if a property pinned in the lockfile changed or is gone (a changed property makes a new one)
        #[arg(long)]
        accept_changes: bool,
        /// Push even if the schema has breaking changes (see `schema diff`)
        #[arg(long)]
        allow_breaking: bool,
    },
    /// Show how a schema file differs from the ontology on the server (or from
    /// an older schema file): compatible, tightening or breaking. Fails on breaking changes
    Diff {
        /// A JSON Schema or an ontology JSON file
        #[arg(required = true)]
        file: PathBuf,
        /// Compare with this older schema file instead of the server (offline)
        #[arg(long)]
        against: Option<PathBuf>,
        /// The ontology's shortname. Defaults to the one in the file.
        #[arg(long)]
        shortname: Option<String>,
        /// Lockfile path. Defaults to <file>.lock.json
        #[arg(long)]
        lockfile: Option<PathBuf>,
    },
    /// Offline: write the lockfile for an ontology whose subject you already know
    Lock {
        /// A JSON Schema or an ontology JSON file
        #[arg(required = true)]
        file: PathBuf,
        /// Subject of the Ontology resource
        #[arg(long, required = true)]
        ontology: String,
        /// The ontology's shortname. Defaults to the one in the file.
        #[arg(long)]
        shortname: Option<String>,
        /// Lockfile path. Defaults to <file>.lock.json
        #[arg(long)]
        lockfile: Option<PathBuf>,
    },
    /// Offline: fail if the lockfile no longer matches the schema
    Check {
        /// A JSON Schema or an ontology JSON file
        #[arg(required = true)]
        file: PathBuf,
        /// The ontology's shortname. Defaults to the one in the file.
        #[arg(long)]
        shortname: Option<String>,
        /// Lockfile path. Defaults to <file>.lock.json
        #[arg(long)]
        lockfile: Option<PathBuf>,
    },
}

#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord, ValueEnum)]
pub enum SerializeOptions {
    Pretty,
    Json,
    JsonAd,
    NTriples,
}

impl From<SerializeOptions> for Format {
    fn from(val: SerializeOptions) -> Self {
        match val {
            SerializeOptions::Pretty => Format::Pretty,
            SerializeOptions::Json => Format::Json,
            SerializeOptions::JsonAd => Format::JsonAd,
            SerializeOptions::NTriples => Format::NTriples,
        }
    }
}

#[allow(dead_code)]
/// The Context contains all the data for executing a single CLI command, such as the passed arguments and the in memory store.
pub struct Context {
    store: atomic_lib::Store,
    mapping: Mutex<Mapping>,
    matches: Commands,
    config_folder: PathBuf,
    user_mapping_path: PathBuf,
    /// A set of configuration options that are required for writing data on some server
    write: Mutex<Option<Config>>,
}

impl Context {
    /// Returns the config (agent, key) from the user config dir
    pub fn read_config(&self) -> Config {
        if let Some(write_ctx) = self.write.lock().unwrap().as_ref() {
            return write_ctx.clone();
        };
        let write_ctx =
            set_agent_config().expect("Issue while generating write context / agent configuration");
        self.write.lock().unwrap().replace(write_ctx.clone());
        let agent = Agent::from_secret(&write_ctx.shared.agent_secret).unwrap();
        self.store.set_default_agent(agent);
        self.store
            .set_base_url(&write_ctx.client.clone().unwrap().server_url);

        write_ctx
    }
}

/// Reads config files for writing data, or promps the user if they don't yet exist
fn set_agent_config() -> CLIResult<Config> {
    let agent_config_path = atomic_lib::config::default_config_file_path()?;
    match atomic_lib::config::read_config(Some(&agent_config_path)) {
        Ok(found) => {
            prompt_for_missing_config_values(&found)?;
            Ok(found)
        }
        Err(_e) => {
            Err(format!(
                "No config found at {:?}. Run `atomic-cli connect --server <your server>` to connect this machine.",
                agent_config_path
            )
            .into())
        }
    }
}

fn prompt_for_missing_config_values(config: &Config) -> AtomicResult<Config> {
    if config.client.is_none() {
        println!("No server url found in config.");
        let server = promptly::prompt("What's the base url of your Atomic Server?")
            .map_err(|e| format!("Invalid input: {}", e))?;
        let config = Config {
            client: Some(ClientConfig { server_url: server }),
            ..config.clone()
        };
        config.save(&atomic_lib::config::default_config_file_path()?)?;

        return Ok(config);
    }

    Ok(config.clone())
}

#[tokio::main]
async fn main() -> AtomicResult<()> {
    // Before anything builds an HTTP client, which panics without it.
    atomic_lib::client::install_default_crypto_provider();
    let cli = Cli::parse();

    let config_folder = home_dir()
        .expect("Home dir could not be opened. We need this to store some configuration files.")
        .join(".config/atomic/");

    // The mapping holds shortnames and URLs for quick CLI usage
    let mut mapping: Mapping = Mapping::init();
    let user_mapping_path = config_folder.join("mapping.amp");
    if !user_mapping_path.exists() {
        mapping.populate()?;
    } else {
        mapping.read_mapping_from_file(&user_mapping_path)?;
    }

    // Initialize an in-memory store
    let store = atomic_lib::Store::init().await?;
    // Add some default data / common properties to speed things up
    // The core properties and classes take well under a millisecond. The
    // other built-in ontologies take about 100 ms (release build), so they are
    // only loaded for commands that read or write resources.
    atomic_lib::populate::populate_base_models(&store).await?;
    if needs_builtin_ontologies(&cli.command) {
        atomic_lib::populate::populate_default_store(&store).await?;
    }

    let mut context = Context {
        mapping: Mutex::new(mapping),
        store,
        matches: cli.command,
        config_folder,
        user_mapping_path,
        write: Mutex::new(None),
    };

    match exec_command(&mut context).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{}", e.to_string().trim_end());
            std::process::exit(1);
        }
    };

    Ok(())
}

/// Whether a command looks up built-in properties or classes (reading a
/// resource does, to know its datatypes). The others only talk JSON to the
/// server, or read the config.
fn needs_builtin_ontologies(command: &Commands) -> bool {
    !matches!(
        command,
        Commands::Agent
            | Commands::List
            | Commands::Call { .. }
            | Commands::Schema {
                command: SchemaCommands::Lock { .. } | SchemaCommands::Check { .. }
            }
    )
}

async fn exec_command(context: &mut Context) -> AtomicResult<()> {
    let command = context.matches.clone();

    match command {
        Commands::Destroy { subjects } => {
            let backend = RemoteBackend::connect(context)?;
            verbs::destroy(backend.cx(), &subjects).await?;
        }
        #[cfg(feature = "native")]
        Commands::Edit { subject, property } => {
            let backend = RemoteBackend::connect(context)?;
            let cx = backend.cx();
            let subject = verbs::subject_arg(cx, &subject)?;
            let (property, current) = verbs::property_value(cx, &subject, &property).await?;
            let edited = edit::edit(current)?;
            // An editor adds a newline at the end; a number or slug cannot have one.
            let value = edited.trim_end_matches('\n').to_string();
            verbs::set(cx, &subject, &[property, value]).await?;
        }
        #[cfg(not(feature = "native"))]
        Commands::Edit { .. } => {
            return Err("Feature not available. Compile with `native` feature.".into());
        }
        Commands::Get { subject, as_ } => {
            get::get_resource(context, &subject, &as_).await?;
        }
        Commands::List => {
            list(context);
        }
        Commands::New { class } => {
            new::new(context, &class).await?;
        }
        Commands::Remove {
            subject,
            properties,
        } => {
            let backend = RemoteBackend::connect(context)?;
            verbs::remove(backend.cx(), &subject, &properties).await?;
        }
        Commands::Set { subject, values } => {
            let backend = RemoteBackend::connect(context)?;
            verbs::set(backend.cx(), &subject, &values).await?;
        }
        Commands::Create {
            class,
            parent,
            json,
            values,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let opts = verbs::CreateOpts {
                class,
                full_ids: true,
                parent,
                json,
                pairs: values,
            };
            verbs::create(backend.cx(), opts).await?;
        }
        Commands::Share {
            subject,
            read,
            write,
            revoke,
            public,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let opts = verbs::ShareOpts {
                read,
                write,
                revoke,
                public,
            };
            verbs::share(backend.cx(), &subject, opts).await?;
        }
        Commands::Schema { command } => match command {
            SchemaCommands::Push {
                file,
                parent,
                shortname,
                lockfile,
                accept_changes,
                allow_breaking,
            } => {
                schema::push(
                    context,
                    &file,
                    parent,
                    shortname,
                    lockfile,
                    accept_changes,
                    allow_breaking,
                )
                .await?;
            }
            SchemaCommands::Diff {
                file,
                against,
                shortname,
                lockfile,
            } => {
                schema::diff(context, &file, against, shortname, lockfile).await?;
            }
            SchemaCommands::Lock {
                file,
                ontology,
                shortname,
                lockfile,
            } => {
                let path = schema::lock(&file, &ontology, shortname, lockfile)?;
                println!("Lockfile written to {}", path.display());
            }
            SchemaCommands::Check {
                file,
                shortname,
                lockfile,
            } => {
                schema::check(&file, shortname, lockfile)?;
                println!("{}", "Lockfile matches the schema".green());
            }
        },
        Commands::Search {
            query,
            parent,
            drive,
            limit,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let args = verbs::SearchArgs {
                query,
                parent,
                drive,
                limit,
                full_ids: true,
            };
            verbs::search(backend.cx(), args, print::output_format(as_)).await?;
        }
        Commands::Ls {
            subject,
            long,
            limit,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let opts = verbs::LsOpts {
                limit,
                long,
                full_ids: true,
            };
            verbs::ls(backend.cx(), subject, opts, print::output_format(as_)).await?;
        }
        Commands::Cat {
            subjects,
            text,
            at,
            full_urls,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let opts = verbs::CatOpts {
                text,
                full_urls,
                at,
            };
            verbs::cat(backend.cx(), &subjects, opts, print::output_format(as_)).await?;
        }
        Commands::Query {
            class,
            conditions,
            parent,
            drive,
            sort,
            desc,
            limit,
            full_urls,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let opts = verbs::QueryOpts {
                class,
                conditions,
                parent,
                drive,
                sort,
                desc,
                limit,
                full_urls,
                full_ids: true,
            };
            verbs::query(backend.cx(), opts, print::output_format(as_)).await?;
        }
        Commands::Call {
            interface,
            function,
            args,
            json,
            drive,
            list,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            let cx = backend.cx();
            let drive = verbs::drive_or_default(cx, drive)?;
            if list {
                verbs::list_exports(cx, &drive, print::output_format(as_)).await?;
            } else {
                let args = verbs::build_args(json.as_deref(), &args, || cx.io.stdin())?;
                verbs::call(
                    cx,
                    &drive,
                    &interface.unwrap_or_default(),
                    &function.unwrap_or_default(),
                    args,
                )
                .await?;
            }
        }
        Commands::Log {
            subject,
            limit,
            as_,
        } => {
            let backend = RemoteBackend::connect(context)?;
            verbs::log(backend.cx(), &subject, limit, print::output_format(as_)).await?;
        }
        Commands::Revert { subject, version } => {
            let backend = RemoteBackend::connect(context)?;
            verbs::revert(backend.cx(), &subject, &version).await?;
        }
        Commands::Validate => {
            validate(context).await;
        }
        Commands::Connect {
            server,
            app,
            name,
            write,
        } => {
            connect_command(context, server, app, name, write).await?;
        }
        Commands::Agent => {
            let config = context.read_config();
            let agent = Agent::from_secret(&config.shared.agent_secret).unwrap();
            println!("{}", agent.subject);
        }
    };
    Ok(())
}

async fn connect_command(
    context: &mut Context,
    server: Option<String>,
    app: Option<String>,
    name: Option<String>,
    write: bool,
) -> AtomicResult<()> {
    let path = atomic_lib::config::default_config_file_path()?;
    if path.exists() {
        // The same file can hold a local server's own agent: never replace it
        // without asking.
        let replace: bool = promptly::prompt_default(
            format!("{:?} already exists. Replace it with the new key?", path),
            false,
        )
        .map_err(|e| format!("Invalid input: {}", e))?;
        if !replace {
            return Err("Kept the existing config.".into());
        }
    }
    let server = match server {
        Some(s) => s,
        None => promptly::prompt("What's the base url of your Atomic Server?")
            .map_err(|e| format!("Invalid input: {}", e))?,
    };
    let name = name.unwrap_or_else(|| {
        let host = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_default();
        if host.is_empty() {
            "atomic-cli".into()
        } else {
            format!("atomic-cli on {host}")
        }
    });
    let config = connect::connect(
        &context.store,
        connect::ConnectOpts {
            server,
            app,
            name,
            write,
        },
    )
    .await?;
    config.save(&path)?;
    println!(
        "\nConnected. The key is stored in {:?}.\nRevoke it any time under Apps and keys in your account settings.",
        path
    );
    Ok(())
}

/// List all bookmarks
fn list(context: &mut Context) {
    let mut string = String::new();
    for (shortname, url) in context.mapping.lock().unwrap().clone().into_iter() {
        string.push_str(&format!(
            "{0: <15}{1: <10} \n",
            shortname.blue().bold(),
            url
        ));
    }
    println!("{}", string)
}

/// Validates the store
async fn validate(context: &mut Context) {
    let reportstring = context.store.validate().await.to_string();
    println!("{}", reportstring);
}

pub type CLIResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;
