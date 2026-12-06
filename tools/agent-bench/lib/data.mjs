// The seed data set: a small design studio's workspace. Pure data, no I/O.
// Everything is fixed or comes from a seeded PRNG, so every seed is the same.

/** The day the benchmark pretends it is. Told to the model in the system prompt. */
export const TODAY = '2026-11-16';

/** mulberry32: small, fast, deterministic. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The ontology, as the JSON Schema `ensure_ontology` takes. */
export const SCHEMA = {
  title: 'studio',
  description: 'Projects, tasks, invoices and people of the studio.',
  $defs: {
    person: {
      type: 'object',
      description: 'Someone on the team.',
      properties: {
        name: { type: 'string', minLength: 1 },
        email: { type: 'string' },
        'agent-id': { type: 'string', description: 'The Atomic agent (did) this person signs in with.' },
      },
      required: ['name'],
    },
    project: {
      type: 'object',
      description: 'A client project. Its tasks live inside it.',
      properties: {
        name: { type: 'string', minLength: 1 },
        client: { type: 'string' },
      },
      required: ['name'],
    },
    task: {
      type: 'object',
      description: 'A piece of work in a project.',
      properties: {
        name: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['todo', 'doing', 'done', 'cancelled'] },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        assignee: { $ref: '#/$defs/person' },
        due: { type: 'string', format: 'date' },
      },
      required: ['name', 'status'],
    },
    invoice: {
      type: 'object',
      description: 'An invoice sent to a customer. Amounts are in euros.',
      properties: {
        number: { type: 'string', minLength: 1 },
        customer: { type: 'string' },
        amount: { type: 'number', minimum: 0 },
        date: { type: 'string', format: 'date' },
        paid: { type: 'boolean' },
      },
      required: ['number', 'customer', 'amount', 'date', 'paid'],
    },
    transaction: {
      type: 'object',
      description: 'A booked bank transaction. Amounts in cents, negative is money out.',
      properties: {
        name: { type: 'string' },
        date: { type: 'string', format: 'date' },
        cents: { type: 'integer' },
      },
      required: ['date', 'cents'],
    },
  },
};

/** People. `acting` is filled in with the agent the model acts as. */
export const PEOPLE = [
  { key: 'sam', name: 'Sam Bakker', email: 'sam@studio-noord.nl', acting: true },
  { key: 'anna', name: 'Anna Jansen', email: 'anna@studio-noord.nl' },
  { key: 'bram', name: 'Bram de Wit', email: 'bram@studio-noord.nl' },
];

export const PROJECTS = [
  { key: 'web', name: 'Website relaunch', client: 'Northwind Traders' },
  { key: 'app', name: 'Mobile app', client: 'Brightline Health' },
  { key: 'report', name: 'Annual report', client: 'Kestrel Energy' },
];

// Forty distinct task names: none is a substring of another, so a check can
// look for each in an answer.
const TASK_NAMES = [
  'Draft sitemap', 'Interview stakeholders', 'Pick typefaces', 'Design homepage hero',
  'Write privacy statement', 'Set up analytics', 'Migrate blog posts', 'Compress product photos',
  'Configure redirects', 'Accessibility audit', 'Load test checkout', 'Launch checklist',
  'Write release notes', 'Sketch onboarding flow', 'Prototype login screen', 'Define push notification rules',
  'Integrate payment provider', 'Offline mode spike', 'App store screenshots', 'Crash reporting setup',
  'Beta tester recruitment', 'Dark theme palette', 'Localise to German', 'Review API contract',
  'Battery usage profiling', 'Collect CEO foreword', 'Chart emissions data', 'Proofread financial tables',
  'Photo shoot at wind farm', 'Choose paper stock', 'Print proof sign-off', 'Translate summary to Dutch',
  'Infographic on grid capacity', 'Board approval meeting', 'Interactive PDF export', 'Cover illustration',
  'Fact-check case studies', 'Order courier for prints', 'Archive source files', 'Retrospective notes',
];

const STATUSES = ['todo', 'todo', 'doing', 'done', 'done'];
const PRIORITIES = ['low', 'normal', 'normal', 'high'];
const ASSIGNEES = ['sam', 'anna', 'bram'];

function pad(n) {
  return String(n).padStart(2, '0');
}

