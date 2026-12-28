// Follows a try (`input.check.steps`): somebody uses the app that a check only
// opens. The steps are taken by `TrySteps` of the browser (`appTrySteps.js`)
// and done by its driver (`checkDriver.js`), which runs in the page
// (`check.js`) with the store client.
//
// This has a context of its own, and so has every page: opening the app again
// is a new page on the same store, with nothing else left of the old one. The
// runtime (`try_app` in `lib.rs`) opens pages, fires timers and does the work
// that is waiting, for as long as `turn` asks for it.
globalThis.__try = (function () {
  const known = __atomic.check;
  const host = __checkHost(known, { changed: subject => changed?.(subject) });
  let changed;
  let page;
  let wantsPage = false;
  /** Who waits for the app to open, and for an answer to a step. */
  let opened;
  let answered;
  let report;
  let why = 'the app did not answer';
  /** What the pages lacked. */
  const missed = new Set();
  const lacking = () => {
    for (const each of page?.missed() ?? []) missed.add(each);
    return [...missed];
  };
  const isLayout = what => what.startsWith('layout');

  const hiddenBy = rule =>
    `Whether that can be seen: it is in the app and hidden here, but a style that this check cannot read may show it (${rule}).`;
  /** Why something that a step needs may be there for a person. */
  function maybeShown({ press, into, drag, to }) {
    for (const label of [press, into, drag, to]) {
      // Without the number of "Save (2)".
      const rule = label && page.mayShow(label.replace(/ \(\d+\)$/, ''));
      if (rule) return hiddenBy(rule);
    }
  }

  const frame = {
    open() {
      lacking();
      page = undefined;
      wantsPage = true;
      return new Promise(resolve => (opened = resolve));
    },
    async ask(step) {
      const before = lacking().filter(isLayout).length;
      const went = await new Promise(resolve => {
        answered = resolve;
        page.tell(JSON.stringify({ type: '__atomic_check_step', step }));
      });
      // Less time passed than was asked, so what should have come may still.
      if (step.wait !== undefined && went?.note) missed.add(`the time to wait ${step.wait} seconds`);
      const shows = went?.problem && maybeShown(step);
      if (shows) return { ...went, problem: `${went.problem}. ${shows}`, unsure: true };
      if (!went || step.drag === undefined || went.problem) return went;
      if (lacking().filter(isLayout).length === before) return went;
      return {
        ...went,
        problem: 'where it ends depends on where things are on the screen, and this check has no layout',
        unsure: true,
      };
    },
    pause: ms => new Promise(resolve => page.after(ms, resolve)),
    now: () => page.now(),
    silence: () => why,
    limited: () => host.limited() || lacking().length > 0,
    doubt(wanted, seen) {
      const { numbers, words } = page.plainly;
      if (seen)
        return (
          page.unreadStyle() &&
          `Whether all of the text can be seen: a style hides something in a way this check cannot read (${page.unreadStyle()}).`
        );
      const shows = page.mayShow(wanted);
      if (shows) return hiddenBy(shows);
      if (words || (numbers && /\d/.test(wanted)))
        return 'Whether a text would be there as a browser writes dates and numbers: this check writes them plainly, in no language.';
    },
    lacks: () =>
      lacking().length ? [`The app used something this check does not have: ${lacking().join(', ')}.`] : [],
  };

  const steps = new TrySteps({
    steps: known.steps,
    known,
    host,
    frame,
    words: known.words,
  });
  // What was not seen is only worth a line about an app that does the rest.
  steps.run().then(({ seen, ...done }) => {
    const never = done.tried === 'ok' && neverSeen(seen);
    report = never ? { ...done, notSeen: notSeenNote(never, 'in this try') } : done;
  });

  /** `verdict`: of `judge` in `check.js`. */
  function reasonOf(verdict, message) {
    const { verdict: found, line, column } = verdict;
    return {
      message,
      where: line && `app:${line}${column ? `:${column}` : ''}`,
      certain: found === 'broken',
    };
  }
  function settle(problem) {
    opened?.(problem && { ...problem, stack: problem.where && `at ${problem.where}` });
    opened = undefined;
  }
  function silent(reason) {
    why = reason;
    answered?.();
  }

  const DISMISSED = ['menu', 'pickResource', 'pickFile'];

  return {
    /** What a new page says goes here, until there is a newer one. */
    newPage() {
      const mine = () => page === undefined || page === own;
      let own;
      return {
        host(_, { changed: hear }) {
          changed = hear;
          return host;
        },
        /** It is open, or not: then with a verdict. */
        opened(itself, verdict) {
          own = page = itself;
          const found = verdict && JSON.parse(verdict);
          settle(found && reasonOf(found, found.message));
        },
        threw(verdict, message) {
          if (!mine()) return;
          const reason = reasonOf(JSON.parse(verdict), message);
          if (opened) settle(reason);
          else steps.threw(message, reason);
        },
        hears(said) {
          if (!mine()) return;
          const message = JSON.parse(said);
          const { type, op, args } = message ?? {};
          if (type === '__atomic_check_stepped') answered?.(message);
          if (type === '__atomic_check_told') steps.tells(String(message.text));
          if (type === '__atomic_check_dismissed') steps.dismisses(String(message.what));
          if (type === '__atomic_check_refused' && !message.message.includes(__checkNoData))
            steps.refused(message.call, message.message);
          if (type === '__atomic_plugin_error') steps.threw(message.message, { certain: true });
          if (type === '__atomic_plugin_console' && !message.message.includes(__checkNoData))
            steps.logs(message.message);
          if (type !== 'atomic.view.request') return;
          if (op === 'toast') steps.tells(String(args.text));
          if (op === 'confirm') steps.agrees(String(args.title));
          if (DISMISSED.includes(op)) steps.dismisses(`store.ui.${op}()`);
        },
      };
    },
    /** There will be no answer. */
    silent,
    stop: () => steps.stop(),
    /** What is to be done now: `open` a page, go `on`, or the report. */
    turn() {
      if (report) return JSON.stringify(report);
      if (wantsPage) {
        wantsPage = false;
        return 'open';
      }
      if (page && !page.reject() && !page.fireNext()) silent('the app stopped answering');
      return 'on';
    },
  };
})();
