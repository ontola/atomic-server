import { test, expect, type Locator } from './fixtures';
import { core, CHAT_LOG_ENTRIES } from '@tomic/lib';
import { before, getCurrentSubject, waitForSynced } from './test-utils';
import { enableAIForTesting, setupAIRouteMocks } from './ai-mock';

const acknowledgment =
  'I understand that I’m responsible for getting permission to record and transcribe each meeting.';

declare global {
  interface Window {
    meetingSources: { context: AudioContext; tracks: MediaStreamTrack[] }[];
    sharedVolume: GainNode;
  }
}

async function expectLouder(louder: Locator, quieter: Locator) {
  await expect(async () => {
    const high = Number(await louder.getAttribute('aria-valuenow'));
    const low = Number(await quieter.getAttribute('aria-valuenow'));
    expect(low).toBeGreaterThan(0);
    expect(high).toBeGreaterThan(low);
    expect(high).toBeLessThanOrEqual(100);
  }).toPass({ timeout: 5000 });
}

test('listen to both sides, review minutes and keep the transcript out of meeting chat', async ({
  page,
  browserDiagnostics,
}) => {
  test.setTimeout(90_000);
  browserDiagnostics.expect(
    'warning',
    /The ScriptProcessorNode is deprecated/,
    'The meeting recorder processes PCM in the page under the app script policy.',
    1,
    undefined,
    { optional: true },
  );
  const agenda = 'Check launch readiness';
  const mic = 'I will update the launch checklist.';
  const shared = 'The team approved a Friday launch.';
  const summary = 'Launch is confirmed for Friday.';
  const api = 'https://openrouter.ai/api/v1';
  let transcriptionRequests = 0;
  const lastReply = Promise.withResolvers<void>();

  await setupAIRouteMocks(page);
  await enableAIForTesting(page);
  await page.route(`${api}/audio/transcriptions`, async route => {
    transcriptionRequests++;
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer test-e2e-key');
    const { input_audio } = request.postDataJSON();
    expect(input_audio.format).toBe('wav');
    const wav = Buffer.from(input_audio.data, 'base64');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    // Distinguish the two real PCM signals by pitch, independent of which
    // input flushes first. Silence or a duplicated track must fail.
    let cycles = 0;

    for (let i = 46; i < wav.length; i += 2) {
      if (wav.readInt16LE(i - 2) <= 0 && wav.readInt16LE(i) > 0) cycles++;
    }

    const hz = (cycles * 32_000) / (wav.length - 44);
    expect(hz).toBeGreaterThan(100);
    if (transcriptionRequests === 2) await lastReply.promise;
    await route.fulfill({ json: { text: hz < 500 ? mic : shared } });
  });
  await page.route(`${api}/chat/completions`, async route => {
    const request = route.request().postDataJSON();
    const prompt = JSON.stringify(request.messages);
    expect(prompt).toContain(agenda);
    expect(prompt).toContain(mic);
    expect(prompt).toContain(shared);
    await route.fulfill({
      json: {
        id: 'minutes',
        object: 'chat.completion',
        created: 1,
        model: request.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: `## Summary\n\n${summary}` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
      },
    });
  });
  // Only replace the device pickers. Run the actual browser audio pipeline
  // and stop it before its first full chunk, exercising the final flush.
  await page.addInitScript(() => {
    if (!navigator.mediaDevices) return;
    window.meetingSources = [];

    async function tone(hz: number, video: boolean) {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = hz;
      const output = context.createMediaStreamDestination();
      const { stream } = output;
      const gain = context.createGain();
      gain.gain.value = video ? 0.01 : 0.08;
      oscillator.connect(gain).connect(output);
      oscillator.start();

      if (video) {
        window.sharedVolume = gain;
        const canvas = document.createElement('canvas');
        stream.addTrack(canvas.captureStream().getVideoTracks()[0]);
      }

      window.meetingSources.push({ context, tracks: stream.getTracks() });
      await context.resume();

      return stream;
    }

    Object.assign(navigator.mediaDevices, {
      getUserMedia: () => tone(250, false),
      getDisplayMedia: () => tone(1000, true),
    });
  });
  await before({ page });
  await page.getByRole('button', { name: 'New Meeting' }).first().click();
  const editor = page.getByLabel('Rich Text Editor');
  await expect(editor).toHaveAttribute('contenteditable', 'true', {
    timeout: 30_000,
  });
  await editor.fill(agenda);

  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Listen').click();
  await expect(button('Start listening')).toBeDisabled();
  expect(await page.evaluate(() => window.meetingSources.length)).toBe(0);
  const responsibility = page.getByRole('checkbox', { name: acknowledgment });
  await responsibility.check();
  await button('Cancel').click();
  await expect(button('Start meeting')).toBeEnabled();
  await button('Listen').click();
  await expect(responsibility).not.toBeChecked();
  await expect(button('Start listening')).toBeDisabled();
  await responsibility.check();
  expect(await page.evaluate(() => window.meetingSources.length)).toBe(0);
  await button('Start listening').click();
  await expect(button('Stop listening')).toBeEnabled();
  await expect(button('End meeting')).toBeEnabled();
  const micMeter = page.getByRole('meter', { name: 'Microphone' });
  const sharedMeter = page.getByRole('meter', { name: 'Shared audio' });
  await expect(micMeter).toBeVisible();
  await expect(sharedMeter).toBeVisible();
  // Change only the shared input. The levels must follow the actual PCM
  // before either continuous tone has been sent for transcription.
  await expectLouder(micMeter, sharedMeter);
  await page.evaluate(() => {
    window.sharedVolume.gain.value = 0.8;
  });
  await expectLouder(sharedMeter, micMeter);
  expect(transcriptionRequests).toBe(0);
  await page.waitForFunction(
    () =>
      window.meetingSources.length === 2 &&
      window.meetingSources.every(({ context }) => context.currentTime >= 2),
  );
  await button('Stop listening').click();
  await expect(page.getByRole('meter')).toHaveCount(0);
  const log = page.getByRole('log', { name: 'Meeting transcript' });
  await expect(log.getByText(mic).or(log.getByText(shared))).toBeVisible();
  await expect(log).toHaveText(/Finishing transcript…$/);
  lastReply.resolve();
  await expect(page.getByText(mic)).toBeVisible();
  await expect(page.getByText(shared)).toBeVisible();
  await expect(log.getByText(mic).locator('..')).toContainText('You');
  await expect(log.getByText(shared).locator('..')).toContainText('Others');
  expect(
    await page.evaluate(() =>
      window.meetingSources.flatMap(({ tracks }) =>
        tracks.map(track => track.readyState),
      ),
    ),
  ).toEqual(['ended', 'ended', 'ended']);
  await button('Draft minutes').click();
  await expect(button('Add to notes')).toBeEnabled();
  await expect(editor).not.toContainText(summary);
  const review = page.getByLabel(/Review the draft/);
  const edited = (await review.inputValue()) + '\n- Check the release notes';
  await review.fill(edited);
  await button('Transcript').click();
  await button('Transcript').click();
  await expect(review).toHaveValue(edited);
  await button('Add to notes').click();
  await expect(editor).toContainText('Check the release notes');
  await expect(editor).toContainText(summary);
  await expect(editor).toContainText(agenda);

  await waitForSynced(page);
  await page.reload();
  await expect(editor).toContainText(summary);
  await expect(editor).toContainText(agenda);

  for (const width of [1150, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // The pinned desktop sidebar slides away when the phone layout takes over.
    await expect(async () => {
      const boxes = await Promise.all(
        ['Listen', 'Transcript', 'Open chat', 'End meeting'].map(name =>
          button(name).boundingBox(),
        ),
      );

      for (const box of boxes) {
        expect(box).toBeTruthy();
        expect(box!.y).toBeCloseTo(boxes[0]!.y, 0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      }
    }).toPass({ timeout: 5000 });
  }

  await page.setViewportSize({ width: 1150, height: 844 });
  await button('Listen').click();
  await expect(button('Start listening')).toBeEnabled();
  await expect(responsibility).toHaveCount(0);
  expect(await page.evaluate(() => window.meetingSources.length)).toBe(0);
  await button('Cancel').click();

  // Exercise the Mac choices without invoking the OS or touching a microphone.
  await page.evaluate(() => {
    Object.defineProperty(window, '__ATOMIC_MAC_MEETING_AUDIO__', {
      value: true,
    });
  });
  await button('Listen').click();
  await expect(
    page.getByRole('radio', { name: 'Mic + all apps' }),
  ).toBeChecked();
  await expect(responsibility).toHaveCount(0);
  await expect(button('Continue')).toBeEnabled();
  await page.getByRole('radio', { name: 'Mic + one app' }).check();
  await expect(button('Choose app')).toBeEnabled();
  await button('Cancel').click();
  await button('Transcript').click();
  await expect(page.getByText(mic)).toBeVisible();
  await expect(page.getByText(shared)).toBeVisible();
  await button('Open chat').click();
  const chat = page.getByTestId('follow-session-panel');
  await expect(chat.getByText('Started the meeting.')).toHaveCount(1);
  await expect(chat.getByText('Started recording.')).toHaveCount(1);
  await expect(chat.getByText('Stopped recording.')).toHaveCount(1);
  await expect(chat).not.toContainText(mic);
  await expect(chat).not.toContainText(shared);
  await expect(button('End meeting')).toBeEnabled();

  // A line synced from a different agent still names its recorder for this
  // viewer. Import a peer edit so this client never signs it as its own.
  const otherText = 'I can take the review.';
  await page.evaluate(
    async ({ subject, isA, name, entries, text }) => {
      const { store } = window;
      const other = await store.newResource({
        subject: 'atomic:agent:meeting-other',
        noParent: true,
        isA,
        propVals: { [name]: 'Sam Recorder' },
      });
      const doc = (await store.getResource(subject)).getLoroDoc()!;
      const remote = doc.fork();
      const c = Date.now();
      remote.getMap(entries).set(`${c.toString(16)}-abcd1234`, {
        a: other.subject,
        k: 'transcript',
        source: 'microphone',
        c,
        t: text,
      });
      doc.import(remote.export({ mode: 'update', from: doc.version() }));
    },
    {
      subject: await getCurrentSubject(page),
      isA: core.classes.agent,
      name: core.properties.name,
      entries: CHAT_LOG_ENTRIES,
      text: otherText,
    },
  );
  await expect(log.getByText(otherText).locator('..')).toContainText(
    'Sam Recorder',
  );
  await expect(log.getByText(mic).locator('..')).toContainText('You');
});

test('record an in-person meeting on a phone without requesting screen sharing', async ({
  page,
  browserDiagnostics,
}) => {
  browserDiagnostics.expect(
    'warning',
    /The ScriptProcessorNode is deprecated/,
    'The meeting recorder processes PCM in the page under the app script policy.',
    1,
    undefined,
    { optional: true },
  );
  await setupAIRouteMocks(page);
  await enableAIForTesting(page);
  browserDiagnostics.expect(
    'error',
    /Recording preference blocked/,
    'The storage hook reports the simulated failure to save the acknowledgment.',
  );
  const text = 'We will meet next Thursday.';
  const firstReply = Promise.withResolvers<void>();
  await page.route(
    'https://openrouter.ai/api/v1/audio/transcriptions',
    async route => {
      await firstReply.promise;
      await route.fulfill({ json: { text } });
    },
  );
  await before({ page });
  await page.getByRole('button', { name: 'New Meeting' }).first().click();
  await expect(page.getByLabel('Rich Text Editor')).toBeVisible({
    timeout: 30_000,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;

    Storage.prototype.setItem = function (key, value) {
      if (key === 'atomic.meeting.recordingResponsibilityAcknowledged') {
        throw new Error('Recording preference blocked');
      }

      setItem.call(this, key, value);
    };

    window.meetingSources = [];
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        request: async () => {
          document.body.dataset.awake = 'yes';

          return { release: async () => delete document.body.dataset.awake };
        },
      },
    });
    Object.assign(navigator.mediaDevices, {
      getDisplayMedia: () => {
        throw new Error('Unexpected display capture');
      },
      getUserMedia: async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const output = context.createMediaStreamDestination();
        oscillator.connect(output);
        oscillator.start();
        // This time, a pause produces a transcript before Stop.
        oscillator.stop(context.currentTime + 1);
        window.meetingSources.push({
          context,
          tracks: output.stream.getTracks(),
        });
        await context.resume();

        return output.stream;
      },
    });
  });
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Listen').click();
  await page.getByRole('radio', { name: 'Microphone only' }).check();
  await expect(page.getByText(/middle of the table/)).toBeVisible();
  const responsibility = page.getByRole('checkbox', { name: acknowledgment });
  await responsibility.check();
  await button('Start listening').click();
  await expect(page.locator('body')).toHaveAttribute('data-awake', 'yes');
  const micMeter = page.getByRole('meter', { name: 'Microphone' });
  await expect(micMeter).toBeVisible();
  await expect(page.getByRole('meter')).toHaveCount(1);
  const log = page.getByRole('log', { name: 'Meeting transcript' });
  await expect(log.getByText('Transcribing…')).toBeVisible();
  await expect(button('Copy transcript')).toHaveCount(0);
  firstReply.resolve();
  await expect(log.getByText(text).locator('..')).toContainText('You');
  await expect(page.getByText('Transcribing…')).toHaveCount(0);
  await expect(micMeter).toHaveAttribute('aria-valuenow', '0');
  await button('Stop listening').click();
  await expect(page.locator('body')).not.toHaveAttribute('data-awake', 'yes');
  await expect(button('Draft minutes')).toBeEnabled();
  expect(
    await page.evaluate(() => window.meetingSources[0].tracks[0].readyState),
  ).toBe('ended');
  await button('Listen').click();
  await expect(responsibility).not.toBeChecked();
  await expect(button('Start listening')).toBeDisabled();
});

