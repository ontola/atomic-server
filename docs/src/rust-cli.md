{{#title atomic-cli: Rust Client CLI for Atomic Data}}
# atomic-cli: Rust Client CLI for Atomic Data

An open source terminal tool for generating / querying Atomic Data from the command line.
Install with `cargo install atomic-cli`.

Run `atomic-cli --help` for the commands, and `atomic-cli <command> --help` for examples of each.

## Commands for shells and scripts

`ls`, `cat`, `query`, `set`, `remove`, `create`, `destroy`, `share`, `call`, `log` and `revert` read and change data on the server in `~/.config/atomic/config.toml` (run `atomic-cli connect --server <url>` first). In a pipe they print one JSON object per line, keyed by property shortname, so they combine with `jq`, `grep` and `head`:

```sh
atomic-cli ls | jq -r .name
atomic-cli ls -l atomic:<folder> | jq -r '.modified + " " + .name'
atomic-cli query --class task --where status=done --sort name | jq -r .name | head -3
atomic-cli cat --text atomic:<document> | grep -i deadline
atomic-cli set atomic:<task> status=done due=2026-12-01
jq -c '.[]' tasks.json | atomic-cli create --class task --parent atomic:<project> --json - | jq -r '."@id"'
atomic-cli share atomic:<folder> --read atomic:agent:<key>
atomic-cli call --list | jq -r '.interface + " " + .function'
atomic-cli log atomic:<subject> --limit 2 | jq -r .version
```

Writes read the resource from the server, change it on top of its current state and post one signed commit, which the server checks against your rights. A row needs no `--class`: `create --parent atomic:<table> name="..."` takes the class of the table and its default values. Property names may be shortnames from the drive's own ontology, and values are read by the property's datatype. `--as pretty` prints a table, `--as json` one JSON value. Errors go to stderr with exit code 1, and name the command that helps. See the [README](https://github.com/ontola/atomic-server/tree/develop/cli) for every option.

[Repository](https://github.com/ontola/atomic-server/tree/develop/cli)