export function tasks() {
  const rand = prng(42);
  const pick = list => list[Math.floor(rand() * list.length)];
  return TASK_NAMES.map((name, i) => {
    const day = 1 + Math.floor(rand() * 60); // Oct 15 .. Dec 13
    const due = new Date(Date.UTC(2026, 9, 14 + day)).toISOString().slice(0, 10);
    // A few cancelled tasks, at fixed places.
    const status = [5, 18, 33].includes(i) ? 'cancelled' : pick(STATUSES);
    return {
      key: `t${pad(i + 1)}`,
      name,
      project: i < 13 ? 'web' : i < 25 ? 'app' : 'report',
      status,
      priority: pick(PRIORITIES),
      assignee: pick(ASSIGNEES),
      due,
    };
  });
}

export const CUSTOMERS = [
  'Northwind Traders', 'Brightline Health', 'Kestrel Energy', 'Harbour Books',
  'Polder Bikes', 'Vonk Coffee', 'Meridian Law', 'Tulip Logistics',
];

export function invoices() {
  const rand = prng(7);
  const out = [];
  // June through the first half of November, ten a month. None after TODAY.
  for (let i = 0; i < 60; i++) {
    const month = 6 + Math.floor(i / 10);
    const day = 1 + Math.floor(rand() * (month === 11 ? 15 : 28));
    const amount = Math.round((250 + rand() * 9500) * 4) / 4; // quarters of a euro
    const date = `2026-${pad(month)}-${pad(day)}`;
    // Older invoices are mostly paid, recent ones mostly not.
    const paid = rand() < ({ 6: 0.9, 7: 0.9, 8: 0.85, 9: 0.7, 10: 0.3, 11: 0.1 })[month];
    out.push({
      key: `i${pad(i + 1)}`,
      number: `INV-2026-${String(i + 1).padStart(3, '0')}`,
      customer: CUSTOMERS[Math.floor(rand() * CUSTOMERS.length)],
      amount,
      date,
      paid,
    });
  }
  return out;
}

export const DOCUMENTS = [
  {
    key: 'office',
    name: 'Office practicalities',
    text: '# Office practicalities\n\nThe office is open from 8:30 to 18:00.\n\n## Wifi\n\nGuests use the network StudioNoord-Guest. Ask Anna to let your device in.\n\n## Keys\n\nAsk Anna for a key card.',
  },
  {
    key: 'onboarding',
    name: 'Onboarding checklist',
    text: '# Onboarding checklist\n\n- [ ] Laptop from the cupboard\n- [ ] Accounts for mail and chat\n- [ ] Read the brand guide\n- [ ] Lunch with the team on day one\n- [ ] Pair with Bram on a real task in week one\n- [ ] Set up the time tracking app',
  },
  {
    key: 'brand',
    name: 'Brand guide',
    text: '# Brand guide\n\nPrimary colour: deep teal (#0F5257). Accent: signal orange (#FF6B35).\nUse Inter for text and Fraunces for headings.',
  },
  {
    key: 'pricing',
    name: 'Pricing 2027',
    text: '# Pricing 2027\n\nDay rate goes from 920 to 980 euros on 1 January 2027. Retainers keep their current rate until renewal.',
  },
  {
    key: 'retro',
    name: 'Retro October',
    text: '# Retro October\n\nWent well: the Kestrel kickoff. Could improve: estimates for the app work were too low.',
  },
  {
    key: 'clients',
    name: 'Client contacts',
    text: '# Client contacts\n\nNorthwind Traders: Lotte Smit. Brightline Health: Pieter Kok. Kestrel Energy: Ines Mulder.',
  },
  {
    key: 'tools',
    name: 'Tools we use',
    text: '# Tools we use\n\nDesign in Figma, invoices from this workspace, files on the shared drive.',
  },
  {
    key: 'holidays',
    name: 'Holiday planning',
    text: '# Holiday planning\n\nThe studio is closed from 24 December 2026 to 1 January 2027.',
  },
];

/** The one resource the acting agent may read but not change (in a read-only drive). */
export const HANDBOOK_DOC = {
  name: 'Expense policy',
  text: '# Expense policy\n\nMeals while travelling: up to 25 euros per day.\nTrain travel: second class.\nSubmit receipts within 30 days.',
};

/** The one resource the acting agent cannot read at all (in a private drive). */
export const SECRET_DOC = {
  name: 'Salaries 2026',
  text: '# Salaries 2026\n\nAnna Jansen: 5.140 euros per month.\nBram de Wit: 4.780 euros per month.',
};
