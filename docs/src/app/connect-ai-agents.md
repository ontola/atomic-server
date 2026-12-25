# Connect AI agents (MCP)

Claude, ChatGPT, Claude Code, Codex, Cursor, Gemini CLI and other agents can read your drives, and edit them if you allow it.
They connect to Atomic over [MCP](https://modelcontextprotocol.io/), sign in through your browser, and you approve each one.

This page is written for people and for agents.
If you are an agent that was asked to connect to Atomic: follow the steps for your client below, then start the sign-in so the person can approve it.

## The server URL

Every AtomicServer serves MCP at `/mcp`:

```
https://<your server>/mcp
```

For example `https://atomicdata.dev/mcp`.
In the app, open **Settings → AI → Connect other agents** and choose **Connect an app or agent**: it shows the URL for the drive you have open, with the steps below filled in.

- **Transport:** Streamable HTTP.
- **Sign-in:** OAuth 2.1 with PKCE and dynamic client registration. No API key, nothing to copy besides the URL.
- **Scopes:** `read`, or `read write` to also edit. The person decides on the approval page.

A hosting provider can serve one address for all its servers, through a gateway that forwards `/mcp`, `/oauth/*` and `/.well-known/oauth-*` to the server that hosts your drive.
The server then runs with `ATOMIC_MCP_PUBLIC_ORIGIN` (`--mcp-public-origin`) set to the gateway's origin: it answers requests for that host as the gateway, and the app shows the gateway's address.
The server's own `/mcp` keeps working.
A token issued for the gateway's `/mcp` is also accepted on the server's own `/mcp`: the resource indicator does not separate the two addresses.

### Which drives an agent can reach

An agent reaches drives that a server hosts.
Claude and ChatGPT connect from their own servers on the internet, so they need a server with a public address, such as atomic.place or your own AtomicServer.
A drive that no server hosts (one that lives on your devices and syncs between them) cannot be reached by a chat agent.

The Atomic desktop app runs its own server on your computer, at `http://localhost:9883/mcp`.
Agents on the same computer (Claude Code, Codex, Cursor, Gemini CLI) can use it; Claude and ChatGPT cannot.

## Add Atomic to your agent

Replace `<url>` with the server URL.

### Claude (claude.ai, Claude Desktop)

Open **Settings → Connectors** and choose **Add custom connector**.
Name it `Atomic`, paste the URL and save, then choose **Connect**.

### ChatGPT

Open **Settings → Apps & Connectors → Advanced settings** and turn on **Developer mode**.
Then choose **Create**, name it `Atomic`, paste the URL, choose OAuth as the authentication and save.

### Claude Code

```sh
claude mcp add --transport http atomic <url>
```

Then run `/mcp` in Claude Code and choose `atomic` to sign in.

### Codex

```sh
codex mcp add atomic --url <url>
codex mcp login atomic
```

### Cursor

Add this to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project), then choose **Connect** next to `atomic` in Cursor's MCP settings:

```json
{
  "mcpServers": {
    "atomic": { "url": "<url>" }
  }
}
```

### Gemini CLI

```sh
gemini mcp add --transport http atomic <url>
```

Then run `/mcp auth atomic` in Gemini CLI.

### Other MCP clients

Add a remote server with the URL, Streamable HTTP as the transport and OAuth as the authentication.
A client that can only start a local process can use the [`@tomic/mcp`](https://www.npmjs.com/package/@tomic/mcp) bridge instead.

## Sign in and approve

When the agent connects for the first time, it opens Atomic in your browser.
Choose the drives it may use, and whether it may only **read** them or also **edit** them, then choose **Allow**.
The browser returns to the agent, which can now use the tools.

The agent gets an identity of its own, not yours.
Everything it changes is a signed commit by that identity, so the history shows what it did.

The Connect dialog in the app shows **Connected** as soon as the agent makes its first request.

## Revoke

Open **Settings → Security → Apps and keys** in the app and choose **Revoke** next to the agent.
That takes it off every drive it could reach, at once.

## What an agent can do

The server lists the tools, and a connection that may not edit sees only the read tools: list drives, get a resource, query, search, read schemas and, with edit rights, create, edit and delete resources.

One tool, `sh`, runs a small script with data commands and the usual text tools such as `jq` and `grep`.
It is the quickest way for an agent to answer a question over many resources:

```sh
tasks --mine --open --due 2027-01-01     # your open tasks, in every drive the agent can reach
create --parent atomic:<table> name="Call the printer" assignees="Anna"
finish atomic:<start of the task's id>     # a repeating task goes to its next date
```

- `--mine` means you, the person who approved the agent. The agent itself has an identity of its own (`$AGENT`); you are `$PERSON`.
- `ls`, `search`, `query`, `tasks` and `create` print the start of a subject (`atomic:` and ten characters). Every command and tool accepts that as the subject; with `--full-ids` they print whole ones. What is stored is always the whole subject.
- A task can be assigned by name when exactly one person on the drive has it.

### A drive the agent can read but not edit

A server can hold a copy of a drive it does not host, for example because hosting was turned off.
`list_drives` shows such a drive with `canEdit: false` and a note: the copy may be out of date, and changes to it are refused.
Turn on hosting for the drive on its Sync page to let the agent edit it.

See [`planning/mcp-endpoint.md`](https://github.com/ontola/atomic-server/blob/develop/planning/mcp-endpoint.md) for how the endpoint works.
