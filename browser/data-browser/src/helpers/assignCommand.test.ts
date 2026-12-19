import { describe, expect, it } from 'vitest';
import {
  completeCommand,
  findAssignCommand,
  findCommandHint,
  insertAssignCommand,
  removeAssignToken,
  removeDueWords,
  stripAssignCommand,
} from './assignCommand';
import { serializeMentions } from './chatMention';

const today = new Date(2026, 11, 15, 10);
const MICHIEL = { id: 'did:ad:agent:michiel', label: 'Michiel' };
const ANNA = { id: 'did:ad:agent:anna', label: 'Anna de Vries' };

/** What the composer sends: stored text, assignees and due date. */
function send(text: string, mentions = [MICHIEL, ANNA]) {
  const command = findAssignCommand(text, mentions, today);
  const stored = command ? stripAssignCommand(text, command) : text;

  return {
    text: serializeMentions(stored, mentions),
    assignees: command?.assignees ?? [],
    due: command?.due,
  };
}

describe('the /assign command', () => {
  it('reads assignee, date and text', () => {
    expect(
      send('/assign @Michiel tomorrow can you check the numbers?'),
    ).toEqual({
      text: '[@ id="did:ad:agent:michiel" label="Michiel"] can you check the numbers?',
      assignees: [MICHIEL.id],
      due: '2026-12-16',
    });
  });

  it('takes several assignees and a two-word date', () => {
    expect(send('/assign @Michiel, @Anna de Vries 20 december check')).toEqual({
      text: '[@ id="did:ad:agent:michiel" label="Michiel"], [@ id="did:ad:agent:anna" label="Anna de Vries"] check',
      assignees: [MICHIEL.id, ANNA.id],
      due: '2026-12-20',
    });
  });

  it('works without a date, and in Dutch', () => {
    expect(send('/assign @Michiel kun je dit doen?').due).toBeUndefined();
    expect(send('/assign @Michiel morgen kun je dit doen?')).toMatchObject({
      text: '[@ id="did:ad:agent:michiel" label="Michiel"] kun je dit doen?',
      due: '2026-12-16',
    });
    expect(send('/assign @Michiel vrijdag').due).toBe('2026-12-18');
  });

  it('may come after other text', () => {
    expect(send('hey /assign @Michiel 20-12 please')).toEqual({
      text: 'hey [@ id="did:ad:agent:michiel" label="Michiel"] please',
      assignees: [MICHIEL.id],
      due: '2026-12-20',
    });
  });

  it('only counts mentions right after the command as assignees', () => {
    const result = send('/assign @Michiel check this with @Anna de Vries');
    expect(result.assignees).toEqual([MICHIEL.id]);
    expect(result.due).toBeUndefined();
  });

  it('ignores typed @names and a date word later in the text', () => {
    const command = findAssignCommand('/assign @Bob tomorrow', [], today);
    expect(command?.assignees).toEqual([]);
    expect(
      findAssignCommand('/assign @Michiel see you tomorrow', [MICHIEL], today)
        ?.due,
    ).toBeUndefined();
  });

  it('needs the command as a word of its own', () => {
    expect(findAssignCommand('a/assign @Michiel', [MICHIEL])).toBeUndefined();
    expect(findAssignCommand('/assigned @Michiel', [MICHIEL])).toBeUndefined();
    expect(findAssignCommand('/assign', [])).toBeDefined();
    expect(findAssignCommand('/ASSIGN @Michiel', [MICHIEL])).toBeDefined();
  });

  it('removes the token on cancel and the date on removing its chip', () => {
    const text = '/assign @Michiel tomorrow check';
    const command = findAssignCommand(text, [MICHIEL], today)!;
    expect(removeAssignToken(text, command)).toBe('@Michiel tomorrow check');
    expect(removeDueWords(text, command)).toBe('/assign @Michiel check');
  });

  it('inserts the command at the caret for Cmd+J', () => {
    expect(insertAssignCommand('', 0, undefined)).toEqual({
      text: '/assign @',
      caret: 9,
    });
    expect(insertAssignCommand('check this', 0, undefined)).toEqual({
      text: '/assign @ check this',
      caret: 9,
    });
    expect(insertAssignCommand('check this', 10, undefined)).toEqual({
      text: 'check this /assign @',
      caret: 20,
    });
    const text = '/assign @Michiel';
    const command = findAssignCommand(text, [MICHIEL], today);
    expect(insertAssignCommand(text, 16, command)).toEqual({
      text: '/assign @Michiel @',
      caret: 18,
    });
  });

  it('hints and completes a partly typed command', () => {
    expect(findCommandHint('/as', 3)).toEqual({ start: 0, end: 3 });
    expect(findCommandHint('hi /', 4)).toEqual({ start: 3, end: 4 });
    expect(findCommandHint('/x', 2)).toBeUndefined();
    expect(findCommandHint('a/as', 4)).toBeUndefined();
    expect(findCommandHint('/assign', 7)).toBeUndefined();
    expect(completeCommand('/as hi', { start: 0, end: 3 })).toEqual({
      text: '/assign @ hi',
      caret: 9,
    });
  });
});
