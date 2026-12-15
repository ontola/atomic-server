import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  askAssistant,
  draftMinutesOnHost,
  listenOnHost,
  meetingRecordingChanged,
  meetingTranscript,
  driveUsageOnHost,
  hasActionsHost,
  hostFollow,
  hostMeetingEnded,
  hostMeetingStarted,
  joinCall,
  leaveCall,
  hostUnfollow,
  reportPresence,
  openNative,
  reportShown,
  reportSidebarIcons,
  SHOW_SIDEBAR_ICONS_KEY,
  reportTheme,
  setActionsHost,
  SHOWN_DELAY_MS,
} from './hostActions';

afterEach(() => setActionsHost(undefined));

it('is false without an app', async () => {
  expect(
    await openNative('https://atomicdata.dev/classes/ChatRoom', 'did:ad:room'),
  ).toBe(false);
});

it('asks the app and reports its answer', async () => {
  const call = vi.fn().mockResolvedValue(true);

  setActionsHost({ call });
  expect(
    await openNative(
      'https://atomicdata.dev/classes/ChatRoom',
      'did:ad:room',
      'Standup',
    ),
  ).toBe(true);
  expect(call).toHaveBeenCalledWith('openNative', [
    'https://atomicdata.dev/classes/ChatRoom',
    'did:ad:room',
    'Standup',
  ]);
});

it('is false when the app declines or does not know the call', async () => {
  setActionsHost({ call: vi.fn().mockResolvedValue(false) });
  expect(
    await openNative('https://atomicdata.dev/classes/ChatRoom', 'did:ad:room'),
  ).toBe(false);

  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
  expect(
    await openNative('https://atomicdata.dev/classes/ChatRoom', 'did:ad:room'),
  ).toBe(false);
});

describe('askAssistant', () => {
  it('is false without an app', async () => {
    expect(await askAssistant('Fix it', 'did:ad:app')).toBe(false);
  });

  it('asks the app and reports its answer', async () => {
    const call = vi.fn().mockResolvedValue(true);

    setActionsHost({ call });
    expect(await askAssistant('Fix it', 'did:ad:app')).toBe(true);
    expect(call).toHaveBeenCalledWith('askAssistant', ['Fix it', 'did:ad:app']);
  });

  it('is false when the app declines or does not know the call', async () => {
    setActionsHost({ call: vi.fn().mockResolvedValue(false) });
    expect(await askAssistant('Fix it', 'did:ad:app')).toBe(false);

    setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
    expect(await askAssistant('Fix it', 'did:ad:app')).toBe(false);
  });
});

describe('driveUsageOnHost', () => {
  it('is null without an app', async () => {
    expect(await driveUsageOnHost('atomic:drive')).toBeNull();
  });

  it("hands over the app's measurement of the drive", async () => {
    const rows = [
      {
        subject: 'atomic:doc',
        name: 'Doc',
        parent: 'atomic:drive',
        isA: null,
        loroBytes: 120,
        blobBytes: 0,
      },
    ];
    const call = vi.fn().mockResolvedValue(rows);

    setActionsHost({ call });
    expect(await driveUsageOnHost('atomic:drive')).toEqual(rows);
    expect(call).toHaveBeenCalledWith('driveUsageBreakdown', ['atomic:drive']);
  });

  it('is null when the app does not know the call', async () => {
    setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
    expect(await driveUsageOnHost('atomic:drive')).toBeNull();
  });
});

describe('reportShown', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reports a resource the page stays on, once', () => {
    const call = vi.fn().mockResolvedValue(null);

    setActionsHost({ call });
    reportShown('did:ad:folder');
    vi.advanceTimersByTime(SHOWN_DELAY_MS - 1);
    expect(call).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(call).toHaveBeenCalledWith('opened', ['did:ad:folder']);

    reportShown('did:ad:folder');
    vi.advanceTimersByTime(SHOWN_DELAY_MS);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('skips a resource passed through, and a page without one', () => {
    const call = vi.fn().mockResolvedValue(null);

    setActionsHost({ call });
    reportShown('did:ad:a');
    vi.advanceTimersByTime(SHOWN_DELAY_MS / 2);
    reportShown('did:ad:b');
    vi.advanceTimersByTime(SHOWN_DELAY_MS);
    expect(call.mock.calls).toEqual([['opened', ['did:ad:b']]]);

    reportShown('did:ad:c');
    reportShown(undefined);
    vi.advanceTimersByTime(SHOWN_DELAY_MS);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an app, or when the app does not know the call', async () => {
    reportShown('did:ad:a');
    vi.advanceTimersByTime(SHOWN_DELAY_MS);

    setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
    reportShown('did:ad:a');
    vi.advanceTimersByTime(SHOWN_DELAY_MS);
    await vi.runAllTimersAsync();
  });
});

it('tells the app the theme chosen on the page', () => {
  const call = vi.fn().mockResolvedValue(true);

  reportTheme('dark');
  setActionsHost({ call });
  reportTheme('light');
  reportTheme('auto');
  expect(call.mock.calls).toEqual([
    ['theme', ['light']],
    ['theme', ['auto']],
  ]);
});

it('reports the sidebar icons choice to the app, which may not know the call', () => {
  const call = vi.fn().mockResolvedValue(true);

  setActionsHost({ call });
  reportSidebarIcons(false);
  expect(call).toHaveBeenCalledWith('sidebarIcons', [false]);

  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
  expect(() => reportSidebarIcons(true)).not.toThrow();
  expect(SHOW_SIDEBAR_ICONS_KEY).toBe('showSidebarIcons');
});

