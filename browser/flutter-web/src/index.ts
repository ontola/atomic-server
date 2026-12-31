/**
 * What packages/atomic_sync_web calls: `@tomic/lib` with arguments and
 * answers that cross to Dart as strings and bytes. One store at a time, on
 * one server, as one agent; it lives in memory, so nothing of a workspace
 * stays on a shared computer. Knows nothing of the app on top.
 */
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  type Agent,
  AtomicError,
  type ChatLogEntry,
  ErrorType,
  type JSONArray,
  type JSONValue,
  LoroLoader,
  type Resource,
  SaveQueuedError,
  Store,
  StoreEvents,
  Agent as AgentClass,
  canonicalIdentifier,
  core,
  createSlotSeed,
  dataBrowser,
  ensureSlot,
  generateInviteToken,
  isAgentSubject,
  isAtomicIdentifier,
  isSlotOrigin,
  listChatLogEntries,
  orderChildren,
  sameAgent,
  server,
  signRequest,
  standardSlots,
  verifiedInviteServer,
} from '@tomic/lib';
import { forgetAgent, keepAgent, keptAgent } from './agent-storage.js';
import { mentions } from './mentions.js';
import { fromTyped, resourceProps, type TypedProps } from './values.js';

const SORT_ORDER = 'https://atomicdata.dev/properties/sortOrder';
const DRIVE = 'https://atomicdata.dev/properties/drive';
const BLOB = 'https://atomicdata.dev/properties/blob';
/** `CHAT_LOG_CAPACITY` in lib/src/chat_log.rs. */
const PAGE_CAPACITY = 256;
/** `MAX_UPLOAD_BYTES` in lib/src/host/files.rs. */
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const FOLLOW_TIMEOUT_MS = 60_000;
/** How long a write may wait for a server that says it is busy. */
const QUEUED_TIMEOUT_MS = 60_000;
const RESYNC_RETRY_MS = 5_000;

type Kind =
  | 'notFound'
  | 'unauthorized'
  | 'network'
  | 'invalid'
  | 'storage'
  | 'other';

/** The kinds of `StoreErrorKind` in packages/atomic_sync. */
class BridgeError extends Error {
  public constructor(
    public readonly kind: Kind,
    message: string,
  ) {
    super(message);
  }
}

function asBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  const message = e instanceof Error ? e.message : String(e);

  if (e instanceof AtomicError) {
    switch (e.type) {
      case ErrorType.NotFound:
        return new BridgeError('notFound', message);
      case ErrorType.Unauthorized:
        return new BridgeError('unauthorized', message);
      default:
    }
  }

  // A refused commit comes back as a plain error with the server's sentence.
  if (message.startsWith('Unauthorized')) {
    return new BridgeError('unauthorized', message);
  }

  return new BridgeError(
    // What a failed `fetch` says in Chrome, Firefox and Safari.
    /fetch|network|load failed|not connected/i.test(message)
      ? 'network'
      : 'other',
    message,
  );
}

type OutboxEntry = NonNullable<ReturnType<Store['outbox']['getEntry']>>;
type Listener = (kind: string, subject: string) => void;

const notConnected = () =>
  new BridgeError('network', 'Not connected to a server.');

class Bridge {
  private store: Store | undefined;
  private agent: Agent | undefined;
  private origin: string | undefined;
  private stop: (() => void)[] = [];
  /** What is followed, and the loading of what will be. */
  private readonly followed = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  /** Reconnected, but not yet told what changed in between. */
  private behind = false;

  /** The children by parent, and which resources changed since it was made. */
  private readonly children = new Map<string, Set<string>>();
  private readonly parents = new Map<string, string>();
  private readonly stale = new Set<string>();

  public constructor(private readonly emit: Listener) {}

  // Who signs

  /** The agent kept in this browser, if any: its subject. */
  public async restore(): Promise<string | undefined> {
    this.agent = await keptAgent();

    return this.agent?.subject && canonicalIdentifier(this.agent.subject);
  }

  /** Signs as the agent of `secret`; with `keep` also after a reload. */
  public async signIn(secret: string, keep: boolean): Promise<string> {
    let agent: Agent;

    try {
      agent = await AgentClass.fromSecret(secret.trim());
    } catch {
      throw new BridgeError('invalid', 'This is not an agent secret.');
    }

    if (!agent.subject) {
      throw new BridgeError('invalid', 'This secret names no agent.');
    }

    if (keep) await keepAgent(agent, secret.trim());
    this.agent = agent;
    const origin = this.origin;
    this.close();
    if (origin) await this.connect(origin);

    return canonicalIdentifier(agent.subject);
  }

