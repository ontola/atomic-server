# AI chat

Chat assistants know nothing about your work, until you paste it in.
And pasting it means handing your notes to someone else's product.

AI chat in atomic.place can see the resources you point it to, uses the model *you* choose, and stays out of the way when you switch it off in the settings.

![An AI chat answering a question about the Tasks table, referenced with @](../assets/app/ai-chat.png)

You choose who answers:

- **atomic.place (included)**: comes with an atomic.place account and uses its AI credits. Nothing to set up.
- **Ollama**: models running on your own hardware, for privacy and offline use.
- **OpenRouter**: a cloud API with many commercial and open models, with your own key.

## Configuring AI

Open the settings page and click a provider under *AI* → *AI provider*.
That is the whole choice: new chats use it right away.
Signed in to atomic.place with AI credits? Then the included AI is already selected.

**Ollama**: [install Ollama](https://ollama.com/download) and pull a model, for example with `ollama pull llama3.2`.
Then click *Ollama*. One of your installed models is picked for you, preferably one that can use tools (it needs those to change things in your drive), and you can choose another from the list below it.
The app looks for Ollama on your own computer (`http://localhost:11434`); change the *Ollama URL* if it runs elsewhere.
If the app can't reach it, the settings tell you what to change.

**OpenRouter**: click *OpenRouter*, then press *Login with OpenRouter* or paste an API key.
You need an OpenRouter account with credits.
Chats keep using your previous provider until the key is there.

To use another model in a chat, open *AI Chat options* in the chat input.
An agent can have a model of its own: edit it under *Agents* in the AI settings.

## Using it

The fastest way is the AI sidebar, with the ✨ button in the top right.
These chats are not saved.
Press the save button to turn one into a resource, which you can share like any other.

For a full page chat that is kept, press *+* and choose *AI chat*.

Type `@` and the name of a resource to add it to the conversation as context.
This also works for resources of connected MCP servers.

![Referencing resources in the chat](../assets/ui-guide/adding-context-to-chat.avif)

## Agents

An agent has a system prompt, a model and a list of tools.
By default there is the *Atomic Assistant*, which can answer questions about your data and search and edit resources, and a general agent without instructions.
Click the agent in the chat input to edit them, create your own, or choose a default.
With *Automatic agent selection* on, the best agent is picked from the names, descriptions and tools you gave them, so write good ones.

![Creating an agent](../assets/ui-guide/creating-an-ai-agent.avif)

## MCP servers

Add [MCP](https://modelcontextprotocol.io/) servers in the settings under *MCP Servers*.
Then edit an agent and tick the servers whose tools it may use.
Type `@` to reference the resources an MCP server offers.

![Adding an MCP server](../assets/ui-guide/adding-mcp-servers.avif)

The browser cannot do stdio, so stdio-only servers need a bridge such as [Supergateway](https://github.com/supercorp-ai/supergateway):

```bash
npx -y supergateway \
    --stdio "<MCP_SERVER_COMMAND>" \
    --outputTransport streamableHttp --stateful \
    --sessionTimeout 60000 --port <PORT>
```

## What is special about it

Your chats are resources, so they sync, can be shared and carry your permissions.
The assistant edits your data through the same signed commits you would, so changes show up in the history.
