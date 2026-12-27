// @wc-ignore-file
/**
 * Takes a few steps in an app and says what came of each, so that the model
 * that wrote the app can see whether it does what was asked. Plain JS without
 * imports, as `checkAnswers.js`: two hosts run it, the assistant's `try_app`
 * (`appTry.ts`) and the server's `app try` (`plugin-runtime/src/try.js`).
 *
 * What the app runs in is the caller's, and is called the frame here:
 *
 * - `open()`: opens the app (again), on what it saved. Resolves to nothing, or
 *   to why it does not open: `{ message, stack, certain }`.
 * - `ask(step)`: hands a step to the driver (`checkDriver.js`) and resolves to
 *   its answer, or to nothing when there is none.
 * - `pause(ms)` and `now()`: the clock of the frame, in milliseconds.
 * - `silence()`: why there was no answer.
 * - `limited()`: whether something the app got so far may differ from what it
 *   gets for real, so that what goes wrong after it need not be its fault.
 * - `doubt(wanted, seen)`, optional: why a text that is not there may be there
 *   for real, or one that is `seen` may not be.
 * - `lacks()`, optional: what the frame could not do for the app.
 *
 * What the app does meanwhile is told with `threw`, `logs`, `tells` and
 * `dismisses`. An error belongs to the step that is being taken.
 */

const MOST_STEPS = 40;
/** How long a text may take to appear: an app has timers and saves things. */
const SEE_MS = 4000;
const LOOK_MS = 250;

const SHOWS_CHARS = 1000;
const NOTE_CHARS = 700;
/** Of all that the app logged, threw and told together. */
const HAPPENED_CHARS = 6000;
/** How often the text is given again for a `see` that failed. */
const MOST_LOOKS = 3;
const MOST_ROWS = 4;
const MOST_COLUMNS = 10;
const VALUE_CHARS = 80;

/** What is not the app's fault. */
const LIMIT = 'This is a limit of the check, not a fault in the app.';

/** For who looks for the mistake in how rows are read. */
const SAVED_NOTHING =
  'The app saved nothing during this test: no create, set or delete was called. If a step should have saved something, the code that saves never ran.';

export class TrySteps {
  /** What happened during the step that is being taken. */
  #threwNow = [];
  #asides = [];
  #happenedChars = 0;
  /** What it logged so far, each once. */
  #logged = new Set();
  /** What it told the person outside its own screen, such as in a toast, since
   *  the last thing that was done. */
  #told = [];
  #couldNotTell = new Set();
  /** What was set and not saved when the app was opened again. */
  #lost = [];
  #isWrong = false;
  /** Whether it was used, and then did not show what was expected. */
  #wasUsed = false;
  #missesText = false;
  #looks = 0;
  /** Out of time, or nobody waits for it any more. */
  #stopped = false;
  #giveUp = () => undefined;

  /**
   * `known` and `host` are those of `checkHost`. `words` has what differs by
   * caller: `tooLate` (why it was stopped), `note` (on what the report is),
   * `next` (what to do about a failure) and optionally `limit` (what to do
   * about a doubt).
   */
  constructor({ steps, known, host, frame, words }) {
    this.steps = steps;
    this.known = known;
    this.host = host;
    this.frame = frame;
    this.words = words;
  }

  async run() {
    const mistake = mistakeIn(this.steps);
    if (mistake) return { tried: 'unknown', steps: [], error: mistake };

    const problem = await this.#open();
    if (problem) return problemOpening(problem, 'The app does not open: ');

    const steps = this.steps.flatMap((given, nth) =>
      inOrder(given).map(step => ({ step, nth })),
    );
    const done = [];
    let last = await this.#ask({});
    this.#sayWhatHappened(done);

    if (!last) {
      this.#couldNotTell.add('Anything after it opened.');
      done.push(`Nothing was tried: ${this.#silence()}.`);

      return this.#report(done, last);
    }

    for (const [i, { step, nth }] of steps.entries()) {
      // As the model counts them: typing and Enter in one is one step.
      if (nth === MOST_STEPS) {
        done.push(
          `Stopped here: ${MOST_STEPS} steps is the most in one try. ${this.steps.length - nth} more not tried.`,
        );
        this.#couldNotTell.add(`What the steps after ${MOST_STEPS} do.`);
        break;
      }

      const { said, now, stop } = await this.#take(step, last);
      done.push(`${i + 1}. ${nameOf(step)}: ${said}`);
      this.#sayWhatHappened(done);
      // Without an answer, what it showed before says something too.
      last = now ?? (step.reopen ? undefined : last);

      if (stop) {
        done.push(...leftOut(steps.length - i - 1));
        break;
      }
    }

    return this.#report(done, last);
  }

