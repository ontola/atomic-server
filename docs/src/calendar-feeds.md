# Calendar feeds

A *calendar feed* shows resources that have a date in another calendar app, such as Google Calendar, Outlook or Apple Calendar.
Someone subscribes once to a secret link.
Their calendar app then fetches the link by itself, so an event that moves, is cancelled or is deleted changes there too.
How soon is up to that app: from every few minutes to about once a day.

Your server has to hold the feed and the events; there is no feed for a drive that no server hosts.

## Making one

A feed is a resource with the class `https://atomicdata.dev/classes/CalendarFeed` directly in **your private drive**, the one whose id follows from your key. The server serves no feed from any other drive (see [below](#who-sees-what)).

| Property (`https://atomicdata.dev/properties/…`) | Meaning |
| --- | --- |
| `name` | What the calendar is called |
| `feedToken` | The secret in the link, at least 32 characters |
| `feedClasses` | The classes of the resources that are events |
| `feedSources` | The drives to take them from |
| `feedPrivateSources` | Drives whose events show only their time |
| `calendarMapping` | Which properties hold what, as JSON (below) |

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

Only `start` is required: a timestamp, or a date for something that takes the whole day.
`include`, `private` and `cancelled` are lists of rules, and one that matches is enough:

- `path` and `values`: follow the properties from the event, and compare what is at the end.
- `listedIn` and `property`: the event is one of the links in that property of that resource.

Flutter apps can use `CalendarFeed` of `atomic_sync`, which makes the feed, its token and its link.

## Who sees what

- Whoever has the link reads the calendar, without signing in. Treat it as a password. A new `feedToken` ends the old link, and so does deleting the feed.
- A feed works only when its owner made it directly in their private drive, the drive whose id follows from their key (`GenesisCert::for_private_drive`). Only the owner may read and write that drive, and they have to have signed the last change of the feed. In any other drive, also an older personal drive with another id, the link answers 404. The agent of the server itself has no feeds.
- If you ever let someone else write in your private drive, check the settings of the feed after you take that right back, and give it a new `feedToken`: they may know the old one.
- A feed shows what its owner may read at that moment. Events in a drive they lose access to disappear.
- An event that is private, by its drive or by a rule, leaves only its time, under `privateTitle`. A `private` rule that cannot be checked, because something in its path is missing or not readable, counts as a match.
- Events that ended more than a year ago are left out.
