# Calendar feeds

A *calendar feed* shows resources that have a date in another calendar app, such as Google Calendar, Outlook or Apple Calendar.
Someone subscribes once to a secret link.
Their calendar app then fetches the link by itself, so an event that moves, is cancelled or is deleted changes there too.
How soon is up to that app: from every few minutes to about once a day.

Your server has to hold the feed and the events; there is no feed for a drive that no server hosts.

## Making one

A feed is a resource with the class `https://atomicdata.dev/classes/CalendarFeed` in **your private drive**, or another drive that only you read and write. It works once you [signed its settings](#signing-the-settings).

| Property (`https://atomicdata.dev/properties/…`) | Meaning |
| --- | --- |
| `name` | What the calendar is called |
| `feedToken` | The secret in the link, at least 32 characters |
| `feedClasses` | The classes of the resources that are events |
| `feedSources` | The drives to take them from |
| `feedPrivateSources` | Drives whose events show only their time |
| `calendarMapping` | Which properties hold what, as JSON (below) |
| `feedSignature` | Your signature over the settings above, except `name` |

The link is `https://<server>/calendar/<id>/<feedToken>.ics`, where `<id>` is the subject of the feed without `atomic:`.

```json
{
  "start": "https://example.com/properties/startsAt",
  "end": "https://example.com/properties/endsAt",
  "location": "https://example.com/properties/room",
  "description": "https://atomicdata.dev/properties/description",
  "defaultMinutes": 60,
  "include": [
    { "path": ["https://example.com/properties/team", "https://example.com/properties/members"], "values": ["atomic:me"] },
    { "listedIn": "atomic:my-sign-ups", "property": "https://example.com/properties/attends" }
  ],
  "private": [{ "path": ["https://example.com/properties/level"], "values": ["internal"] }],
  "privateTitle": "Busy",
  "cancelled": [{ "path": ["https://example.com/properties/status"], "values": ["cancelled"] }]
}
```

Only `start` is required: a timestamp, a string with a date and time and its offset ([RFC 3339](https://www.rfc-editor.org/rfc/rfc3339), such as `2026-12-19T18:00:00+01:00`), or a date (`YYYY-MM-DD`) for something that takes the whole day.
`include`, `private` and `cancelled` are lists of rules, and one that matches is enough:

- `path` and `values`: follow the properties from the event, and compare what is at the end.
- `listedIn` and `property`: the event is one of the links in that property of that resource.

Flutter apps can use `CalendarFeed` of `atomic_sync`, which makes the feed, its token, its signature and its link.

### Signing the settings

The server reads events with your rights, so it wants to know that the settings are yours.
`feedSignature` is an Ed25519 signature by your agent, in base64url without padding, over this UTF-8 text: the line `atomic-calendar-feed-v1`, a newline, and this JSON in canonical form ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)):

```json
{
  "classes": ["https://example.com/classes/Meeting"],
  "feed": "atomic:<id of the feed>",
  "mapping": { "start": "https://example.com/properties/startsAt" },
  "privateSources": [],
  "sources": ["atomic:<id of a drive>"],
  "token": "<feedToken>"
}
```

The three lists are sorted, without duplicates, and an absent property is an empty list.
Subjects are written with `atomic:`, not `did:ad:`, and those of the feed and the drives without a query string.
Sign again after every change of a setting.
In Rust, `atomic_lib::calendar_feed::sign` does this.

## Who sees what

- Whoever has the link reads the calendar, without signing in. Treat it as a password. A new `feedToken` ends the old link, and so does deleting the feed.
- A feed works only while the one agent that reads and writes its drive has signed its settings. When someone else changes a setting, the link answers 404 until the owner signs again. The agent of the server itself has no feeds.
- Whoever could read the feed knows its link, and whoever could write it can put back settings that you signed before. If you shared a feed, give it a new `feedToken` after you stop sharing it. A new token counts on each server once that server has it.
- A feed shows what its owner may read at that moment. Events in a drive they lose access to disappear.
- An event that is private, by its drive or by a rule, leaves only its time, under `privateTitle`. A `private` rule that cannot be checked, because something in its path is missing or not readable, counts as a match.
- Events that ended more than a year ago are left out.