  /** Ends it with what is known by now. */
  stop() {
    this.#stopped = true;
    this.#giveUp();
  }

  /** The app threw. `where`: like `app:3:5`. `certain`: whether that is the
   *  app's own fault. */
  threw(message, { where, certain }) {
    this.#blames(certain, 'An error that may come from the check itself.');
    this.#threwNow.push(
      `the app THREW: ${brief(message, NOTE_CHARS)}${where ? ` (${where})` : ''}${certain ? '' : '. Maybe only in this check.'}`,
    );
  }

  logs(text) {
    if (this.#logged.has(text)) return;
    this.#logged.add(text);
    this.#asides.push(`the app logged: ${brief(text, NOTE_CHARS)}`);
  }

  tells(text) {
    this.#told.push(text);
    this.#asides.push(`the app told the person: ${brief(text, NOTE_CHARS)}`);
  }

  /** It opened a window that a check closes at once. */
  dismisses(what) {
    this.#asides.push(
      `the app asked something with ${brief(what, 80)}, which this check closes without an answer`,
    );
    this.#couldNotTell.add(`What happens after ${brief(what, 80)}.`);
  }

  /** `stop`: what comes after it would say nothing. */
  async #take(step, last) {
    if (step.see !== undefined) return this.#lookFor(step.see, last);
    this.#told = [];

    if (step.reopen) {
      this.#lost.push(...(last?.unsaved ?? []).map(each => each.what));
      const problem = await this.#open();

      if (problem) {
        this.#blames(problem.certain, 'Why it did not open again.');

        return {
          said: `the app does not open again: ${problem.message}`,
          stop: true,
        };
      }
    }

    const now = await this.#ask(step.reopen ? {} : step);

    if (now && !now.problem) {
      this.#wasUsed ||= !step.reopen && step.wait === undefined;

      return { said: now.note ? `done (${now.note})` : 'done', now };
    }

    this.#blames(
      now && !now.unsure && !this.frame.limited(),
      'A step this check could not do.',
    );

    return {
      said: `not done, ${now?.problem ?? this.#silence()}`,
      now,
      stop: true,
    };
  }

  async #lookFor(wanted, last) {
    const { seen, now } = await this.#see(wanted, last);

    if (seen) {
      const doubt = this.frame.doubt?.(wanted, true);
      if (doubt) this.#couldNotTell.add(doubt);

      return { said: seen, now };
    }

    if (!now) {
      this.#couldNotTell.add('Whether a text was there.');

      return { said: `could not tell, ${this.#silence()}`, stop: true };
    }

    if (now.canvas) {
      this.#couldNotTell.add('What is drawn on a canvas.');

      return {
        said: 'could not tell, as the check cannot read a canvas',
        now,
      };
    }

    const doubt = this.frame.limited()
      ? 'Whether a text would be there with what the app asked for and this check does not have.'
      : this.frame.doubt?.(wanted, false);
    this.#blames(!doubt, doubt);
    if (!doubt && this.#wasUsed) this.#missesText = true;

    return {
      said:
        this.#looks++ < MOST_LOOKS
          ? `NOT there. The app shows: ${brief(now.text, NOTE_CHARS) || 'no text'}`
          : 'NOT there',
      now,
    };
  }

  /** It is the app's fault, or else there is a doubt to name. */
  #blames(certain, doubt) {
    if (certain) this.#isWrong = true;
    else this.#couldNotTell.add(doubt);
  }

  #silence() {
    return this.#stopped ? this.words.tooLate : this.frame.silence();
  }

  #report(steps, last) {
    const tried = this.#isWrong
      ? 'failed'
      : this.#couldNotTell.size > 0
        ? 'unknown'
        : 'ok';

    const madeUp = this.host.madeUp();
    const asksFor = this.host.asksFor();
    const unsaved = [
      ...new Set([
        ...this.#lost,
        ...(last?.unsaved ?? []).flatMap(each => (each.past ? each.what : [])),
      ]),
    ];

    return {
      tried,
      steps,
      ...(last ? { shows: brief(last.text, SHOWS_CHARS) || 'no text' } : {}),
      saved: savedIn(this.known, this.host.made()),
      seen: this.host.seen(),
      ...(this.#missesText && this.host.savedNothing()
        ? { savedNothing: SAVED_NOTHING }
        : {}),
      note: this.words.note,
      ...(madeUp.length ? { madeUp: madeUpNote(madeUp) } : {}),
      ...(asksFor.length ? { asksUser: asksNote(asksFor) } : {}),
      ...(unsaved.length
        ? { notSaved: brief(unsavedNote(unsaved), NOTE_CHARS) }
        : {}),
      ...(this.#couldNotTell.size > 0
        ? {
            couldNotTell: [
              ...this.#couldNotTell,
              ...(this.frame.lacks?.() ?? []),
              this.words.limit ?? LIMIT,
            ],
          }
        : {}),
      ...(tried === 'failed' ? { next: this.words.next } : {}),
    };
  }

  /** Undefined when it is stopped first. */
  #orStopped(answer) {
    return new Promise(resolve => {
      this.#giveUp = resolve;
      answer.then(resolve);
    });
  }

  async #open() {
    const problem = this.#stopped
      ? undefined
      : await this.#orStopped(this.frame.open());

    return this.#stopped
      ? { message: this.words.tooLate, certain: false }
      : problem;
  }

  /** Undefined without an answer. A try ends there: an answer that comes
   *  later would be taken for the one to the next step. */
  async #ask(step) {
    if (this.#stopped) return undefined;

    return this.#orStopped(this.frame.ask(step));
  }

  /** Waits for a text, wherever a person or a screen reader would find it. */
  async #see(wanted, before) {
    const until = this.frame.now() + SEE_MS;
    const has = (text = '') => plain(text).includes(plain(wanted));
    let now = before;

    while (true) {
      const seen = has(now?.text)
        ? 'there'
        : has(now?.inFields)
          ? 'there, in a field'
          : has(now?.inLabels)
            ? 'there, as a label'
            : this.#told.some(has)
              ? 'there, in a message to the person'
              : undefined;
      if (seen || this.frame.now() >= until) return { seen, now };
      await this.#orStopped(this.frame.pause(LOOK_MS));
      now = await this.#ask({});
      if (!now) return { seen, now };
    }
  }

  #sayWhatHappened(done) {
    const happened = [...new Set([...this.#threwNow, ...this.#asides])];
    this.#threwNow = [];
    this.#asides = [];

    for (const each of happened.slice(0, 3)) {
      if (this.#happenedChars > HAPPENED_CHARS) return;
      this.#happenedChars += each.length;
      done.push(
        `   ${this.#happenedChars > HAPPENED_CHARS ? 'more happened, which is left out from here on' : each}`,
      );
    }
  }
}

function problemOpening({ message, stack, certain }, intro) {
  return {
    tried: certain ? 'failed' : 'unknown',
    steps: [],
    error: `${intro}${message}${stack ? `\n${brief(stack, NOTE_CHARS)}` : ''}`,
  };
}

/** One step per thing to do: a model may put what it expects with what it
 *  does, which can only mean one order. */
function inOrder(step) {
  // `"type": "text"` with a `text` next to it is the kind of field.
  const type = (step.into !== undefined && step.text) || step.type;

  return [
    ...(type !== undefined ? [{ type, into: step.into }] : []),
    ...(step.press !== undefined ? [{ press: step.press }] : []),
    ...(step.key !== undefined ? [{ key: step.key }] : []),
    ...(step.drag !== undefined ? [{ drag: step.drag, to: step.to }] : []),
    ...(step.wait !== undefined ? [{ wait: step.wait }] : []),
    ...(step.reopen ? [{ reopen: true }] : []),
    ...(step.see !== undefined ? [{ see: step.see }] : []),
  ];
}

function mistakeIn(given) {
  const empty = given.findIndex(step => inOrder(step).length === 0);
  if (given.length === 0 || empty >= 0)
    return `Nothing was tried. ${given.length ? `Step ${empty + 1} says nothing to do` : 'There are no steps'}. Example: [{"type":"Oma","into":"Name"},{"press":"Save"},{"reopen":true},{"see":"Oma"}]`;
}

function nameOf(step) {
  return Object.entries(step)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) =>
      value === true ? key : `${key} ${JSON.stringify(brief(value, 60))}`,
    )
    .join(' ');
}

