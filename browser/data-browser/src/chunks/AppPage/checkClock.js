// @wc-ignore-file
/**
 * Chance and time in the frame of a check (`checkClient` in `appCheck.ts`).
 *
 * `Math.random` gives the same numbers every time an app is tried, so a model
 * that read "7 × 8" in one try can answer it in the next. Each opening in a
 * try has its own, as apps make ids of them too. `crypto` stays as it is.
 *
 * Time is real until `skip`: then the timers of the app run one after the
 * other, each at the moment it was set for, without the waiting in between.
 */

/** The most callbacks in one `skip`, and how long it may really take. */
const MOST_CALLS = 20_000;
const MOST_REAL_MS = 5000;
const FRAME_MS = 16;

export function checkClock(opening) {
  Math.random = randomFrom(opening);

  const real = {
    now: performance.now.bind(performance),
    date: Date.now,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
  };
  let skipped = 0;
  const now = () => real.now() + skipped;

  performance.now = now;
  const RealDate = Date;
  window.Date = new Proxy(RealDate, {
    construct: (target, args, as) =>
      Reflect.construct(target, args.length ? args : [window.Date.now()], as),
    apply: () => new window.Date().toString(),
    get: (target, key) =>
      key === 'now'
        ? () => real.date() + Math.round(skipped)
        : Reflect.get(target, key),
  });

  /** By number: what runs when, and how long until it does again. */
  const timers = new Map();
  let last = 0;
  let alarm;

  const next = () => {
    let first;
    for (const timer of timers.values())
      if (!first || timer.at < first.at) first = timer;

    return first;
  };

  function run(timer) {
    if (timer.every === undefined) timers.delete(timer.id);
    else timer.at = Math.max(timer.at + timer.every, now() - timer.every);

    try {
      timer.call(now());
    } catch (e) {
      // To the window, as for any timer.
      reportError(e);
    }
  }

  /** One real timer, for the first that is due. */
  function plan() {
    real.clearTimeout(alarm);
    const first = next();
    if (first)
      alarm = real.setTimeout(() => {
        if (timers.has(first.id) && first.at <= now() + 1) run(first);
        plan();
      }, first.at - now());
  }

  function add(call, ms, every) {
    const id = ++last;
    timers.set(id, { id, call, at: now() + ms, every });
    plan();

    return id;
  }

  const atLeast = (ms, least) => Math.max(least, Number(ms) || 0);

  const clear = id => {
    if (timers.delete(Number(id))) plan();
  };

  window.setTimeout = (call, ms, ...args) =>
    add(() => call(...args), atLeast(ms, 0));
  window.setInterval = (call, ms, ...args) =>
    add(() => call(...args), atLeast(ms, 4), atLeast(ms, 4));
  window.requestAnimationFrame = call => add(call, FRAME_MS);
  window.clearTimeout = clear;
  window.clearInterval = clear;
  window.cancelAnimationFrame = clear;

  return {
    /** Lets `ms` pass at once. `rest` is awaited after each timer, for what the
     *  app does then. Answers how much passed. */
    async skip(ms, rest) {
      const from = now();
      const until = from + ms;
      const deadline = real.now() + MOST_REAL_MS;

      for (let calls = 0; ; calls++) {
        const first = next();
        const done = !first || first.at > until;
        skipped += Math.max(0, (done ? until : first.at) - now());
        if (done || calls >= MOST_CALLS || real.now() > deadline) break;
        run(first);
        await rest();
      }

      plan();

      return now() - from;
    },
  };
}

/** Numbers that look like chance and are the same for the same seed. */
function randomFrom(seed) {
  let state = seed * 0x9e3779b9;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
