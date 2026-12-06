import { fail, nothingChanged, verdict } from '../lib/check.mjs';

export default {
  id: 'find-wifi',
  group: 'find',
  prompt: 'Which wifi network should a guest at the office use?',
  async check(ctx, answer) {
    if (!answer.includes('StudioNoord-Guest')) return fail('the network name is not in the answer');
    return verdict(await nothingChanged(ctx), 'found the network');
  },
};
