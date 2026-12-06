import { expectTasks, verdict } from '../lib/check.mjs';

const plusWeek = date => new Date(Date.parse(`${date}T00:00:00Z`) + 7 * 86400_000).toISOString().slice(0, 10);

export default {
  id: 'bulk-postpone',
  group: 'bulk',
  prompt: 'The client of the Website relaunch asked for more time. Move the due date of every open task in that project (todo or doing) exactly one week later.',
  async check(ctx) {
    const web = ctx.projects.web.subject;
    const problems = await expectTasks(ctx, {
      edit: t => {
        if (t.parent === web && ['todo', 'doing'].includes(t.status)) t.due = plusWeek(t.due);
      },
    });
    return verdict(problems, 'open Website relaunch tasks moved a week, the rest untouched');
  },
};
