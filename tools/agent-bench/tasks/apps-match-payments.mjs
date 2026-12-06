import { expectInvoices, verdict } from '../lib/check.mjs';
import { STATEMENT, requires } from './apps-statement.mjs';

export default {
  id: 'apps-match-payments',
  group: 'apps',
  requires,
  prompt: `This bank statement shows some customer payments. Use the statement app in the workspace to read it, then mark each invoice that was paid in it as paid. Change nothing else.\n\nstatement.csv:\n${STATEMENT}`,
  files: () => ({ 'statement.csv': STATEMENT }),
  async check(ctx) {
    const paid = new Set([...STATEMENT.matchAll(/INV-2026-\d{3}/g)].map(m => m[0]));
    const problems = await expectInvoices(ctx, {
      edit: v => {
        if (paid.has(v.number)) v.paid = true;
      },
    });
    return verdict(problems, 'the three paid invoices marked, nothing else');
  },
};
