{{#title What you can build with Atomic}}
# What you can build

Atomic fits best where the data belongs to a _person_ or a _team_, and not to the app that shows it.
The app reads and writes a local store, the person holds the key, and the data can move to another app or another server without asking anyone.

These are the cases where I think that pays off today.
Each page says why, what you would use, and what is not there yet.

## Personal data apps

A health record, a journal, a list of everything you own.
Data that is too personal to sit in an app maker's database.
With Atomic it stays on the person's devices, synced between them, and backed up without being handed over.

Read [Personal data apps](personal-data-store.md).

## Domain apps on a shared model

An app for one field, such as learning trees for schools, where the terms are an ordinary [ontology](../schema/intro.md) that other apps can read and extend.
The school keeps its curriculum in its drive, and the learner keeps their progress in theirs.

Read [Education: learning trees](education.md).

## AI agents that work in your drive

An assistant is far more useful when it can see your work, and far less risky when every edit it makes is signed, scoped to what you shared, and visible in the history.
The AI chat in atomic.place, the MCP server and the drive skill all work on the same data you do.

Read [AI agents in your drive](ai.md).

## Websites from your drive

Build pages from the documents, tables and images you already have, publish them, and roll back when something goes wrong.
Or use your drive as the content source for a site you build yourself.

Read [Websites and a headless CMS](headless-cms.md).

## A team workspace

Documents, tables, chat, meetings, a canvas and apps, with one permission model and one search.
That is [atomic.place](../all-in-one-workspace.md), and you can host it yourself.
Your own app can open the same drives.

## Forms and surveys

Sign-ups, feedback and questionnaires that people fill in without an account, with the answers arriving as rows in a table you own.
See [Forms](../app/forms.md).

## Apps that keep working offline

Inspections, field notes, a shared list on a phone with bad reception.
Every write lands in the local store first, waits in an outbox, and merges when the device is back online, or when it meets another device over [Iroh or WebRTC](../atomic-sync/transports.md).
Start with the [quick start](../local-first-guide/1-index.md), or [Flutter / Dart](../flutter.md) for a phone app.
Read [Choose transports and design for offline edits](../local-first-guide/7-design-decisions.md) before you rely on it: merging is not the same as deciding who got the last item in stock.

## Where it does not fit

Not every app should be built on Atomic.
If one party must decide, such as stock allocation or payments, you still need an authority for that decision.
Terabytes of data, or audio and video as the data itself, belong in tools made for them.
See [When (not) to use it](../when-to-use.md).
