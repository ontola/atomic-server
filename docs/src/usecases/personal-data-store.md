{{#title Personal data apps: keep the data with the person}}
# Personal data apps

Some data is too personal to keep in an app maker's database.
Lab results, a journal, the documents of a life.
Today the usual way to build an app for that data is to collect it on your server, secure it, and hope nobody breaks in.
And when the app stops, the data is stuck in it.

I want the opposite.
The data lives on the person's own devices, under their own key, in an [open format](../atomic-data-overview.md).
Your app is one way to look at it, not the place it is locked in.
A central database you never built is also one you never have to secure.

What a person gets from such a store is described in [Personal Data Store](../personal-data-store.md).
This page is about building an app on it.

## An example: a personal health record

Atomic Medical is a personal health record we are building in Flutter, for Android, iOS and the web.
It is early: the first milestone, debug builds only.

- Lab results, daily biometrics from the phone's health store, measurements and documents are ordinary Atomic resources in the person's own drive.
- It stores one resource per day for the biometrics, never raw samples, and importing twice updates instead of duplicating.
- The terms (a lab result, a measurement, a document) are an ordinary Atomic ontology, so other apps can read the same data.
- It shows values and the lab's own reference range, and does _not_ interpret them.

The same shape works for any app where the person, not the app, should own the record.

## How you would build it

1. **Open a local store.** In Flutter, `AtomicFlutter.open` gives you a node with a database, a signing Agent and a personal Drive, with no network needed. See [Flutter / Dart](../flutter.md).
   In the browser, a `Store` with an Agent and no server URL is a complete client; create the Drive with `createDrive(name, { unhosted: true })` so no server ever hosts it. See [Store](../js-lib/store.md).
2. **Describe your data as classes.** Write your Classes and Properties as an ontology and ship it with the app, so the terms are the same in every drive. See [Shipping an ontology with an app](../schema/classes.md#shipping-an-ontology-with-an-app).
3. **Decide what one record is.** If you import from somewhere else, give every record a stable identity (one resource per day, per lab result), so a second import updates and does not duplicate. See [Choose transports and design for offline edits](../local-first-guide/7-design-decisions.md#define-application-identity).
4. **Let the person reach their other devices.** Native apps pair directly over Iroh (`node.peers`), and a browser reaches them over [WebRTC](../browser-peer-sync.md) while both are open. No server sees the data.
5. **Let the person share, on their terms.** Rights are per resource and inherited down the drive, so a person can give a family member or a doctor read access to one folder, and nothing else (`node.sharing.grant` in Flutter, or an [invite link](../invitations.md)).
6. **Offer a backup that is not a handover.** In atomic.place, Cloud Vault backs up a drive encrypted on the device, so only the person can read it. See [Cloud Vault backup](../app/folders-and-drives.md#cloud-vault-backup). An always-on [AtomicServer](../atomic-server.md) the person trusts, or runs themselves, is the other option.

## What to be honest about

The identity is a key.
If the person loses the secret and every device that holds it, nobody can let them back in, not you and not us.
Make the backup and the second device part of your onboarding, not an afterthought.
The full list of trade-offs is on [Local-first and data ownership](../local-first.md#trade-offs).
