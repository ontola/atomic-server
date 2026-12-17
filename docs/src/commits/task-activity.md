# Task activity preview

In My tasks, open **Work on this task**. A banner shows the active task in
this tab, including while editing other resources. **Stop working** ends the
context; starting another task switches it. Reloading ends the active
context, not the retained task activity. **Task activity** in the task row
shows readable, verified matching changes.

This preview supports authored browser edits to existing canonical DID
resources on the same hosted drive. It does not label background sync,
other tabs, new-resource genesis, deletion, or unhosted edits. There is no
implicit MCP context or retroactive reclassification.

The first use needs a writer to initialize a random task-specific key on
the existing task. The author adds an optional HMAC proof to the fresh
Loro change token. The signed commit already includes those Loro bytes, so
the envelope format, old signature input, and per-resource merge are
unchanged. The marker contains no task ID, task label, shared tag or key;
its input includes the resource identity and unique change token. The
read endpoint checks both task and changed-resource permissions before
returning activity. The task key is visible to an authorized task reader;
revocation cannot erase keys or history previously received.

The server returns at most 100 results and rejects a preview with more than
2,000 readable canonical resources. Drive enumeration and the per-resource
retained-envelope reads are not bounded by that limit. The timestamp and
signer describe the matching retained envelope, not necessarily the original
edit when a later snapshot repeats an older token. No activity store or index
is authoritative. The existing retention settings are unchanged: use audit
retention for historical coverage; compact history can omit older changes.
A receiving node must have the verified envelopes to list authorship,
not merely a state snapshot. Concurrent first-time initialization is not
a supported workflow for this preview; initialize the task once before
asking multiple people to tag work.
