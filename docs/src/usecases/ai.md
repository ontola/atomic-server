{{#title AI agents that work in your drive}}
# AI agents in your drive

An assistant that knows nothing about your work is a search engine with good manners.
The usual fix is to paste your notes into someone else's product, or to give an agent a key that opens everything.
I don't like either.

With Atomic an agent works on the _same_ data you do, with rights you can see and take back.
Every edit it makes is a signed [Commit](../commits/intro.md), by an identity of its own, so the history shows what it changed.
And because your data has typed [Classes](../schema/intro.md), an agent can read a table of tasks as tasks, not as a wall of text.

## Three ways in

**The AI chat in atomic.place.**
It sees the resources you point it to with `@`, uses the model you choose (a cloud model through OpenRouter, or a local one through Ollama), and can search and edit your data.
You can make your own agents: a system prompt, a model and a set of tools, including the tools of [MCP](https://modelcontextprotocol.io/) servers you add.
You can ask it to build a small [app](../app/apps.md) in your drive.
See [AI chat](../app/ai-chat.md).

**Your own agent, over MCP.**
An AtomicServer has an `/mcp` endpoint.
Claude, ChatGPT, Claude Code, Codex, Cursor, Gemini CLI and other clients connect to it directly, or through the [`@tomic/mcp`](https://www.npmjs.com/package/@tomic/mcp) bridge for clients that only run a local process.
The first time one connects, an approval screen in the app asks which drives it may reach and whether it may only read or also edit.
It shows up under *Connected apps* in your account settings, where you can revoke it.
The tools read, search and query resources, find and create classes from a JSON Schema, and create, edit and delete resources (never a whole drive).
Choose **Connect an app or agent** in the app's AI settings or under *Connected apps* for the steps for your server, or follow [Connect AI agents (MCP)](../app/connect-ai-agents.md).

**A skill for coding agents.**
The [Atomic drive skill](../atomicserver/atomic-drive-skill.md) lets an agent that can run local commands read and edit resources over signed HTTP, as your colleague's own identity rather than a shared account.
Building an app instead? See [Build an app with a coding agent](../atomic-sync/build-with-a-coding-agent.md).

## What it is good for

- A meeting that becomes tasks in a table, with a link back to the notes.
- A question answered from your own documents, by a model running on your own machine.
- A class designed in conversation, with real rows in it before the conversation ends.
- New rows triaged and labelled when you ask, by a connection you can revoke without touching anything else.

## What to keep in mind

MCP and the drive skill talk to an AtomicServer, so they reach drives that a server holds, not a drive that only lives in your browser.
A model provider sees what you send it; use a local model when that matters.
And an agent with write access can make a mess like any other editor: grant read only where that is enough, and use the history to go back.
