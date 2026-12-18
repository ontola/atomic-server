# Task activity preview

Press **Play** on a task to start its private timer. When the link icon
appears beside the clock, Atomic also groups your edits to existing items
in this drive under the task. For example, edit a project document while
the timer runs, then open the history icon in **My tasks** to find that
document. Readers need access to both the task and the edited item.
They cannot see your private time log through this link.

**Pause**, finish the task or start another one to stop adding edits to
the previous task. **Resume** starts a new interval. Reloading this tab
restores the link for the same running interval. A timer started on another
device shows the elapsed time without attaching local edits.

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