it('hands the app the presence fields, follow and unfollow', () => {
  const call = vi.fn().mockResolvedValue(true);

  setActionsHost({ call });
  reportPresence({ data: { x: 1 }, typing: null, session: 'did:ad:meeting' });
  hostFollow('did:ad:agent:a');
  hostUnfollow();

  expect(call.mock.calls).toEqual([
    ['presence', [{ data: { x: 1 }, typing: null, session: 'did:ad:meeting' }]],
    ['follow', ['did:ad:agent:a']],
    ['unfollow', []],
  ]);
});

it('tells the app a meeting started and ended, and not knowing the call is fine', () => {
  const call = vi.fn().mockResolvedValue(true);

  setActionsHost({ call });
  hostMeetingStarted('did:ad:meeting');
  hostMeetingEnded('did:ad:meeting');
  expect(call.mock.calls).toEqual([
    ['meetingStarted', ['did:ad:meeting']],
    ['meetingEnded', ['did:ad:meeting']],
  ]);

  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
  expect(() => hostMeetingStarted('m')).not.toThrow();
  setActionsHost(undefined);
  expect(() => hostMeetingEnded('m')).not.toThrow();
});

it('does nothing for presence and follow without an app, or when it declines', () => {
  reportPresence({ data: null, typing: null, session: null });
  hostFollow('a');
  hostUnfollow();

  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
  expect(() => hostFollow('a')).not.toThrow();
});

describe('calls', () => {
  it('joinCall asks the app and reports its answer', async () => {
    const call = vi.fn().mockResolvedValue(true);

    setActionsHost({ call });
    expect(await joinCall('did:ad:meeting')).toBe(true);
    expect(call).toHaveBeenCalledWith('joinCall', ['did:ad:meeting']);
  });

  it('joinCall is false without an app, when it declines or does not know the call', async () => {
    expect(await joinCall('did:ad:meeting')).toBe(false);
    expect(hasActionsHost()).toBe(false);

    setActionsHost({ call: vi.fn().mockResolvedValue(false) });
    expect(hasActionsHost()).toBe(true);
    expect(await joinCall('did:ad:meeting')).toBe(false);

    setActionsHost({ call: vi.fn().mockRejectedValue(new Error('unknown')) });
    expect(await joinCall('did:ad:meeting')).toBe(false);
  });

  it('leaveCall tells the app', () => {
    const call = vi.fn().mockResolvedValue(null);

    setActionsHost({ call });
    leaveCall();
    expect(call).toHaveBeenCalledWith('leaveCall', []);
  });
});

it('accepts native speech only for the open meeting and active request', async () => {
  const done = Promise.withResolvers<boolean>();
  const call = vi.fn(() => done.promise);
  setActionsHost({ call });
  const controller = new AbortController();
  const onLine = vi.fn();
  const changed = vi.fn();
  const listening = listenOnHost('meeting', controller.signal, onLine, changed);
  expect(call).toHaveBeenCalledWith('listenToMeeting', ['meeting']);
  meetingRecordingChanged('other', true);
  expect(changed).not.toHaveBeenCalled();
  meetingRecordingChanged('meeting', true);
  meetingTranscript('other', 'wrong', 1);
  meetingTranscript('meeting', '   ', 2);
  meetingTranscript('meeting', ' speech ', 3);
  controller.abort();
  expect(call).toHaveBeenCalledWith('stopMeetingRecording', ['meeting']);
  expect(changed.mock.calls).toEqual([[true], [false]]);
  meetingRecordingChanged('meeting', true);
  meetingTranscript('meeting', 'cancelled', 4);
  done.resolve(true);
  await listening;
  meetingRecordingChanged('meeting', true);
  expect(changed.mock.calls).toEqual([[true], [false]]);
  meetingTranscript('meeting', 'late', 5);
  expect(onLine.mock.calls).toEqual([['speech', 3]]);
});

it('reports one native start and stop even when the last words arrive later', async () => {
  const done = Promise.withResolvers<boolean>();
  setActionsHost({ call: vi.fn(() => done.promise) });
  const changed = vi.fn();
  const onLine = vi.fn();
  const listening = listenOnHost(
    'meeting',
    new AbortController().signal,
    onLine,
    changed,
  );
  meetingRecordingChanged('meeting', false);
  meetingRecordingChanged('meeting', true);
  meetingRecordingChanged('meeting', true);
  meetingRecordingChanged('other', false);
  expect(changed.mock.calls).toEqual([[true]]);
  meetingRecordingChanged('meeting', false);
  expect(changed.mock.calls).toEqual([[true], [false]]);
  meetingRecordingChanged('meeting', false);
  meetingRecordingChanged('meeting', true);
  meetingTranscript('meeting', 'last words', 4);
  done.resolve(true);
  await listening;
  expect(onLine.mock.calls).toEqual([['last words', 4]]);
  expect(changed.mock.calls).toEqual([[true], [false]]);
});

it('reports a stop on sheet dismissal only when capture actually started', async () => {
  const changed = vi.fn();
  setActionsHost({ call: vi.fn().mockResolvedValue(false) });
  const open = () =>
    listenOnHost('meeting', new AbortController().signal, vi.fn(), changed);
  await open();
  expect(changed).not.toHaveBeenCalled();
  const listening = open();
  meetingRecordingChanged('meeting', true);
  await listening;
  expect(changed.mock.calls).toEqual([[true], [false]]);
});

it('hands the transcript and notes to the native provider only on request', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce('Minutes')
    .mockResolvedValueOnce(false);
  setActionsHost({ call });
  expect(await draftMinutesOnHost('meeting', 'speech', 'agenda')).toBe(
    'Minutes',
  );
  expect(call).toHaveBeenCalledWith('draftMeetingMinutes', [
    'meeting',
    'speech',
    'agenda',
  ]);
  expect(
    await draftMinutesOnHost('meeting', 'speech', 'agenda'),
  ).toBeUndefined();
});