  public async signOut(): Promise<void> {
    this.close();
    this.origin = undefined;
    this.agent = undefined;
    await forgetAgent();
  }

  /** The drive derived from the agent's key: its own on every device. */
  public async homeDrive(): Promise<string> {
    return canonicalIdentifier(await this.me().privateDriveSubject());
  }

  // The server

  /** With the server, and up to date with it. */
  public isConnected(): boolean {
    return !this.behind && (this.store?.serverConnected ?? false);
  }

  public async connect(origin: string, timeoutMs = 15_000): Promise<void> {
    let url: URL;

    try {
      url = new URL(origin);
    } catch {
      throw new BridgeError('invalid', `${origin} is not a server address.`);
    }

    await LoroLoader.initializeLoro();

    if (!this.store || this.origin !== url.origin) {
      this.close();
      this.origin = url.origin;
      this.store = this.open(url.origin);
    }

    if (!(await this.store.waitForServerConnected(timeoutMs))) {
      throw new BridgeError('network', `Could not reach ${url.host}.`);
    }
  }

  public close(): void {
    for (const stop of this.stop) stop();
    this.stop = [];
    // Not remembered: that would also keep the next store on this origin, or
    // a data browser there, from connecting.
    this.store?.disconnect(false);
    this.store = undefined;
    this.behind = false;
    this.followed.clear();
    this.loading.clear();
    this.children.clear();
    this.parents.clear();
    this.stale.clear();
  }

  private open(serverUrl: string): Store {
    // Without a local database an edit made offline would be lost with the
    // tab, so it is refused instead.
    const store = new Store({
      serverUrl,
      agent: this.me(),
      requireOnlineWrites: true,
    });
    this.stop = [
      store.on(StoreEvents.ResourceUpdated, r => this.changed(r)),
      store.on(StoreEvents.ResourceRemoved, r => {
        const subject = canonicalIdentifier(r);
        this.unlink(subject);
        this.stale.delete(subject);
        this.emit('destroyed', subject);
      }),
      store.on(StoreEvents.ConnectionChanged, connected => {
        // The live subscriptions come back by themselves; what changed while
        // away does not.
        this.behind = connected && this.followed.size > 0;
        this.emit('connection', '');
        if (this.behind) void this.catchUp(store);
      }),
    ];
    // Someone who chose to be offline in a data browser on this origin did
    // not choose that here, where nothing works without the server.
    store.openWebSocket(serverUrl);

    return store;
  }

  /** Fetches what changed while away, until it worked or the server is gone. */
  private async catchUp(store: Store): Promise<void> {
    const current = () => this.store === store && store.serverConnected;

    while (current() && this.behind) {
      try {
        await Promise.all(
          [...this.followed].map(async subject => {
            try {
              await this.fetch(store, subject);
            } catch (e) {
              const { kind } = asBridgeError(e);
              if (kind !== 'notFound' && kind !== 'unauthorized') throw e;

              // Deleted, or no longer shared.
              if (current()) {
                this.followed.delete(subject);
                this.drop(store, subject);
              }

              return;
            }

            await this.pull(subject);
          }),
        );
        if (!current()) return;
        this.behind = false;
        this.emit('connection', '');
      } catch {
        await new Promise(resolve => setTimeout(resolve, RESYNC_RETRY_MS));
      }
    }
  }

  /**
   * Brings the drive `subject` and everything in it here and keeps it up to
   * date. Another resource is followed on its own.
   */
  public async follow(subject: string): Promise<void> {
    const drive = canonicalIdentifier(subject);
    if (this.followed.has(drive) && this.ready(drive)) return;
    let loading = this.loading.get(drive);

    if (!loading) {
      loading = this.load(this.open_(), drive).finally(() => {
        if (this.loading.get(drive) === loading) this.loading.delete(drive);
      });
      this.loading.set(drive, loading);
    }

    await loading;
  }

