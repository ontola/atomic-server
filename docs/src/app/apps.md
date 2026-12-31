# Apps

A workspace never has exactly the screens you need.
A habit tracker, a recipe box, a timesheet: too small for a product, too useful to go without.

An *app* is a small piece of software that runs inside your drive, in its own frame, and keeps its data in a table of its own.
Because that data is a normal table, you can still sort it, link to it and share it.

![An app called Team tasks, open in its own frame next to the drive sidebar](../assets/app/apps.png)

## Getting started

Offline there is no catalog to browse.
Press *New app* to create an app, and it opens in its own frame.
Where a catalog is available, you can also install apps from it, and you see what an app asks for before it is saved.

The app in the picture is a dashboard over the *Tasks* table: progress bar, counts per status, work per person and what is due next.
It is one JavaScript file that reads the rows of the table and draws them.
It only reads, so the table and the dashboard cannot disagree.
Ask the [AI chat](ai-chat.md) to build one, or write the file yourself.

An app can also add a view to a table, next to Kanban and Calendar.
It is then one more way to look at rows you already have.

## Services from the integration proxy

In *Apps*, turn on *Show experimental apps* to see the services your integration proxy can connect to.
Each one shows its name and description as the proxy states them.
*Connect* adds the service to your drive, in its root, and opens it; add your accounts for that service there.
The first time, it installs the app that connects services, after you review what it asks for.
A service you already connected shows *Open* instead.
Services are only listed when the app marketplace has an app that connects them.
*Search apps* matches a service's name, identifier and description.

You can also connect a service from *New*: search for it by name, such as "github", and it shows with its *Connect* button, marked *Experimental*.
The same goes for experimental apps from the marketplace. *New* does not list them otherwise.

You can pick another integration proxy in *App settings*.

## What is special about it

- **Apps only get what you approve.** They are installed with grants, and can be paused or removed at any time.
- **Your data stays yours.** An app writes to your drive, not to the server of its author.
- **You can build your own** in plain JavaScript (a module that exports a `view` function and draws into the frame), or extend the server with WebAssembly [plugins](../plugins.md). See [custom views](../plugins/custom-views.md).
