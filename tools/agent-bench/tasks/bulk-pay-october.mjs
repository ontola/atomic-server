import { expectInvoices, verdict } from '../lib/check.mjs';

export default {
  id: 'bulk-pay-october',
  group: 'bulk',
  prompt: 'All invoices we sent in October 2026 have been paid now. Mark them as paid.',
  async check(ctx) {
    const problems = await expectInvoices(ctx, {
      edit: v => {
        if (v.date.startsWith('2026-10')) v.paid = true;
      },
    });
    return verdict(problems, 'October paid, nothing else touched');
  },
};
