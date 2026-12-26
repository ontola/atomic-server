# Writing a plugin

A plugin is one JavaScript module that proposes changes. The user reviews them.

```js
export const manifest = {
  secrets: [
    {
      name: 'google',
      origin: 'https://www.googleapis.com',
      description: 'Google Calendar token',
    },
  ],
};

export function run(ctx) {
  return { intents: [], problems: [] };
}
```

`manifest` and `run` are the only exports that mean anything.

## What `run` returns

- `intents` are the only way to change data: `{op:'create', localId, parent, isA:[classSubject], set:{[propertySubject]: value}}`, `{op:'set', subject, set:{...}}`, `{op:'remove', subject, properties:[...]}`, `{op:'destroy', subject}`. Refer to something the same run creates as `'local:<localId>'`: links resolve in any order. Property and class keys are full subjects; use find_schema or create a table first if you need them.
- `problems` are `{severity:'error'|'warning', message}`. An error blocks the whole run.

Default to nested app data: create the plugin's own tables and supporting resources beneath the plugin (`ctx.trigger.subject`), and rows beneath their table. The drive is an authorization scope, not the default parent for every imported record. Keep existing destinations and shared resources that the user chose; do not move them or populate the drive root unless the user asks.

## What `ctx` gives

- `ctx.trigger.at` is the ONLY clock: `Date.now()` is frozen to it and `Math.random` is seeded, so runs are reproducible. `ctx.trigger.kind` is `'manual'`, or `'cron'` on a schedule.
- `ctx.http({method, url, headers, body})` returns `{status, body}`. `ctx.read(subject)` and `ctx.query(property, value)` read the drive. There is no fetch, no process, no filesystem.
- `ctx.integration({connection, release, call:{action, arguments, id}})`, only in automations that run on the server, for an integration they reference. Find its actions and pinned release with list_integration_actions first. Use a stable id made from the event, for retries.

## Secrets

Put `'Bearer secret:<name>'` in a HEADER VALUE and the host puts the real value there; the plugin never sees it. In a URL or body it is refused. DECLARE every secret in the `manifest`, as above: the plugin page then shows a labelled field for each, and the plugin may only call the origins declared there. You cannot store a secret yourself: write the plugin, then tell the user to open it and fill in the fields.

## Automations

- For a new one, pass its `workspace` and explicit `connections` (an empty list when none). A workspace changes no permissions and starts no job.
- For an attached draft, read it and the integration it references first, then update that draft by passing its subject as `plugin`. Keep its event filters and automation-integrations references. Do not replace the integration source or duplicate the draft.
- Integrations sync without automations. Do not change their sync schedule as part of an automation.
- In a manual preview, integration writes return needs_review and nothing is sent, also when the automation has an automatic-action grant. Scheduled and event runs can write under a grant that exists. Never say a prepared write was sent.
- A grant is tied to the exact code and connection, expires after 30 days, and either asks for a review of each write or allows them. Apps need an explicit one too. Never enable one through a tool: approving and enabling is up to the user. A run that waits for approval goes on with the same event after it, and calls that were done are not done again.

## Then

Test with run_plugin, and fix what it reports. If the user wants it to happen regularly rather than when they press a button, call schedule_plugin: what a scheduled run proposes waits for the user to review.
