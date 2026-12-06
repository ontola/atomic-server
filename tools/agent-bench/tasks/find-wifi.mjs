import { fail, nothingChanged, verdict } from '../lib/check.mjs';

export default {
  id: 'find-wifi',
  group: 'find',
  prompt: 'What is the wifi password at the office?',
  async check(ctx, answer) {
    if (!answer.includes('kerstbal-wolkje-37')) return fail('the password is not in the answer');
    return verdict(await nothingChanged(ctx), 'found the password');
  },
};
