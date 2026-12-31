# Sharing

Sharing usually means making an account for someone, and then arguing over who sees what.

In atomic.place you share with a link.
The link is an *invite* that gives the person you send it to a role on a drive, or on a single folder or resource.

![The share dialog with a link and a role](../assets/app/sharing.png)

## Getting started

Open the resource or folder and press *Share*.
The first time, it asks for your profile name ("How others see you").
In the dialog, set the toggle to *Read* or *Write*, and press *Copy invite link*.
Use *Limit uses* if the link should only work a few times.
The *Public* row (*Off*, *Read* or *Write*) controls whether anyone with the address can open it.
The *People with access* list shows who has a role now.
Whoever opens it is asked to sign in or create an identity, and then lands on the shared item.
You can also share a drive directly, without a server, from a browser or from the desktop app: the person who invited you keeps it open while you join.

## A key for a script

A script or service, such as a GitHub Action, should not get the key of your own account.
Make it a key of its own, with rights on one place:

1. Open **Settings → Security → Apps and keys** and choose **Create key**, or choose it in the *Share* dialog of the folder or drive. You need to be able to edit that place.
2. Give the key a name you will recognise, pick the place, and choose what it can do.
   - **Read only** reads the place and everything below it.
   - **Read and add** also adds new things. It cannot change or delete what others put there, but it can change, delete and share what it added itself, including what others later put inside that.
   - **Read and edit** can also change and delete everything there, and change who has access.
3. Copy the key, the address of the place and the server into the secret store of your script. The key is shown only once.

A key works through a server, so it needs a drive that a server hosts.
The name of a key is public, so do not put anything private in it.

Lost or leaked? Choose **Revoke** next to the key under *Apps and keys*, and make a new one.
Revoking takes away the rights you gave it and the rights on what it made itself.
What it made stays, and so does access it gave to others while it worked.
Something a key made just before or during **Revoke** can be missed: the key may then still open and change that item.
The key leaves the list by itself once, for each place you gave it, a server that holds the place has confirmed this.
If a server does not answer, no longer has the place, or a place is on another server, the key stays in the list with the reason, and you can revoke it again later.
It also stays when the list does not say where it was given access, as for apps connected in an older version: then only the server you are using is checked.
If a server does not answer or refuses, or a place is not found, you can also choose **Remove from list**. It takes away no access, so the key may still work.

To use a key in TypeScript:

```ts
import { Agent, Store, enableLoro } from '@tomic/lib';

await enableLoro();
const store = new Store({
  serverUrl: process.env.ATOMIC_SERVER,
  agent: Agent.fromSecret(process.env.ATOMIC_KEY, 'js'),
});
const folder = await store.getResource(process.env.ATOMIC_FOLDER);
```

## What is special about it

There are no accounts to create for guests, because identity is a [key](../agents.md) and not a login on your server.
Access follows the tree, so sharing a folder shares what is in it.
Read [invitations and sharing](../invitations.md) for how links and rights work underneath.
