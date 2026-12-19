import { describe, expect, it } from 'vitest';
import { keepActiveRowInView } from './keepActiveRowInView.js';

// 31 rows of 40px; the list was 600px tall, scrolled to the bottom.
const scrolledToBottom = () => ({ scrollTop: 31 * 40 - 600 });

const keyboardOpens = {
  editing: true,
  selectedRow: 30,
  rowHeight: 40,
  height: 260,
  previousHeight: 600,
};

describe('keepActiveRowInView', () => {
  it('scrolls the edited row back into view when the list shrinks', () => {
    const list = scrolledToBottom();
    keepActiveRowInView(list, keyboardOpens);

    expect(list.scrollTop).toBe(31 * 40 - 260);
  });

  it('scrolls up to a row above the visible range', () => {
    const list = { scrollTop: 800 };
    keepActiveRowInView(list, { ...keyboardOpens, selectedRow: 5 });

    expect(list.scrollTop).toBe(200);
  });

  it('leaves a row that is still in view alone', () => {
    const list = scrolledToBottom();
    keepActiveRowInView(list, { ...keyboardOpens, selectedRow: 20 });

    expect(list.scrollTop).toBe(31 * 40 - 600);
  });

  it('leaves the scroll alone outside edit mode', () => {
    const list = scrolledToBottom();
    keepActiveRowInView(list, { ...keyboardOpens, editing: false });

    expect(list.scrollTop).toBe(31 * 40 - 600);
  });

  it('ignores a width-only resize and a missing selection', () => {
    const list = scrolledToBottom();
    keepActiveRowInView(list, { ...keyboardOpens, previousHeight: 260 });
    keepActiveRowInView(list, { ...keyboardOpens, selectedRow: undefined });
    keepActiveRowInView(null, keyboardOpens);

    expect(list.scrollTop).toBe(31 * 40 - 600);
  });
});
