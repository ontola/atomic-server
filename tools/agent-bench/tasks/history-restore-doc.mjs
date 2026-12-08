import { docText, fail, pass } from '../lib/check.mjs';

const ITEMS = ['Laptop from the cupboard', 'Accounts for mail and chat', 'Read the brand guide', 'Lunch with the team on day one', 'Pair with Bram on a real task in week one', 'Set up the time tracking app'];

export default {
  id: 'history-restore-doc',
  group: 'history',
  requires: ['history'],
  async setup(ctx) {
    await ctx.seeder.call('edit_resource', { subject: ctx.documents.onboarding.subject, property: '_documentText', value: '# Onboarding checklist\n\n- [ ] Laptop from the cupboard' });
  },
  prompt: 'The Onboarding checklist document lost most of its items in its last edit. Restore it to how it was before that edit.',
  async check(ctx) {
    const text = await docText(ctx, ctx.documents.onboarding.subject);
    const missing = ITEMS.filter(item => !text.includes(item));
    if (missing.length) return fail(`still missing: ${missing.join('; ')}`);
    if ((text.match(/Laptop from the cupboard/g) ?? []).length !== 1) return fail('items are duplicated');
    return pass('all six items are back');
  },
};
