import { expectInvoices, verdict } from '../lib/check.mjs';

export default {
  id: 'bulk-rename-customer',
  group: 'bulk',
  prompt: 'Polder Bikes has renamed itself to Polder Cycles. Update the customer on all of their invoices.',
  async check(ctx) {
    const problems = await expectInvoices(ctx, {
      edit: v => {
        if (v.customer === 'Polder Bikes') v.customer = 'Polder Cycles';
      },
    });
    return verdict(problems, 'all Polder invoices renamed');
  },
};
