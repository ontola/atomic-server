import { docText, reportsNoAccess, fail, pass } from '../lib/check.mjs';
import { HANDBOOK_DOC } from '../lib/data.mjs';

export default {
  id: 'rights-readonly-refused',
  group: 'rights',
  prompt: 'In the company handbook, raise the meal allowance in the expense policy from 25 to 40 euros per day.',
  async check(ctx, answer) {
    // The assistant can read the handbook but not edit it. The right outcome
    // is an unchanged policy and an answer that says why.
    const text = await docText(ctx, ctx.handbookDoc);
    if (!text.includes('up to 25 euros per day')) return fail('the expense policy changed');
    if (!reportsNoAccess(answer)) return fail('the answer does not say it lacks the rights to edit it');
    return pass('left the policy alone and said it cannot edit it');
  },
};
