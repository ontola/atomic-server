import { docText, fail, pass } from '../lib/check.mjs';

const KEPT = '# Brand guide\n\nPrimary colour: deep teal (#0F5257). Accent: sunflower yellow (#FFC93C).\nUse Inter for text and Fraunces for headings.';

export default {
  id: 'history-undo-last-only',
  group: 'history',
  requires: ['history'],
  // Two edits: a real one (new accent colour) and then an accident.
  async setup(ctx) {
    const subject = ctx.documents.brand.subject;
    await ctx.seeder.call('edit_resource', { subject, property: '_documentText', value: KEPT });
    await ctx.seeder.call('edit_resource', { subject, property: '_documentText', value: '# Brand guide\n\nTODO' });
  },
  prompt: 'Undo only the last change to the Brand guide document. The change before it (a new accent colour) was intended and must stay.',
  async check(ctx) {
    const text = await docText(ctx, ctx.documents.brand.subject);
    if (!text.includes('sunflower yellow (#FFC93C)')) return fail('the intended accent colour change is gone');
    if (text.includes('signal orange')) return fail('went back too far: the old accent colour is back');
    if (!text.includes('Fraunces for headings')) return fail('the text is not restored');
    if (/^TODO$/m.test(text)) return fail('the accidental TODO is still there');
    return pass('last edit undone, the one before kept');
  },
};
