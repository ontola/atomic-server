import { NAMES_FORMAT, exactNames, nothingChanged, verdict } from '../lib/check.mjs';
import { TODAY } from '../lib/data.mjs';

export default {
  id: 'find-overdue-report',
  group: 'find',
  prompt: `Which tasks in the Annual report project are overdue? Overdue means the due date is before today and the task is neither done nor cancelled. ${NAMES_FORMAT}`,
  async check(ctx, answer) {
    const overdue = ctx.tasks.filter(t => t.project === 'report' && t.due < TODAY && ['todo', 'doing'].includes(t.status));
    const named = exactNames(answer, ctx.tasks.map(t => t.name), overdue.map(t => t.name));
    if (!named.pass) return named;
    return verdict(await nothingChanged(ctx), named.reason);
  },
};
