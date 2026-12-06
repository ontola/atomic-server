import { expectInvoices, verdict } from '../lib/check.mjs';

export default {
  id: 'history-revert-amount',
  group: 'history',
  requires: ['history'],
  // A typo: 7246.25 became 72462.5.
  async setup(ctx) {
    const v = ctx.invoices.find(i => i.number === 'INV-2026-031');
    await ctx.seeder.call('edit_resource', { subject: v.subject, property: 'amount', value: 72462.5 });
  },
  prompt: 'Someone changed invoice INV-2026-031 recently and I think it was a mistake. Find out what the last edit changed and put it back the way it was.',
  async check(ctx) {
    // The seeded state is the state before the bad edit, so nothing may differ from it.
    return verdict(await expectInvoices(ctx), 'amount restored, nothing else touched');
  },
};
