import { expectTasks, verdict } from '../lib/check.mjs';

const CSV = `name,assignee,due,status,priority
Write app store description,Anna Jansen,2026-11-27,todo,normal
Fix login on tablets,Bram de Wit,2026-11-20,doing,high
Plan usability test,Sam Bakker,2026-12-02,todo,low
Update privacy labels,Anna Jansen,2026-11-24,todo,normal
Record demo video,Bram de Wit,2026-12-09,todo,low
`;

export default {
  id: 'import-tasks',
  group: 'import',
  prompt: `Here are the tasks from our planning session for the Mobile app project. Add them to that project, assigned to the right people.\n\nmobile-tasks.csv:\n${CSV}`,
  files: () => ({ 'mobile-tasks.csv': CSV }),
  async check(ctx) {
    const byName = Object.fromEntries(Object.values(ctx.people).map(p => [p.name, p.subject]));
    const added = CSV.trim().split('\n').slice(1).map(line => {
      const [name, assignee, due, status, priority] = line.split(',');
      return { name, assignee: byName[assignee], due, status, priority, parent: ctx.projects.app.subject };
    });
    return verdict(await expectTasks(ctx, { added }), 'five tasks added to Mobile app, linked to the people');
  },
};