  private async load(store: Store, drive: string): Promise<void> {
    await this.fetch(store, drive);
    const unsubscribe = this.followed.has(drive)
      ? undefined
      : store.subscribeLive(drive);

    try {
      await this.pull(drive);
      if (this.store !== store) throw notConnected();
    } catch (e) {
      unsubscribe?.();
      throw e;
    }

    if (unsubscribe) this.stop.push(unsubscribe);
    this.followed.add(drive);
  }

  private async fetch(store: Store, subject: string): Promise<void> {
    const resource = await store.fetchResourceFromServer(subject);
    if (resource.error) throw resource.error;
    this.changed(resource);
  }

  private isDrive(subject: string): boolean {
    return !!this.store?.resources
      .get(subject)
      ?.hasClasses(server.classes.drive);
  }

  /** Everything of a drive that changed; nothing for another resource. */
  private async pull(drive: string): Promise<void> {
    const store = this.open_();
    if (!this.isDrive(drive)) return;

    await store.getWebSocketForSubject(drive)?.resyncDrive(drive);
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (store.activeDriveSync(drive)) return;
        done();
        if (store.hasCompletedDriveSyncFor(drive)) resolve();
        else reject(new BridgeError('network', `Could not load ${drive}.`));
      };

      const off = store.on(StoreEvents.SyncStatusChanged, check);
      const timer = setTimeout(() => {
        done();
        reject(new BridgeError('network', `Loading ${drive} took too long.`));
      }, FOLLOW_TIMEOUT_MS);

      function done() {
        off();
        clearTimeout(timer);
      }

