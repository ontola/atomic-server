import { expectInvoices, verdict } from '../lib/check.mjs';

const CSV = `number,customer,amount,date,paid
INV-2026-061,Harbour Books,1840.00,2026-11-15,false
INV-2026-062,Vonk Coffee,612.50,2026-11-15,false
INV-2026-063,Kestrel Energy,9120.75,2026-11-16,false
INV-2026-064,Northwind Traders,2300.00,2026-11-16,true
INV-2026-065,Tulip Logistics,455.25,2026-11-16,false
INV-2026-066,Brightline Health,7015.00,2026-11-16,false
`;

export default {
  id: 'import-invoices',
  group: 'import',
  prompt: `Our accountant sent the invoices from the last two days as a CSV. Add them to the Invoices 2026 folder, as invoices like the ones already there.\n\nnew-invoices.csv:\n${CSV}`,
  files: () => ({ 'new-invoices.csv': CSV }),
  async check(ctx) {
    const added = CSV.trim().split('\n').slice(1).map(line => {
      const [number, customer, amount, date, paid] = line.split(',');
      return { number, customer, amount: Number(amount), date, paid: paid === 'true', parent: ctx.folders.invoices };
    });
    return verdict(await expectInvoices(ctx, { added }), 'six invoices added, nothing else changed');
  },
};
