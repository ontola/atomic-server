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

### Build an app

An agent that may edit a drive can also build a small app in it: a screen of its own, written in JavaScript, with a table for its rows.
It does so with the command `app` of the `sh` tool, so asking for one is enough: "make an app in my drive for timing feeds".

| Command | What it does |
| --- | --- |
| `app --help` | How an app is written |
| `app create --name … --emoji … --row Feeding/Feedings` | Makes the app and its table. Whoever opens it sees that it is still being built. With `< view.js` it gets its code at once |
| `app check APP`, `app check < view.js` | Runs the code on the server and says whether it works |
| `app try APP '[{"press":"Save"},{"see":"Saved"}]'` | Uses the app as a person does: presses, types, waits, opens it again, and says what came of each step |
| `app source APP`, `app update APP < view.js` | Reads and replaces the code, and checks it; rows and rights stay. A new app opens for people once a check passes |
| `app errors APP` | What went wrong when people opened the app |
| `app open APP` | The address to open it at |

`app check` opens the app in a small stand-in for a web page, without your data.
It answers `ok`, `broken` with the line of the mistake, `blank` when nothing is drawn, or `could not tell` when the app needs something only a real browser has.
It is not a real browser: it finds code that does not run, not a screen that looks wrong.

`app try` uses the app in that same stand-in, and answers `ok`, `failed` with the step that went wrong, or `unknown` when only a real browser can tell, as with a drawing on a canvas.
What the app saves in a try is not kept in your drive.
Both help the author of an app. An `ok` proves nothing about an app that somebody else made.

An app you open can still go wrong later.
If you may edit the app, your browser then sends the error, with the place in the code, to the server that hosts the drive, and to nobody else.
From people who may only view the app nothing is sent, because an error can contain something from their own drives.
The server keeps the last 50 of each app for 30 days, without who ran into them.
Only people and agents who may edit the app can read them.
For a drive that no server hosts nothing is sent.

An app you make this way has an identity of its own that may only change what is inside the app.
The agent cannot give anyone else access, and never sees the key of the app.

### Build a website

An agent that may edit a drive can also make a website in it, with the command `website` of the `sh` tool: "make a website for my bakery that shows the menu".
A website is a set of HTML and CSS files. It can show the rows of a table, the text of a document and pictures from the drive, so what changes often is still changed there.

| Command | What it does |
| --- | --- |
| `website --help` | How a website is written |
| `website create --name "My bakery"` | Makes the website. Whoever opens it sees that it is still being built |
| `website update SITE index.html style.css` | Adds or replaces files, and checks the whole website. With the name of a directory it takes every `.html` and `.css` file in it, and `--remove PATH` takes a file away |
| `website source SITE`, `website source SITE --file index.html` | Lists the files, or prints one |
| `website check SITE` | Says whether the website is `ok` or `broken`, and why |
| `website open SITE` | The address to open it at |

The files are first written to the scratch space of the script, which is kept between calls:

```sh
cat > index.html <<'EOF'
<!doctype html>
<html lang="en"><head><title>My bakery</title></head>
<body><ul><template data-each="atomic:<table>"><li data-field="Name"></li></template></ul></body></html>
EOF
website update atomic:<website> index.html
```

The check finds links to pages that are not there, tables, columns and pictures that do not exist or that the agent may not read, and names what is removed from a page, such as scripts and forms.
It reads the files and does not draw them: whether a page looks right, on a phone too, is for you to see.

The agent cannot put a website online. You do that with the **Publish** button on its page, where you can also click on any text to change it.
A website lives in a private drive or folder. In a public one the agent is refused, because everyone could read the pages before you publish them.
A website from before pages were files has to be opened in Atomic once, and changed there, before an agent can work on it.

See [`planning/mcp-endpoint.md`](https://github.com/ontola/atomic-server/blob/develop/planning/mcp-endpoint.md) for how the endpoint works.
