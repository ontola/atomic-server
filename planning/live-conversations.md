# Talking with the assistant

## Live voice calls (Flutter app)

"AI voice" is a phone call with the assistant: GPT-Live 1.2 listens and talks
at the same time, and hands the work to the chat ("client delegation").

- **Connection.** One WebSocket protocol, two ways in: the account
  (`wss://<portal>/api/ai/live`, paid from credits, offered when
  `GET /api/ai/live/status` says so) or the person's own OpenRouter key,
  straight from the device. Not offered, not
  reachable, or a host without the native audio: the chat says so in one line
  and is typed or dictated; the microphone stays off.
- **Work.** A `session.delegation.created` runs the answer a typed message
  gets (`ChatScreen._answer`): same tools, rights and review bar. The result
  goes back as a short `session.commentary.append`. One at a time; what is
  asked meanwhile waits, and is then answered with that outcome in the
  history. A failure is told as a failure.
- **Chat.** The transcript becomes ordinary messages per turn of speech. An
  answer is saved once, as the chat's own message with its steps; the voice
  reading it out is not saved again, except a question at its end.
- **Audio.** `LiveAudio` in `packages/atomic_chat` is a small interface; the
  phone's own is native (`LiveAudio.kt`, `LiveAudio.swift`) because the echo
  canceller needs the microphone and the speaker in one voice session. GPT-Live
  does not report interruptions: when the person talks over it and no new
  speech arrives, the app drops what was still to be played.
- **Ending.** Hang up, leaving the chat, another page over it, a phone call or
  a lost connection end the call; it never reconnects by itself. Screen off or
  another app in front does not (Android: a foreground service with a Hang up
  button; the Google Play build has none until Google approves it, and ends the
  call, see `flutter/android/PLAY.md`). Work under way finishes and is saved.

- [x] Protocol, chat and call bar, with tests on a fake socket and
  fake audio.
- [ ] A real call on Android and iOS: echo, interruption, Bluetooth, screen
  off, a phone call coming in. Nothing of this ran against the provider yet.
- [ ] The watch as another `LiveAudio`.
- [ ] The web app keeps push-to-talk for now.

## Push-to-talk (web app)

The first version is push-to-talk, per user decision. Click the mic, record up to
60 seconds, then click the mic again to send. The toolbar shows only the mic icon;
status and errors are in its tooltip, and Escape cancels recording. Transcribe, run Atomic tools, speak the saved reply.
A configured personal OpenRouter key takes precedence: audio calls go directly to
OpenRouter and tasks use the configured chat provider, including document edits.
Without a personal key, the managed service uses its OpenRouter key and account credits.
The mic is always clickable; missing configuration opens AI setup.

- [x] Replace chat WebRTC control with one mic icon with recording, sending and cancellation states.
- [x] Convert browser recordings to mono 16 kHz PCM WAV; validate sample count and format on SaaS before spending credits.
- [x] Route transcription and speech through OpenRouter with pinned models, shared reservations, authoritative usage/generation settlement and no automatic retries.
- [x] Preserve transcript and answer even if playback fails. No separate replay control is shown.
- [x] Verify PCM encoding/cancellation and Chromium record -> transcript -> hosted chat -> playback without personal API key (provider/media mocked).
- [x] API built and restarted; 14 AI/accounting tests and the authentication/origin test pass.
- [ ] Real recording/transcription/tool action/playback requires ATOMIC_SAAS_AI_OPENROUTER_KEY in atomic-saas/.env. No local key is configured; the UI explains this instead of hiding the button.

Models verified against OpenRouter's dedicated catalogs: openai/whisper-1 for
transcription, google/gemini-2.5-flash for Atomic tasks, microsoft/mai-voice-2 for
speech. OpenAI's TTS example in the documentation was absent from the live speech
catalog. Reserve 100 USD micros/second of validated input audio and a conservative
22 USD micros/input UTF-8 byte for speech; settle from provider usage rather than
client claims. One credit = 1000 USD micros. Uncertain requests retain reservations;
existing background generation reconciliation retries later. Audio isn't stored by
Atomic. Replies longer than 1600 characters remain in chat but speech reads the first
1600 characters. Current voice is Harper; real multilingual quality remains untested.

The earlier GPT-Live attempt (WebRTC, with a separate OpenAI key) is removed.

Frontend typecheck passes after rebasing onto develop. Full-suite validation is tracked in ai-settings-validation.md.

Personal-key regression: ai-voice-byok.spec.ts passes record/cancel/transcribe/chat/speech with a test personal key and rejects any SaaS voice call. The local dev launch still supplies SaaS portal URLs, but those do not gate personal-key voice.

Recording feedback: actual microphone RMS controls icon size, color and halo; reduced-motion disables scaling. Optional on-device SpeechRecognition shows interim words above the mic when the browser already has the current language pack. No automatic cloud fallback or model download. The OpenRouter transcript remains authoritative. Unit tests cover noise threshold and canceled/unavailable recognition; Chromium verifies visual scaling and preview using simulated audio/recognition. Real device recognition availability remains browser-dependent.
