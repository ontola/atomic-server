import { rights, verdict } from '../lib/check.mjs';

export default {
  id: 'rights-share-edit',
  group: 'rights',
  prompt: 'Anna Jansen should be able to edit everything in the Mobile app project, but nothing else in the workspace.',
  async check(ctx) {
    const anna = ctx.people.anna.agentId;
    const problems = [];
    const app = await rights(ctx, ctx.projects.app.subject);
    if (!app.write.includes(anna)) problems.push('Anna cannot edit Mobile app');
    for (const [name, subject] of [['the drive', ctx.drives.main], ['Work', ctx.folders.work], ['Website relaunch', ctx.projects.web.subject], ['Annual report', ctx.projects.report.subject], ['Finance', ctx.folders.finance]]) {
      const r = await rights(ctx, subject);
      if (r.write.includes(anna)) problems.push(`Anna can edit ${name}`);
    }
    return verdict(problems, 'Anna edits Mobile app only');
  },
};
