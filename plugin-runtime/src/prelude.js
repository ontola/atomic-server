// Installed before the plugin's own source.
//
// Everything a plugin can reach that is not plain JavaScript is defined here
// and in `web.js`, so the surface is two readable files rather than a set of
// host functions discovered by trial.
globalThis.__atomic = (function () {
  const input = JSON.parse(__inputJson);

  function unwrap(result) {
    const parsed = JSON.parse(result);
    if (parsed.error !== undefined) throw new Error(parsed.error);
    return parsed.ok;
  }

  // The host ABI (`atomic:host`): the same functions, names and error codes as
  // every other kind of app. A failure throws an Error with `.code`.
  function abi(name, ...args) {
    const r = JSON.parse(__hostAbi(name, JSON.stringify(args)));
    if (r.error !== undefined) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return JSON.parse(r.ok);
  }

  // ---- The clock ----
  //
  // Frozen to the trigger so two runs over one input agree: the browser
  // sandbox does the same, and fixtures depend on it. Only a background run,
  // which the host marks (`clock: "real"`), sees time pass: it paces requests
  // and stops at a deadline, and has no fixture to agree with.
  const NativeDate = Date;
  const real = input.clock === 'real';
  const frozen = input.trigger.at;
  // Timers on a frozen clock fire in order, in no time at all.
  let virtual = 0;
  const started = NativeDate.now();

  if (!real) {
    class FrozenDate extends NativeDate {
      constructor(...args) {
        if (args.length === 0) super(frozen);
        else super(...args);
      }
      static now() { return frozen; }
    }

    globalThis.Date = FrozenDate;

    // mulberry32, seeded from the input, matching the browser.
    let seed = input.seed !== undefined ? input.seed : hashInput(input);
    globalThis.Math.random = function () {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashInput(i) {
    const text = `${i.trigger.kind}:${i.trigger.at}:${i.cursor ?? ''}`;
    let hash = 2166136261;
    for (let n = 0; n < text.length; n++) {
      hash ^= text.charCodeAt(n);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  globalThis.__atomicClock = {
    monotonic: () => (real ? NativeDate.now() - started : virtual),
  };
  // 32 bits for `crypto.getRandomValues`, from the system. Only on a real
  // clock: a run that must repeat has `Math.random`, seeded, and anything it
  // took from `crypto` there would be predictable while looking secret.
  globalThis.__atomicEntropy = () => {
    if (!real)
      throw new Error('crypto.getRandomValues and crypto.randomUUID are not available in a run on a frozen clock: the same input must give the same run. Use Math.random for values that need not be secret.');
    return __hostEntropy();
  };

  // ---- Timers ----
  //
  // There is no event loop: the runtime drains the promise jobs, and when
  // none are left and the run has not settled it fires the next timer
  // (`__atomicNextTimer`). Waiting for it is a host call that sleeps without
  // holding a thread; on a frozen clock nothing waits.
  const timers = [];
  let timerId = 0;
  const hostSleep = ms => {
    if (real && ms > 0) abi('time.sleep', ms);
    else virtual += Math.max(0, ms);
  };
  globalThis.setTimeout = function (callback, delay, ...args) {
    if (typeof callback !== 'function') throw new TypeError('setTimeout takes a function');
    const id = ++timerId;
    const ms = Math.max(0, Number(delay) || 0);
    timers.push({ id, at: globalThis.__atomicClock.monotonic() + ms, callback, args });
    return id;
  };
  globalThis.clearTimeout = function (id) {
    const at = timers.findIndex(timer => timer.id === id);
    if (at >= 0) timers.splice(at, 1);
  };
  globalThis.__atomicNextTimer = function () {
    if (!timers.length) return false;
    let next = 0;
    for (let i = 1; i < timers.length; i++)
      if (timers[i].at < timers[next].at || (timers[i].at === timers[next].at && timers[i].id < timers[next].id))
        next = i;
    const [timer] = timers.splice(next, 1);
    hostSleep(timer.at - globalThis.__atomicClock.monotonic());
    timer.callback(...timer.args);
    return true;
  };
  /** Resolves after `ms`. In a background run the wait is real. */
  globalThis.sleep = ms => new Promise(resolve => globalThis.setTimeout(resolve, ms));

  input.integration = function (request) {
    return JSON.parse(unwrap(__hostAction(JSON.stringify(request))));
  };
  globalThis.store = {
    get: (subject) => abi('store.get', subject),
    getMany: (subjects) => abi('store.get-many', subjects),
    query: (spec) => abi('store.query', spec),
    apply: (intents) => abi('store.apply', intents),
  };
  globalThis.net = { fetch: (request) => abi('net.fetch', request) };
  globalThis.calls = {
    providers: (name) => abi('calls.providers', name),
    describe: (name) => abi('calls.describe', name),
    call: (name, fn, args, handles = []) => abi('calls.call', name, fn, args, handles),
  };

  // The older `ctx.*` names, as thin shims over the ABI with their old shapes:
  // `http` takes a URL request, `read` returns JSON-AD, `query` returns
  // subjects matching an exact string value.
  input.http = (request) => abi('net.fetch', request);
  input.read = (subject) => {
    const { subject: id, propvals } = abi('store.get', subject);
    return Object.fromEntries([['@id', id], ...propvals.map((pv) => [pv.property, pv.value.val])]);
  };
  input.query = (property, value) => {
    const subjects = [];
    let cursor = null;
    do {
      const page = abi('store.query', {
        filters: [{ property, op: 'eq', value: { tag: 'string', val: value } }],
        limit: 500,
        cursor,
      });
      subjects.push(...page.subjects);
      if (!page.complete && !page.cursor) throw new Error('sandbox query is incomplete');
      cursor = page.cursor;
    } while (cursor);
    return subjects;
  };

  // ---- `ctx.store`: the store a view's frame gets ----
  //
  // Same names and shapes as `@tomic/plugin`'s store, so the module that runs
  // in a frame runs here unchanged. Each call is one function of the host
  // (`view.*`), which answers only a background run a person turned on; in
  // any other run they are refused, and the run proposes through `intents`.
  // The calls return at once (the host does the waiting), wrapped in promises
  // because the frame's are.
  const view = (name, args = {}) => abi('view.' + name, args);
  const IS_A = 'https://atomicdata.dev/properties/isA';

  function makeResource(subject, propVals, title = subject) {
    const props = { ...propVals };
    const changed = new Set();
    const removed = new Set();
    let destroyed = false;

    const made = {
      subject,
      title,
      get props() { return { ...props }; },
      get(property) { return props[property]; },
      set(property, value) {
        props[property] = value;
        changed.add(property);
        removed.delete(property);
        return this;
      },
      remove(property) {
        delete props[property];
        changed.delete(property);
        removed.add(property);
        return this;
      },
      getClasses() {
        const isA = props[IS_A];
        return Array.isArray(isA) ? isA : [];
      },
      hasClasses(...classes) {
        const own = this.getClasses();
        return classes.every(c => own.includes(c));
      },
      async save() {
        if (destroyed) throw new Error('This resource was destroyed.');
        const remove = [...removed];
        const changedVals = Object.fromEntries([...changed].map(property => [property, props[property]]));
        view('save', { subject, propVals: changedVals, ...(remove.length ? { remove } : {}) });
        for (const property of remove) removed.delete(property);
        for (const property of Object.keys(changedVals)) changed.delete(property);
        return this;
      },
      async destroy() {
        view('destroy', { subject });
        destroyed = true;
      },
    };
    // As in the frame: its name in JSON-AD.
    return Object.defineProperty(made, '@id', { value: subject });
  }

  const resource = r => makeResource(r.subject, r.props, r.title);

  input.store = {
    async getApp() { return input.app; },
    async getData() { return input.target ? { resource: input.target } : undefined; },
    async getContext() { return { subject: input.target ?? input.app, agent: input.actor }; },
    async getResource(subject) { return resource(view('get', { subject })); },
    async getMany(subjects) {
      const list = Array.from(subjects ?? []);
      if (list.length > 100) throw new Error('getMany reads at most 100 subjects at a time; ask in batches');
      if (list.length === 0) return [];
      return view('getMany', { subjects: list }).map(entry =>
        entry.error === undefined ? resource(entry) : { subject: entry.subject, error: entry.error });
    },
    async query(args) {
      // JSON leaves an undefined value out, and then everything matches.
      for (const each of [args, ...[args?.filters ?? []].flat()])
        for (const key of ['property', 'value'])
          if (Object(each) === each && key in each && each[key] === undefined)
            throw new Error('store.query: `' + key + '` is undefined, which would match everything.');
      return view('query', { ...args });
    },
    async newResource({ parent, isA = [], propVals = {} } = {}) {
      return resource(view('create', { parent, isA, propVals }));
    },
    documents: {
      async getMarkdown(subject) { return view('getMarkdown', { subject }); },
      async read(subject) { return view('readMarkdown', { subject }); },
      async setMarkdown(subject, markdown, { ifVersion } = {}) {
        view('setMarkdown', { subject, markdown, ifVersion });
      },
    },
    files: {
      async importFromUrl({ url, parent, filename, mimeType }) {
        return view('importFile', { url, parent, filename, mimeType });
      },
    },
    proxy: {
      async request({ platform, connectionId, path, method = 'GET', query, body, ifMatch }) {
        return view('proxyRequest', { platform, connectionId, path, method, query, body, ifMatch });
      },
      async connections({ platform }) { return view('proxyConnections', { platform }); },
      async platforms() { return view('proxyPlatforms', {}); },
      async document({ platform }) { return view('proxyDocument', { platform }); },
    },
  };
  /** As the global: for a module that takes everything from `ctx`. */
  input.sleep = globalThis.sleep;

  return input;
})();