const leftOut = count =>
  count > 0 ? [`Stopped here: ${count} more not tried.`] : [];

const plain = text => text.replace(/\s+/g, ' ').trim().toLowerCase();

export function brief(value, chars) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  return text.length > chars
    ? `${text.slice(0, chars)}… (cut off here, ${text.length - chars} more characters)`
    : text;
}

/** `.set()` alone keeps nothing, and says nothing. */
export const unsavedNote = what =>
  `Set with .set() and not saved: ${what.join(', ')}. That is right for a form that is still open or was cancelled. Otherwise the change is lost: call \`await row.save()\`.`;

/** What a model has to know about rows that nobody typed. */
export const madeUpNote = tables =>
  `The rows of ${tables.map(name => `"${name}"`).join(', ')} are made up here, from the columns alone ("Example 1", 1, a date). The user's rows are other ones: do not tell the user what these show, and do not write code for them.`;

/** An app that opens as long as it is empty. */
export const brokenWithRows = message =>
  `With rows in its tables the app does NOT work. ${message}\nThe rows are made up from the columns ("Example 1", 1, a date). Fix this, unless the app itself always writes something else in that column.`;

/** That a write went well here, and what comes before it for the user. */
export const asksNote = tables =>
  `Writes to ${tables.map(name => `"${name}"`).join(', ')}, which is not the app's own. That works here as if the user said yes. For real Atomic asks them once whether the app may, the first time. Tell the user, and build no question for it.`;

