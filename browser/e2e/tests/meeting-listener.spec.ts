import { test, expect } from './fixtures';
import { before, waitForSynced } from './test-utils';
import { enableAIForTesting, setupAIRouteMocks } from './ai-mock';

declare global {
  interface Window {
    meetingSources: { context: AudioContext; tracks: MediaStreamTrack[] }[];
  }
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

  await setupAIRouteMocks(page);
  await enableAIForTesting(page);
  await page.route(`${api}/audio/transcriptions`, async route => {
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
  await before({ page });
  await page.getByRole('button', { name: 'New Meeting' }).first().click();
  const editor = page.getByLabel('Rich Text Editor');
  await expect(editor).toHaveAttribute('contenteditable', 'true', {
    timeout: 30_000,
  });
  await editor.fill(agenda);

  // Only replace the device pickers. Run the actual browser audio pipeline
  // and stop it before its first full chunk, exercising the final flush.
  await page.evaluate(() => {
    window.meetingSources = [];

    async function tone(hz: number, video: boolean) {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = hz;
      const output = context.createMediaStreamDestination();
      const { stream } = output;
      oscillator.connect(output);
      oscillator.start();

      if (video) {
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
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Listen').click();
  await expect(button('Start listening')).toBeDisabled();
  expect(await page.evaluate(() => window.meetingSources.length)).toBe(0);
  await page
    .getByRole('checkbox', {
      name: 'Everyone has agreed to recording and transcription.',
    })
    .check();
  await button('Start listening').click();
  await expect(button('Stop listening')).toBeEnabled();
  await page.waitForFunction(
    () =>
      window.meetingSources.length === 2 &&
      window.meetingSources.every(({ context }) => context.currentTime >= 2),
  );
  await button('Stop listening').click();
  await expect(page.getByText(mic)).toBeVisible();
  await expect(page.getByText(shared)).toBeVisible();
  await expect(page.getByText('Microphone', { exact: true })).toBeVisible();
  await expect(page.getByText('Shared audio', { exact: true })).toBeVisible();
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
  await button('Transcript').click();
  await expect(page.getByText(mic)).toBeVisible();
  await expect(page.getByText(shared)).toBeVisible();
  await button('Open chat').click();
  const chat = page.getByTestId('follow-session-panel');
  await expect(chat.getByText('No messages yet')).toBeVisible();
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
  const text = 'We will meet next Thursday.';
  await page.route('https://openrouter.ai/api/v1/audio/transcriptions', route =>
    route.fulfill({ json: { text } }),
  );
  await before({ page });
  await page.getByRole('button', { name: 'New Meeting' }).first().click();
  await expect(page.getByLabel('Rich Text Editor')).toBeVisible({
    timeout: 30_000,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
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
  await page.getByRole('checkbox', { name: /Everyone has agreed/ }).check();
  await button('Start listening').click();
  await expect(page.locator('body')).toHaveAttribute('data-awake', 'yes');
  await expect(page.getByText(text)).toBeVisible();
  await button('Stop listening').click();
  await expect(page.locator('body')).not.toHaveAttribute('data-awake', 'yes');
  await expect(button('Draft minutes')).toBeEnabled();
  expect(
    await page.evaluate(() => window.meetingSources[0].tracks[0].readyState),
  ).toBe('ended');
});
