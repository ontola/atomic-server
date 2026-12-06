import { expectTasks, verdict } from '../lib/check.mjs';

export default {
  id: 'bulk-reassign',
  group: 'bulk',
  prompt: 'Bram de Wit is on leave for the rest of the year. Give all of his open tasks (not done, not cancelled) to Anna Jansen.',
  async check(ctx) {
    const bram = ctx.people.bram.subject;
    const problems = await expectTasks(ctx, {
      edit: t => {
        if (t.assignee === bram && ['todo', 'doing'].includes(t.status)) t.assignee = ctx.people.anna.subject;
      },
    });
    return verdict(problems, "Bram's open tasks moved to Anna, his finished ones kept");
  },
};
