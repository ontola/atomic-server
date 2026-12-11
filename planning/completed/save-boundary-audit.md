# What does ‘saved’ mean in AtomicServer?

A writer entered a title in the New Article dialog and pressed Create. The dialog closed. In our test, the save was still waiting at that moment. When we rejected it, the writer got an error toast, the title was gone from the dialog, and the app never navigated to the article. The screen had told the writer it was safe to move on before the application knew the outcome. [Original dialog](https://github.com/ontola/atomic-server/blob/b9e16447adb0998da59acb496391e2d14c8f39ae/browser/data-browser/src/components/forms/NewForm/CustomCreateActions/CustomForms/NewArticleDialog.tsx) · [Failure observed in the audit](https://github.com/ontola/atomic-server/blob/0a1decbd38c7ba343aed4576f1370817d33555d4/planning/save-and-ui-contracts.md)

AtomicServer and its clients have several legitimate answers to “is it saved?” An editor can show the new value, the device can have a recoverable copy, a server can accept the commit, and a second device can read it. Each event matters to a different person. If I close this tab, I care about recovery. If I tell a colleague to open the article, I care about what they can read.

## What the receipt tells the caller

In the TypeScript SDK, `await resource.saveWithReceipt()` returns a status and a boundary. A status of `persisted` can accompany a `memory` boundary. That combination matters if the next line of code is about to throw away the draft. Here are several outcomes an app can encounter. [Receipt definition](https://github.com/ontola/atomic-server/blob/fecb9fd629386f67043588cbc8ade81852d4d467/browser/lib/src/resource.ts) · [Receipt tests](https://github.com/ontola/atomic-server/blob/fecb9fd629386f67043588cbc8ade81852d4d467/browser/lib/src/outbox-client-db.test.ts)

| Receipt boundary | What the caller learned | How to check a stronger claim |
| --- | --- | --- |
| `memory` | The current store holds the edit in memory. A memory-only store loses it when closed. | If the app also writes to storage, reopen that storage and read the value. |
| `local-checkpoint` | The browser completed a local checkpoint on the offline save path. | Reconnect and read the value from another client to check delivery. |
| `server-accepted` | The server accepted the commit. | Read it from a second client to check visibility. Restart the server under the failure conditions you care about to check durability. |
| `none` with `queued` | The SDK batched the child behind an unsaved parent. This call carries no persistence acknowledgement. | Save the parent and check what happened to the child. |

The desktop virtual drive makes the distinction tangible. An NFS write first changes a buffer in memory. A read through the mount can immediately return the new bytes from that same buffer. To check whether the file was actually saved, the regression injects a blob-write failure, retries the flush, opens the file-backed database again, and reconstructs the bytes from the stored File resource. That demonstrates recovery after a failed flush and an orderly reopen. Losing power while the bytes are still in memory is a different experiment. [Virtual-drive regression](https://github.com/ontola/atomic-server/blob/0a1decbd38c7ba343aed4576f1370817d33555d4/desktop/src/vfs.rs)

## What happens between an edit and its acknowledgement?

The native client keeps an outbox of changes to send to peers. In the audited revision, we could start sending an edit, queue a delete of the same resource while the edit was in flight, then release the acknowledgement for the edit. The next drain emptied the queue. From the sender’s perspective the work appeared finished. The receiving transport had seen one edit and **zero deletes**. [Invariant register and reproduction](https://github.com/ontola/atomic-server/blob/c05aae53b0e914e6a3ed3c71ca1a0ca27b8f79a3/INVARIANTS.md)

The proposed repair makes the acknowledgement apply to the edit it belongs to and preserves the later delete for delivery. Its regression holds the transport at precisely that point, then checks that the receiver gets the edit followed by the delete. A separate durability test starts a child process, saves an edit, and exits before the database can close normally. The parent reopens the store, drains the outbox into a replica, and checks the value there. These tests answer two questions that a count of pending items could never settle on its own. [Delivery test](https://github.com/ontola/atomic-server/blob/313a8395a3fc818d5c5e1f766fd8670f9d6133bb/lib/tests/outbox_destroy_during_ack.rs) · [Process-exit test](https://github.com/ontola/atomic-server/blob/313a8395a3fc818d5c5e1f766fd8670f9d6133bb/lib/tests/outbox_save_durability.rs)

## Back to the writer

We changed the Article dialog to keep the title on a failed save and retry the same draft when its subject is unchanged. Then we tried creating a child article against a running server. The dialog appended the title to its parent’s identifier as if the identifier were a web address. The server rejected the resulting DID because a DID of this kind cannot contain a path. The proposed fix lets the store mint the child’s identifier. The browser test then makes an authenticated HTTP read and checks **both the title and the parent** returned by the server. [Article repair](https://github.com/ontola/atomic-server/pull/2847) · [Browser test](https://github.com/ontola/atomic-server/blob/0a1decbd38c7ba343aed4576f1370817d33555d4/browser/e2e/tests/article-creation.spec.ts)

## What if half of Create succeeds?

A blank table needs a row class. We opened New Table on a fresh drive, let it save the class, and made the first table save fail. The dialog closed. Two signed HTTP queries, one for each of the names we entered, found one row class and zero tables. We reopened New Table, entered the same names, and pressed Create again. This time the server had one table and **two distinct row classes**. Reading the table showed that it pointed to the second class. A test that checked only whether the table opened would have passed. [Browser experiment](https://github.com/ontola/atomic-server/blob/9e71ffc10c6bc61b1fc32976b7dd279eeb038d4a/browser/e2e/tests/blank-table-retry.spec.ts)

The proposed repair keeps the draft open and remembers the identities allocated during the first attempt. We ran the same failure against the repair. After retry, the server held one matching table and one matching class. The table referenced the exact class identifier we had recorded after the first attempt. Closing the dialog and starting a separate creation is outside that guarantee. [Blank-table repair](https://github.com/ontola/atomic-server/pull/2871)

For an offline editor, keeping work safely on the device can be enough to let the writer continue. For a share dialog, the person opening the link needs a copy they can reach. When designing either flow, finish the sentence “it is safe for the user to ___,” then write the test from the point of view of whoever has to rely on that promise.
