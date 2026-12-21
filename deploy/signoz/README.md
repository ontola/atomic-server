# SigNoz dashboard for AtomicServer latency

`atomic-latency-dashboard.json` answers *when* AtomicServer and the web app are
slow, and where the time goes. It reads what a server exports with
`ATOMIC_TRACING=opentelemetry` (see "Performance telemetry" in
`docs/src/atomicserver/installation.md`):

| Panel | Source |
| --- | --- |
| WebSocket frame p50 / p95 / p99 by kind | `atomic.ws.frame.duration`, by `ws.kind` (`get`, `query`, `get_many`, `commit`, `sync`, `sync_push`, `sub`, `auth`, `blob`, ...) |
| Queue wait vs total | `atomic.ws.frame.queue` against `atomic.ws.frame.duration` |
| Frames by outcome | count of `atomic.ws.frame.duration`, by `ws.outcome` (`ok`, `error`, `busy`) |
| Slowest HTTP routes | `atomic.http.request.duration` p99, by `http.route` (a pattern, never a raw path) |
| Browser operations p95 / p99 | `atomic.client.op.duration`, by `client.op` |
| List loads split | `collection.load` against `collection.server`, `collection.local`, `clientdb.queue` |
| Long tasks | `client.op = longtask`, by `client.browser` |
| Slowest WebSocket frames | root spans `ws <kind>` with `ws.queue_ms`, `ws.work_ms` |
| Slow browser operations | `client.slow_op` spans (each reported operation over 1 s) |

## Import

1. In SigNoz: **Dashboards**, **New dashboard**, **Import JSON**, and paste the
   file (or upload it).
2. Pick the deployment with the `service` variable at the top. The values are
   the `service.name`s: `atomic-server-atomicdata-dev` (the atomicdata.dev
   deploy), `atomic-server-atomic-place` (atomic.place nodes) and
   `atomic-server` (the default). Edit the variable to add another. The same
   workspace may hold other products; every panel filters on `service.name`.
3. A panel that stays empty usually has a metric name SigNoz spells
   differently. Older SigNoz versions store `atomic.ws.frame.duration` as
   `atomic_ws_frame_duration`; pick the metric again in the panel's query
   builder.

The JSON was written by hand against SigNoz's v4 dashboard format and not
exported from a running instance, so expect to touch up a panel or two after
the first import. Export it again afterwards and commit that version.

## Suggested alert

**WebSocket frames slow for 10 minutes**: Alerts, New alert, Metrics based.

- Metric `atomic.ws.frame.duration`, aggregation `p99`, group by `ws.kind`,
  filter `service.name = atomic-server-atomicdata-dev`.
- Condition: above **2000** (ms), **all the time** in the last **10 minutes**.
- Severity warning; notify the team channel.

A second one worth having: `atomic.client.op.duration` p95 for
`client.op = collection.load` above 3000 ms for 15 minutes (lists the user
waits for).
