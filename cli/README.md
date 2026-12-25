# `atomic-cli`

[![crates.io](https://img.shields.io/crates/v/atomic-cli)](https://crates.io/crates/atomic-cli)
[![Discord chat](https://img.shields.io/discord/723588174747533393.svg?logo=discord)](https://discord.gg/a72Rv2P)
[![MIT licensed](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![github](https://img.shields.io/github/stars/ontola/atomic-server?style=social)](https://github.com/ontola/atomic-server)

_Status: Beta. [Breaking changes](../CHANGELOG.md) are expected until 1.0._

**A command-line application to create, read and interact with Atomic Data.**

Designed and tested to work with [atomic-server](https://crates.io/crates/atomic-server/).

```
atomic-cli 0.23.2
Joep Meindertsma <joep@ontola.io>
Create, share, fetch and model Atomic Data!

USAGE:
    atomic-cli [SUBCOMMAND]

FLAGS:
    -h, --help       Prints help information
    -V, --version    Prints version information

SUBCOMMANDS:
    destroy    Permanently removes a Resource.
    edit       Edit a single Atom from a Resource using your text editor.
    get        Get a Resource or Value by using Atomic Paths.
    help       Prints this message or the help of the given subcommand(s)
    list       List all bookmarks
    new        Create a Resource
    remove     Remove a single Atom from a Resource.
    set        Update a single Atom. Creates both the Resource if they don't exist. Overwrites existing.

Visit https://atomicdata.dev for more info
```

## Installation

You can install `atomic-cli: in multiple ways:

### Using [Cargo](https://doc.rust-lang.org/cargo/getting-started/installation.html)

```sh
cargo install atomic-cli
```

### Build from source

```sh
git clone git@github.com:ontola/atomic-server.git
cd atomic/cli
# Install atomic to path
cargo install --path ./
```

## Usage

Run `atomic-cli command --help` for mor information about specific commands.

The write commands (`set`, `remove`, `edit`, `destroy`, `create`, `share`) require some authentication config, which needs to match with the target [atomic-server](https://crates.io/crates/atomic-server).
It reads the `~/.config/atomic/config.toml` file. Create one with `atomic-cli connect --server https://your-server`: it makes a key on this machine and prints a link to your Atomic app, where you pick which drives it may reach and whether it may edit, and click Allow. Your own agent secret is never needed, and you can revoke the key under Apps and keys in your account settings.

## Commands for shells and scripts

`ls`, `cat`, `query`, `set`, `remove`, `create`, `destroy`, `share`, `call`, `log` and `revert` work against the server and agent in `~/.config/atomic/config.toml` (made by `atomic-cli connect`). Without `--drive` they use the drive in that config (`initialDrive`). They are made to be piped:

- In a pipe they print one compact JSON object per line (NDJSON); on a terminal they print a table. Choose with `--as ndjson|json|pretty`.
- Properties are keyed by shortname (`name`, `parent`, `status`), with `@id` for the subject and `class` for the class shortnames (`is-a` keeps the class subjects). `--full-urls` keys them by property URL. The Loro state and the genesis certificate are left out.
- Classes and properties may be given by URL or shortname: built-in ones, the resource's own class's, and the ones defined in the drive.
- Errors go to stderr with exit code 1 and say what to do next. They never prompt.

```sh
# The children of the drive, or of a folder
atomic-cli ls
atomic-cli ls atomic:<folder> | jq -r .name

# Whole resources, one line each; a document's body as Markdown
atomic-cli cat atomic:<a> atomic:<b> | jq -r .name
atomic-cli cat --text atomic:<document> | grep -i deadline

# With when each was last changed
atomic-cli ls -l atomic:<folder>

# Resources of a class. Conditions: =, >, >=, <, <=, ~ (contains)
atomic-cli query --class task --where status=done --sort name --limit 5
atomic-cli query --class document | jq -r .name | head -3

# Change properties: one commit, values read as the property's datatype
atomic-cli set atomic:<invoice> paid true
atomic-cli set atomic:<task> status=done due=2026-12-01 assignee=atomic:<person>
atomic-cli remove atomic:<task> due
atomic-cli query --class task --where status=cancelled | jq -r '."@id"' | xargs atomic-cli destroy

# Create resources: from arguments, one JSON object, or NDJSON on stdin
atomic-cli create --class folder name=Archive
atomic-cli create --class task --parent atomic:<project> --json '{"name": "Call Anna", "status": "todo"}'
tail -n +2 invoices.csv | jq -R -c 'split(",") | {number: .[0], amount: .[1]}' \
  | atomic-cli create --class invoice --parent atomic:<folder> --json - | jq -r '."@id"'

# Rights: who may read and write (and everything inside it)
atomic-cli share atomic:<folder> --read atomic:agent:<key>
atomic-cli share atomic:<folder> --write atomic:agent:<a> --revoke atomic:agent:<b>

# Call an export of an app installed in the drive, and list what is offered
atomic-cli call --list | jq -r '.interface + " " + .function'
atomic-cli call atomic:example/counter@1 increment --arg by=2
echo '{"by": 2}' | atomic-cli call atomic:example/counter@1 increment --json -

# Versions, newest first, and going back to one as a new commit
atomic-cli log atomic:<subject>
atomic-cli revert atomic:<subject> 12@3456
```

The write commands read the resource from the server, change it on top of its current state, sign one commit as the configured agent and post it; the server checks the rights. `set` takes `PROPERTY VALUE` or any number of `property=value` pairs, and reads values by the property's datatype (`true`/`false`, numbers, `YYYY-MM-DD`, a subject, a JSON array of subjects); a wrong value or an unknown property fails before anything is sent, naming the datatype or a close property name. `create` checks every resource (required properties, datatypes) before it creates any, and prints `{"@id", "name"}` per resource in input order; `--parent` defaults to the configured drive. `share` adds agents to `read` or `write` (write does not include read; `--public` lets everyone read) or, with `--revoke`, removes them from both, and prints the resulting lists. A refused write exits 1 with the agent and the subject in the message.

`call` sends the same signed `POST /host/call` as the web app; the app runs with at most your rights. `call --list` reads `GET /host/exports`.
`log` reads the history the server sends with the resource (its Loro oplog), like the History page, with the signer where the server kept the signed commit. `revert` writes new changes on top that make the resource equal to that version; history is kept, the server checks your write rights as for any edit, and who may read or write (`read`, `write`, `append`) and the check-ins and status of a repeating task are never reverted.

## Features

- A `list` command for showing local bookmarks (mappings)
- A `get` command for finding resources and parts of data using Atomic Paths with various serialization options (JSON, JSON-AD, JSON-LD, Turtle, N-Triples, Pretty). Also supports [path traversal](https://docs.atomicdata.dev/core/paths.html).
- `set`, `remove`, `destroy`, `edit`, `create` and `share` commands that send commits.
- `ls`, `cat`, `query`, `call`, `log` and `revert` for shells and scripts (see above).
- A `new` command for instantiating [Atomic Classes](https://docs.atomicdata.dev/schema/classes.html) through prompts.

## Config

Atomic creates a `~/.config/atomic` folder, which contains a `mapping.amp` and a `db`.
This folder is also used by `atomic-server`.

## Mapping

The Mapping refers to your user specific set of shortname-URL combinations.
This Mapping lives as a simple text file in `./user_mappping.amp`.

```
person=https://atomicdata.dev/classes/Person
```
<!--
## What this should be able to do

This serves as a UX story that guides the development of this CLI.

```sh
# Add a mapping, and store the Atomic Class locally
# NOT YET SUPPORTED
$ atomic map person https://example.com/person

# Create a profile for yourself
$ atomic new person
# By default, atomic creates IFPS resources for your created data, which are publicly stored
# NOT YET SUPPORTED
Created at: ipfs:Qwhp2fh3o8hfo8w7fhwo77w38ohw3o78fhw3ho78w3o837ho8fwh8o7fh37ho
# Add a mapping for your newly created resource, so you can use that shortname instead of the long IPFS url.
bookmark (optional): shortname

# Instead of link to an Atomic Server where you can upload your stuff
# If you don't, your data exists locally and gets published to IPFS
# NOT YET SUPPORTED
$ atomic setup
# install ontologies and add their shortnames to bookmarks
$ atomic install https://atomicdata.dev/ontologies/meetings
# when no URL is given, use the Ontola repo's ontologies
$ atomic install meetings
``` -->

## Development / contributing

If you want to run the commands from source, first run `pnpm link --global` and then exec the binary with `pnpm exec ad-generate`.