const WORDS = { add: 'adding', change: 'changing', delete: 'deleting' };

/** What the app was not seen doing with the rows of its tables, in words. */
export const neverSeen = seen =>
  seen
    .flatMap(({ table, did }) => {
      const never = Object.keys(WORDS).filter(what => !did.includes(what));

      return never.length > 0
        ? [`${never.map(what => WORDS[what]).join(' or ')} a row of "${table}"`]
        : [];
    })
    .join('; ');

/** The tables that the app lists, and never had two rows of. */
export const oneRowIn = seen =>
  seen.flatMap(({ table, listed }) => (listed < 2 ? [table] : []));

/**
 * A model tends to forget that somebody who can add a thing makes mistakes in
 * it, and says an app is ready without a way to correct them. And with one row
 * a list with a detail view looks right, also when it takes the wrong one.
 *
 * `never` is of `neverSeen`, `single` of `oneRowIn`.
 */
export const notSeenNote = (never, where, single = []) =>
  [
    never && neverNote(never, where),
    single.length > 0 &&
      `Never two rows in ${single.map(name => `"${name}"`).join(', ')} at once, ${where}. One row hides mistakes: try it with two that differ, and check that each shows, changes and deletes only its own data.`,
  ]
    .filter(Boolean)
    .join(' ');

const neverNote = (never, where) =>
  `Not seen yet, ${where}: ${never}. With store.ui.list it is there, and this is fine. Else, would the user need it to correct a mistake? Then build it, or say that it is not there. Rows that the app writes itself, like scores, need no way to add or change them.`;

const PROPERTIES = 'https://atomicdata.dev/properties/';
const NAME = `${PROPERTIES}name`;
const SHORTNAME = `${PROPERTIES}shortname`;
const PARENT = `${PROPERTIES}parent`;
const HIDDEN = [PARENT, `${PROPERTIES}isA`, `${PROPERTIES}createdAt`];

/** The rows of each table as a person would read them, the last ones only. */
export function savedIn({ data, resources, outside = [] }, made) {
  const all = { ...resources, ...made };
  const titleOf = subject =>
    String(all[subject]?.[NAME] ?? all[subject]?.[SHORTNAME] ?? 'a row');

  const shown = value => {
    if (Array.isArray(value)) return value.map(shown).join(', ');
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    const text = typeof value === 'string' ? value : JSON.stringify(value);

    return text in all ? titleOf(text) : brief(text, VALUE_CHARS);
  };

  const rowsOf = table => {
    const rows = Object.values(made).filter(row => row[PARENT] === table);
    if (rows.length === 0) return 'no rows';

    return {
      rows: rows.length,
      [rows.length > MOST_ROWS ? `last ${MOST_ROWS}` : 'values']: rows
        .slice(-MOST_ROWS)
        .map(row =>
          Object.fromEntries(
            Object.entries(row)
              .filter(([property]) => !HIDDEN.includes(property))
              .slice(0, MOST_COLUMNS)
              .map(([property, value]) => [
                property === NAME ? 'name' : titleOf(property),
                shown(value),
              ]),
          ),
        ),
    };
  };

  const tables = new Set([
    ...(data ? [data.table] : []),
    ...Object.values(data?.tables ?? {}).map(each => each.table),
  ]);
  // Of a table that was there: only what the app wrote, which is not all of it.
  const written = outside
    .map(each => each.table)
    .filter(table => Object.values(made).some(row => row[PARENT] === table));
  for (const table of written) tables.add(table);
  const elsewhere = Object.values(made).filter(
    row => !tables.has(String(row[PARENT])),
  ).length;

  return {
    ...Object.fromEntries(
      [...tables]
        .filter(table => resources?.[table]?.[`${PROPERTIES}classtype`])
        .map(table => [titleOf(table), rowsOf(table)]),
    ),
    ...(elsewhere > 0
      ? { 'not in one of its tables': `${elsewhere} resources` }
      : {}),
  };
}