      check();
    });
  }

  // Resources

  public getResource(subject: string): { subject: string; props: TypedProps } {
    const found = this.get(subject);

    return {
      subject: canonicalIdentifier(found.subject),
      props: resourceProps(found),
    };
  }

  public async saveChanges(
    subject: string,
    set: TypedProps,
    remove: string[],
  ): Promise<void> {
    const resource = this.writable(subject);
    await this.put(resource, set);
    for (const property of remove) resource.remove(property);
    await this.save(resource);
  }

  public async createResource(values: TypedProps): Promise<string> {
    const { [core.properties.isA]: isA, [core.properties.parent]: parent } =
      values;
    const rest = Object.fromEntries(
      Object.entries(values).filter(
        ([p]) => p !== core.properties.isA && p !== core.properties.parent,
      ),
    );

    if (!parent) throw new BridgeError('invalid', 'A resource needs a parent.');

    return this.create(
      parent[1] as string,
      isA ? (fromTyped(isA).value as string[]) : [],
      rest,
    );
  }

  private async create(
    parent: string,
    isA: string[],
    values: TypedProps,
    before?: (resource: Resource) => void,
  ): Promise<string> {
    const resource = await this.online().newResource({
      parent,
      isA,
      deferGenesis: true,
    });
    await this.put(resource, values);
    before?.(resource);
    await this.save(resource);

    return canonicalIdentifier(resource.subject);
  }

  public async createDrive(name: string): Promise<string> {
    const drive = await this.online().createDrive(name, { personal: false });
    this.changed(drive);
    await this.follow(drive.subject);

    return canonicalIdentifier(drive.subject);
  }

  public async destroyResource(subject: string): Promise<void> {
    const store = this.online();
    const resource = this.get(subject);

    try {
      // It also returns when the delete only waits in the queue, and throws
      // when a busy server will still take it.
      const failure = await resource.destroy().then(
        () => undefined,
        (e: unknown) => e,
      );
      const queued = store.outbox.getEntry(resource.subject);
      if (queued && !queued.lastAttemptFailure) await this.sent(store, queued);
      else if (failure) throw failure;
      else if (queued) throw queued.lastAttemptFailure!.cause;
    } catch (e) {
      // Everyone else still has it, so this page does too.
      store.outbox.discard(resource.subject);

      if (this.store === store) {
        store.clearDestroyed(resource.subject);
        store.addResource(resource, { skipCommitCompare: true });
        this.changed(resource);
      }

      throw e;
    }
  }

  public childSubjects(parent: string, limit: number): string[] {
    this.relink();
    const store = this.open_();
    const all = [...(this.children.get(canonicalIdentifier(parent)) ?? [])];

    const sortOrder = (s: string) => {
      const value = store.resources.get(s)?.get(SORT_ORDER);

      return typeof value === 'number' ? value : undefined;
    };

    const entries = all
      .filter(s => this.ready(s))
      .map(subject => ({
        subject,
        created: store.resources.get(subject)?.getCreatedAt(),
      }))
      .sort(
        (a, b) =>
          (a.created ?? 0) - (b.created ?? 0) ||
          a.subject.localeCompare(b.subject),
      )
      .map(({ subject, created }, index) => ({
        subject,
        index,
        key: sortOrder(subject) ?? created,
      }));

    return orderChildren(entries).slice(0, limit);
  }

  public async search(
    query: string,
    drive: string | undefined,
    isA: string | undefined,
    limit: number,
  ): Promise<object[]> {
    const store = this.open_();
    const subjects = await store.search(query, {
      limit,
      parents: drive,
      filters: isA ? { [core.properties.isA]: isA } : undefined,
    });
    const hits = await Promise.all(
      subjects.map(async (subject, index) => {
        const r = this.ready(subject)
          ? this.get(subject)
          : await store.getResource(subject).catch(() => undefined);
        if (!r || r.error) return undefined;

        return {
          subject: canonicalIdentifier(r.subject),
          title: r.title,
          className: r.getClasses()[0] ?? '',
          drive: this.driveOf(r) ?? '',
          score: 1 / (index + 1),
        };
      }),
    );

    return hits.filter(h => h !== undefined);
  }

  // Lists

  public async editList(
    subject: string,
    property: string,
    replace: [index: number, item: JSONValue][],
    remove: number[],
    push: JSONValue[],
  ): Promise<void> {
    const resource = this.writable(subject);
    resource.ensureUndoManager();
    const now = resource.get(property);
    const items = Array.isArray(now) ? ([...now] as JSONArray) : [];

    for (const [index, item] of replace) {
      if (index < 0 || index >= items.length) {
        throw new BridgeError('invalid', `There is no item ${index}.`);
      }

      items[index] = item;
    }

    const gone = new Set(remove);
    resource.replaceListItems(property, [
      ...items.filter((_, i) => !gone.has(i)),
      ...push,
    ]);
    await this.save(resource);
  }

  public async undo(subject: string): Promise<boolean> {
    const resource = this.writable(subject);
    if (!resource.undo()) return false;
    await this.save(resource);

    return true;
  }

  public async redo(subject: string): Promise<boolean> {
    const resource = this.writable(subject);
    if (!resource.redo()) return false;
    await this.save(resource);

    return true;
  }

  // Files

  public async uploadFile(
    parent: string,
    filename: string,
    mimetype: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<string> {
    if (!bytes.length) throw new BridgeError('invalid', 'The file is empty.');

    if (bytes.length > MAX_UPLOAD_BYTES) {
      throw new BridgeError('invalid', 'The file is larger than 64 MB.');
    }

    // Not `Store.uploadFiles`: without a local database that has the server
    // name the File after its bytes, one resource for everyone's copy.
    const hash = bytesToHex(blake3(bytes));
    const file = await this.create(parent, [server.classes.file], {
      [server.properties.filename]: ['string', filename.trim() || 'file'],
      [server.properties.filesize]: ['integer', bytes.length],
      [server.properties.mimetype]: [
        'string',
        mimetype.trim().toLowerCase() || 'application/octet-stream',
      ],
      [server.properties.internalId]: ['string', hash],
      [BLOB]: ['link', `atomic:blob:${hash}`],
      [server.properties.downloadUrl]: [
        'string',
        `${this.origin}/download/files/${hash}`,
      ],
    });

    // Second, as the server only takes bytes that a resource refers to.
    try {
      const response = await fetch(`${this.origin}/blob/${hash}`, {
        method: 'PUT',
        body: bytes,
        headers: { 'Content-Type': 'application/octet-stream' },
      });

      if (!response.ok) {
        throw new BridgeError(
          'network',
          `The server did not take the file (HTTP ${response.status}).`,
        );
      }
    } catch (e) {
      await this.destroyResource(file).catch(() => undefined);
      throw e;
    }

    return file;
  }

  public async readFile(file: string): Promise<Uint8Array | undefined> {
    const hash = this.get(file).get(server.properties.internalId);
    if (typeof hash !== 'string') return undefined;
    const url = `${this.origin}/download/files/${hash}`;
    const response = await fetch(url, {
      headers: await signRequest(url, this.me(), {}),
    });
    if (response.status === 404) return undefined;

    if (!response.ok) {
      throw new BridgeError(
        response.status === 401 ? 'unauthorized' : 'network',
        `The server answered ${response.status} for the file.`,
      );
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  // Comments, as lib/src/host/comments.rs reads and writes them

  public readComments(about?: string, drive?: string): object[] {
    const me = this.agent?.subject;
    const out = this.pages(about, drive).flatMap(page => {
      const doc = page.getLoroDoc();
      if (!doc) return [];
      const subject = canonicalIdentifier(page.subject);
      const common = {
        page: subject,
        drive: this.driveOf(page) ?? '',
        about: this.link(page, dataBrowser.properties.about) ?? '',
      };

      return listChatLogEntries(doc)
        .filter(({ entry }) => entry.t?.trim())
        .map(({ key, entry }) => ({
          ...common,
          id: `${subject}#${key}`,
          author: canonicalIdentifier(entry.a),
          mine: !!me && sameAgent(entry.a, me),
          text: entry.t,
          c: entry.c,
          mentions: mentions(entry.t),
          reply_to: entry.r,
          edited: entry.e,
          anchor: entry.sel,
        }));
    });

    return out.sort((a, b) => a.c - b.c || a.id.localeCompare(b.id));
  }

  public async postComment(
    about: string,
    text: string,
    drive?: string,
    replyTo?: string,
    anchor?: string,
  ): Promise<string> {
    if (!text.trim()) {
      throw new BridgeError('invalid', 'Cannot post an empty comment');
    }

    this.online();
    const target = canonicalIdentifier(about);
    const audience = drive ?? this.driveOf(this.get(target));

    if (!audience) {
      throw new BridgeError('invalid', `No drive known for ${about}`);
    }

    const entry = {
      t: text.trim(),
      r: replyTo || undefined,
      sel: anchor?.trim() || undefined,
    };
    const newest = this.pages(target, audience).at(-1);

    if (newest && newest.countChatLogEntries() < PAGE_CAPACITY) {
      const key = newest.addChatLogEntry(entry);
      await this.save(newest);

      return `${canonicalIdentifier(newest.subject)}#${key}`;
    }

    let key: string | undefined;
    const page = await this.create(
      await this.commentsFolder(audience),
      [dataBrowser.classes.chatLog],
      { [dataBrowser.properties.about]: ['link', target] },
      r => (key = r.addChatLogEntry(entry)),
    );

    return `${page}#${key}`;
  }

  public async editComment(id: string, text: string): Promise<void> {
    if (!text.trim()) {
      throw new BridgeError('invalid', 'Cannot save an empty comment');
    }

    const { page, key, entry } = this.ownEntry(id);
    page.putChatLogEntry(key, { ...entry, t: text.trim(), e: Date.now() });
    await this.save(page);
  }

  public async deleteComment(id: string): Promise<void> {
    const { page, key } = this.ownEntry(id);
    page.removeChatLogEntry(key);
    await this.save(page);
  }

  private ownEntry(id: string): {
    page: Resource;
    key: string;
    entry: ChatLogEntry;
  } {
    const at = id.lastIndexOf('#');
    const page = this.writable(id.slice(0, at));
    const key = id.slice(at + 1);
    const entry = page.getChatLogEntry(key);
    if (!entry) throw new BridgeError('notFound', `No comment ${id}`);

    if (!sameAgent(entry.a, this.me().subject!)) {
      throw new BridgeError(
        'unauthorized',
        'Only the author can change a comment',
      );
    }

    return { page, key, entry };
  }

  /** The comment pages about `about` (or all) in `drive` (or all), oldest first. */
  private pages(about?: string, drive?: string): Resource[] {
    const target = about && canonicalIdentifier(about);
    const scope = drive && canonicalIdentifier(drive);
    const created = (r: Resource) => r.getCreatedAt() ?? 0;

    return [...(this.store?.resources.values() ?? [])]
      .filter(r => {
        if (!r.isReady() || !r.hasClasses(dataBrowser.classes.chatLog))
          return false;
        const on = this.link(r, dataBrowser.properties.about);

        return (
          !!on &&
          (!target || on === target) &&
          (!scope || this.driveOf(r) === scope)
        );
      })
      .sort(
        (a, b) => created(a) - created(b) || a.subject.localeCompare(b.subject),
      );
  }

  /** The `Comments` folder `drive` points to, made on first use. */
  private async commentsFolder(drive: string): Promise<string> {
    const resource = this.get(drive);
    const known = this.link(resource, dataBrowser.properties.commentsFolder);
    if (known && this.ready(known)) return known;

    if (isSlotOrigin(drive)) {
      const slot = await ensureSlot(
        this.online(),
        createSlotSeed({ origin: drive, ...standardSlots.comments }),
        { pointer: dataBrowser.properties.commentsFolder },
      );
      if (slot) return canonicalIdentifier(slot);
    }

    const folder = await this.create(drive, [dataBrowser.classes.folder], {
      [core.properties.name]: ['string', standardSlots.comments.name],
    });
    await this.put(resource, {
      [dataBrowser.properties.commentsFolder]: ['link', folder],
    });
    await this.save(resource);

    return folder;
  }

  // People and sharing

  /** The resource of an agent, asked of the server once. */
  public async loadAgent(subject: string): Promise<void> {
    if (this.ready(subject) || !isAgentSubject(subject)) return;
    const found = await this.open_().fetchResourceFromServer(subject);
    if (found.error) throw found.error;
  }

  /** A signed invite to `target`, redeemed at this server. */
  public async inviteToken(
    target: string,
    write: boolean,
    expiresAt?: number,
    maxUsages?: number,
    serverOrigin?: string,
  ): Promise<string> {
    return generateInviteToken(
      target,
      this.me(),
      write,
      expiresAt,
      undefined,
      false,
      maxUsages,
      serverOrigin,
    );
  }

  /** Redeems `token` at the server that issued it; returns its target. */
  public async acceptInvite(
    token: string,
  ): Promise<{ target: string; write: boolean }> {
    let authority: string | undefined;
    let invite: Record<string, unknown>;

    try {
      authority = verifiedInviteServer(token);
      invite = JSON.parse(atob(token)) as Record<string, unknown>;
    } catch {
      throw new BridgeError(
        'invalid',
        'This is not a valid invite. Check the link and try again.',
      );
    }

    if (!authority) {
      throw new BridgeError(
        'invalid',
        'This invite can only be opened in the app.',
      );
    }

    if (authority !== this.origin) {
      throw new BridgeError(
        'invalid',
        `Connect to ${authority} to open this invitation.`,
      );
    }

    const url = `${authority}/invites?token=${encodeURIComponent(token)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: await signRequest(
        url,
        this.me(),
        { Accept: 'application/ad+json' },
        { method: 'POST', body: '' },
      ),
    });

    if (!response.ok) {
      throw new BridgeError(
        'unauthorized',
        `The server refused this invitation (HTTP ${response.status}).`,
      );
    }

    return {
      target: canonicalIdentifier(String(invite[server.properties.target])),
      write: invite[server.properties.write] === true,
    };
  }

  // Shared

  private me(): Agent {
    if (!this.agent) throw new BridgeError('unauthorized', 'Signed out.');

    return this.agent;
  }

  private open_(): Store {
    if (!this.store) throw notConnected();

    return this.store;
  }

  /** The store, when a write can reach the server: asked before anything
   * changes, so that what is on the page stays as it was. */
  private online(): Store {
    const store = this.open_();
    if (!store.canCommit) throw notConnected();

    return store;
  }

  /** The resource `subject`, to write to. */
  private writable(subject: string): Resource {
    this.online();

    return this.get(subject);
  }

  private ready(subject: string): boolean {
    const r = this.store?.resources.get(canonicalIdentifier(subject));

    return !!r && r.isReady() && !r.error && !r.new;
  }

  private get(subject: string): Resource {
    const found = this.store?.resources.get(canonicalIdentifier(subject));

    if (!found || !this.ready(subject)) {
      throw new BridgeError('notFound', `${subject} is not here.`);
    }

    return found;
  }

  private async put(resource: Resource, values: TypedProps): Promise<void> {
    for (const [property, typed] of Object.entries(values)) {
      const { value, datatype } = fromTyped(typed);
      await resource.set(property, value, false, datatype);
    }
  }

  /**
   * Saves and waits for the server. What it refuses is dropped here too, so
   * the page does not go on with an edit nobody else will see.
   */
  private async save(resource: Resource): Promise<void> {
    const store = this.open_();
    const isNew = resource.new;

    try {
      await resource.save().catch(async (e: unknown) => {
        if (!(e instanceof SaveQueuedError)) throw e;
        const queued = store.outbox.getEntry(resource.subject);
        if (queued) await this.sent(store, queued);
        resource.commitError = undefined;
      });
      if (resource.commitError) throw resource.commitError;
    } catch (e) {
      store.outbox.discard(resource.subject);
      store.evictResource(resource.subject, false);

      if (!isNew) {
        await store
          .fetchResourceFromServer(resource.subject)
          .catch(() => undefined);
      }

      throw e;
    }

    this.changed(resource);
  }

  /** Waits for a write a busy server asked to send again later. The queue
   * does the sending. */
  private async sent(store: Store, write: OutboxEntry): Promise<void> {
    const until = Date.now() + QUEUED_TIMEOUT_MS;

    while (store.outbox.getEntry(write.subject) === write) {
      if (write.lastAttemptFailure) break;
      if (this.store !== store || !store.canCommit) throw notConnected();

      if (Date.now() > until) {
        throw new BridgeError('network', 'The server is too busy.');
      }

      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (write.lastAttemptFailure) throw write.lastAttemptFailure.cause;
  }

  private link(resource: Resource, property: string): string | undefined {
    const value = resource.get(property);

    return typeof value === 'string' && value
      ? canonicalIdentifier(value)
      : undefined;
  }

  private driveOf(resource: Resource): string | undefined {
    return resource.hasClasses(server.classes.drive)
      ? canonicalIdentifier(resource.subject)
      : this.link(resource, DRIVE);
  }

  private changed(resource: Resource): void {
    const subject = canonicalIdentifier(resource.subject);
    if (!isAtomicIdentifier(subject)) return;
    this.stale.add(subject);
    this.emit('changed', subject);
  }

  private relink(): void {
    for (const subject of this.stale) {
      this.unlink(subject);
      const resource = this.store?.resources.get(subject);
      const parent = resource && this.link(resource, core.properties.parent);
      if (!parent) continue;
      this.parents.set(subject, parent);
      const siblings = this.children.get(parent) ?? new Set();
      this.children.set(parent, siblings.add(subject));
    }

    this.stale.clear();
  }

  /** Takes `subject` and everything in it off the page. */
  private drop(store: Store, subject: string): void {
    this.relink();
    const children = [...(this.children.get(subject) ?? [])];
    store.evictResource(subject);

    for (const child of children) {
      // Followed on its own: its own fetch decides.
      if (!this.followed.has(child)) this.drop(store, child);
    }
  }

  private unlink(subject: string): void {
    const parent = this.parents.get(subject);
    if (parent) this.children.get(parent)?.delete(subject);
    this.parents.delete(subject);
  }
}

/**
 * Opens the bridge. `call` runs one of its methods with JSON arguments and
 * answers JSON; files go through `uploadFile` and `readFile` as bytes. A
 * failure is `{error: {kind, message}}`, never a rejected promise, so Dart
 * need not inspect a JavaScript error.
 */
export function openAtomicWeb(emit: Listener) {
  const bridge = new Bridge(emit);

  const settle = async (run: () => unknown): Promise<string> => {
    try {
      return JSON.stringify({ ok: (await run()) ?? null });
    } catch (e) {
      const { kind, message } = asBridgeError(e);

      return JSON.stringify({ error: { kind, message } });
    }
  };

  return {
    call: (method: string, args: string) =>
      settle(() => {
        const run = bridge[method as keyof Bridge] as (
          ...a: unknown[]
        ) => unknown;
        // Dart sends `null` for an argument left out.
        const list = (JSON.parse(args) as unknown[]).map(a => a ?? undefined);

        return run.apply(bridge, list);
      }),
    uploadFile: (
      parent: string,
      filename: string,
      mimetype: string,
      bytes: Uint8Array<ArrayBuffer>,
    ) => settle(() => bridge.uploadFile(parent, filename, mimetype, bytes)),
    /** The bytes; a string is the failure as `call` gives it, or no file. */
    readFile: async (file: string): Promise<Uint8Array | string> => {
      let bytes: Uint8Array | undefined;
      const answer = await settle(async () => {
        bytes = await bridge.readFile(file);
      });

      return bytes ?? answer;
    },
    isConnected: () => bridge.isConnected(),
  };
}
