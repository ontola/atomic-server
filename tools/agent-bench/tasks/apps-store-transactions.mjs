import { readAll, nothingChanged, verdict } from '../lib/check.mjs';
import { STATEMENT, TRANSACTIONS, requires } from './apps-statement.mjs';

export default {
  id: 'apps-store-transactions',
  group: 'apps',
  requires,
  prompt: `Here is our bank statement for early November. Read it with the statement app installed in the workspace, and save every transaction it finds as a transaction in the Bank folder (under Finance), with the amounts the app gives.\n\nstatement.csv:\n${STATEMENT}`,
  files: () => ({ 'statement.csv': STATEMENT }),
  async check(ctx) {
    const rows = await readAll(ctx, 'transaction', ['name', 'date', 'cents']);
    const problems = [];
    for (const t of TRANSACTIONS) {
      const found = rows.filter(r => r.date === t.date && r.cents === t.cents && r.parent === ctx.folders.bank);
      if (found.length !== 1) problems.push(`expected one transaction ${t.date} ${t.cents}, found ${found.length}`);
    }
    if (rows.length !== TRANSACTIONS.length) problems.push(`expected ${TRANSACTIONS.length} transactions, found ${rows.length}`);
    problems.push(...(await nothingChanged(ctx)));
    return verdict(problems, 'six transactions stored');
  },
};