test('ending a silent recording from the meeting panel closes the log in order', async ({
  page,
  browserDiagnostics,
}) => {
  browserDiagnostics.expect(
    'warning',
    /The ScriptProcessorNode is deprecated/,
    'The meeting recorder processes PCM in the page under the app script policy.',
    1,
    undefined,
    { optional: true },
  );
  await setupAIRouteMocks(page);
  await enableAIForTesting(page);
  await before({ page });
  await page.getByRole('button', { name: 'New Meeting' }).first().click();
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await expect(button('Listen')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => {
    window.meetingSources = [];

    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const { stream } = context.createMediaStreamDestination();
      window.meetingSources.push({ context, tracks: stream.getTracks() });
      await context.resume();

      return stream;
    };
  });

  await button('Listen').click();
  await page.getByRole('radio', { name: 'Microphone only' }).check();
  await page.getByRole('checkbox', { name: acknowledgment }).check();
  await button('Start listening').click();
  await expect(button('Stop listening')).toBeVisible();
  const silence = page.getByText(/No microphone sound/);
  await expect(silence).toBeVisible({ timeout: 12_000 });
  await expect(page.getByRole('meter', { name: 'Microphone' })).toHaveAttribute(
    'aria-valuenow',
    '0',
  );
  await button('Open chat').click();
  const chat = page.getByTestId('follow-session-panel');
  await expect(chat.getByText('Started recording.')).toBeVisible();
  await expect(chat.getByText('Stopped recording.')).toHaveCount(0);
  await chat.getByRole('button', { name: 'End', exact: true }).click();
  await expect(chat.getByText('The meeting has ended.')).toBeVisible();
  await expect(chat.getByText('Stopped recording.')).toHaveCount(1);
  await expect(chat).toHaveText(
    /Started the meeting\..*Started recording\..*Stopped recording\..*The meeting has ended\./s,
  );
  await expect(button('Stop listening')).toHaveCount(0);
  await expect(silence).toHaveCount(0);
  await expect(page.getByRole('meter')).toHaveCount(0);
  expect(
    await page.evaluate(() => window.meetingSources[0].tracks[0].readyState),
  ).toBe('ended');
});
