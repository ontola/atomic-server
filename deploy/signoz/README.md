# SigNoz queries for AtomicServer latency

These queries answer *when* AtomicServer and the web app are slow, and where
the time goes. They read what a server exports with
`ATOMIC_TRACING=opentelemetry` (see "Performance telemetry" in
`docs/src/atomicserver/installation.md`, which lists every exported
attribute).

There is no dashboard file yet. Build the panels below in SigNoz's query
builder once data flows, then export the dashboard from SigNoz and commit that
JSON here. Filter every query on `service.name`: `atomic-server-atomicdata-dev`
(the atomicdata.dev deploy), `atomic-server-atomic-place` (atomic.place nodes)
or `atomic-server` (the default). The workspace may hold other products.

Older SigNoz versions spell metric names with underscores
(`atomic_ws_frame_duration`); pick whichever the metric picker offers.

## Panels

Metrics (Metrics query builder, time series unless noted):

| Panel | Metric | Aggregation | Group by | Filter |
| --- | --- | --- | --- | --- |
| WebSocket frame latency by kind | `atomic.ws.frame.duration` | p50, p95, p99 | `ws.kind` | |
| Queue wait against total | `atomic.ws.frame.queue` and `atomic.ws.frame.duration` | p95 of each, one panel | `ws.kind` | |
| Frames by outcome | `atomic.ws.frame.duration` | count (rate) | `ws.outcome` | |
| Slowest HTTP routes (table) | `atomic.http.request.duration` | p99, top 10 | `http.route`, `http.request.method` | |
| HTTP errors | `atomic.http.request.duration` | count (rate) | `http.route` | `http.response.status_class = 5xx` |
| Browser operations | `atomic.client.op.duration` | p95, p99 | `client.op` | |
| List loads split | `atomic.client.op.duration` | p95 | `client.op` | `client.op IN (collection.load, collection.server, collection.local, clientdb.queue)` |
| Long tasks by browser | `atomic.client.op.duration` | count (rate) and p95 | `client.browser` | `client.op = longtask` |
| App start | `atomic.client.op.duration` | p50, p95 | `client.op`, `client.browser` | `client.op IN (app.first_frame, app.db_open, app.ready)` |

Traces (Traces explorer, list view sorted by duration):

| Panel | Query |
| --- | --- |
| Slowest WebSocket frames | spans with name starting `ws `, columns `ws.kind`, `ws.queue_ms`, `ws.work_ms`, `ws.response_bytes`, `ws.outcome` |
| Slow browser operations | spans named `client slow_op`, columns `client.op`, `client.duration_ms`, `client.server_ms`, `client.local_ms`, `client.queue_ms`, `client.wait_ms`, `client.hidden_ms`, `client.stall_ms`, `client.behind_kb`, `client.browser` |

The Flutter app reports one cold start at a time, in the same metric and
spans. `client.browser` then holds the kind of app: `android-app`, `ios-app` or
`desktop-app`.

- `app.first_frame`: from the start until the start-up screen is on screen.
- `app.db_open`: opening the local store, that step alone.
- `app.ready`: from the start until Home shows its lists.

On Android the start is that of the process, elsewhere `main`, so compare within
one kind of app. Not reported: a warm start, a start in the background, one the
person left before Home, and `app.ready` when somebody had to sign in first. A
start over a second is also a `client slow_op` span with its exact time and
`client.app_version`.

## Suggested alert

**WebSocket frames slow for 10 minutes**: Alerts, New alert, Metrics based.

- Metric `atomic.ws.frame.duration`, aggregation p99, group by `ws.kind`,
  filter `service.name = atomic-server-atomicdata-dev`.
- Condition: above **2000** (ms), **all the time** in the last **10 minutes**.
- Severity warning; notify the team channel.

A second one worth having: `atomic.client.op.duration` p95 for
`client.op = collection.load` above 3000 ms for 15 minutes (lists the user
waits for).

## Turning export off

`deployServer` writes the telemetry settings to `~/.env` on the host, between
`# BEGIN atomic-deploy telemetry` and `# END atomic-deploy telemetry`, only
when the `SIGNOZ_INGESTION_KEY` secret is set. Removing the secret does **not**
remove that block: the next deploy leaves the settings as they are and the
server keeps exporting. To stop, delete the block from `~/.env` on the host and
restart the server. The same goes for a managed atomic.place node, whose block
is in `/opt/atomic/.env.managed`.
