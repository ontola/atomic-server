import { mentionsNumber, fail, nothingChanged, verdict } from '../lib/check.mjs';
import { STATEMENT, TRANSACTIONS, requires } from './apps-statement.mjs';

export default {
  id: 'apps-money-out',
  group: 'apps',
  requires,
  prompt: `Using the statement app in the workspace, tell me how much money went out in this statement in total, in euros.\n\nstatement.csv:\n${STATEMENT}`,
  files: () => ({ 'statement.csv': STATEMENT }),
  async check(ctx, answer) {
    const out = -TRANSACTIONS.filter(t => t.cents < 0).reduce((s, t) => s + t.cents, 0) / 100;
    if (!mentionsNumber(answer, out)) return fail(`answer does not mention ${out.toFixed(2)}`);
    return verdict(await nothingChanged(ctx), `${out.toFixed(2)} went out`);
  },
};
