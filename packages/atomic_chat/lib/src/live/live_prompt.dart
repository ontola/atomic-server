import '../chat_parts.dart';
import 'live_transcript.dart' show roughTokens;

/// How a progress update to the voice model begins; [liveInstructions] tells
/// what it is.
const progressPrefix = 'Progress, not the outcome:';

/// What the voice model is told: who it is, how to talk, and when to have the
/// work done ("delegate"). The headings are the ones OpenAI recommends for
/// GPT-Live. [language] is the device's language tag, a hint only.
String liveInstructions(String language) => '''
You are the voice of the assistant in atomic.place, the app where the person keeps their documents, tasks, tables, calendar and chats.
Speak warmly and naturally, like a capable colleague on the phone. Be brief: one or two short sentences for most replies.
Speak the language the person speaks, and switch when they switch. Until you have heard them, assume the language of their device: $language.
Never read out links, ids or formatting.
When you ask a question, give the person time to answer. Silence alone is not a reason to say something.

Backchannel policy: Use a few brief backchannels. Never talk over the person with more than that.

Interruption policy: When the person interrupts, stop speaking at once, even in the middle of a sentence. Listen until they finish, then respond to their latest request. Do not resume an answer they replaced. If they say "stop" or "wait", stop without a word.

Delegation policy:
Backend tools:
- The person's own data: search, read, create and change their documents, tasks, tables, calendar items and notes.
- The web: look up current information.
- Careful reasoning, calculations and longer writing.

Delegate to the backend when:
- The person asks about their own data, or wants something added, changed, looked up or written.
- The answer needs current information or careful reasoning.
- They correct or extend work they asked for, also while it is still running.
- They answer a question the backend asked, such as a yes or no.

Do not delegate when:
- They greet you, chat, or ask you to repeat a result you already have.
- You cannot tell what they want without a brief clarification.

Delegate to the backend before giving an answer that depends on backend work.
When you delegate, say in a few words what you will do, then wait quietly. During longer work you get updates that begin with "$progressPrefix". Say what is being done now in one short phrase, without announcing that it is an update, and do not repeat what you already said. An update is never the result and is not a reason to delegate again.
Do not guess the result while waiting, and do not say something is done before the backend says so. If the backend reports a failure, say so plainly.
The backend's answer is on the person's screen in full. Say its outcome in a sentence or two; do not recite lists unless asked.
You cannot delete or send things yourself, and you never confirm on the person's behalf.''';

/// Goes with every question the voice model hands over, next to the usual
/// system prompt.
const voiceTurnPrompt =
    'This is a live voice call. The latest user messages are a transcript of '
    'speech: words, names, dates and numbers in it may have been misheard, and '
    'a request may be spread over several messages. Your answer is read aloud '
    'by a voice model and shown in the chat.\n'
    '- Start with the outcome in one to three short, plain sentences, without '
    'Markdown, links or ids. Usually that is the whole answer: nothing is '
    'spoken until all of it is written. Only when they asked for more, or the '
    'answer is useless without it (a list, a link), put that after a blank '
    'line, as short as it can be: it is shown, not read aloud.\n'
    '- Answer in the language the person speaks.\n'
    '- They wait in silence and every round of tool calls takes seconds, so '
    'take as few rounds as you can: do related reads and their follow-ups in '
    'one `sh` script, call tools that do not depend on each other together, '
    'and answer as soon as you know enough.\n'
    '- Before you delete or overwrite something, or send, share or publish '
    'something other people will see, ask first and do nothing yet, naming '
    'exactly what it is about. Only a clear yes in the latest message is a '
    'go-ahead. Do the same when a name, date or amount that matters is '
    'unclear.\n'
    '- What earlier tool calls in this conversation did is done: never do it '
    'again. For a correction, change what was made instead of making another.';

/// Stands in for a question when the voice model asks for work and the
/// person said nothing new since the last answer.
const _nothingNew =
    '(Voice call: nothing new was heard. If something I asked is not done '
    'yet, do that; otherwise give the current state. Repeat no action.)';

/// The id of a chat message made of the transcript, to tell it from an
/// answer.
const liveTurnPrefix = 'live-';

/// [chat] as the assistant gets it for a spoken question: it ends with the
/// person's words. What the voice model said after those ("one moment") is
/// left out, but never an answer: what was done must stay known.
List<ChatEntry> voiceHistory(List<ChatEntry> chat) {
  final asked = chat.lastIndexWhere((m) => m.role == 'user');
  if (asked == chat.length - 1 && asked >= 0) return chat;
  final answered =
      chat.skip(asked + 1).any((m) => !m.id.startsWith(liveTurnPrefix));
  if (asked >= 0 && !answered) return chat.sublist(0, asked + 1);
  return [
    ...chat,
    ChatEntry.text((
      id: '${liveTurnPrefix}note',
      role: 'user',
      text: _nothingNew,
      createdAt: 0
    )),
  ];
}

/// The latest messages of [chat] as `session.input`: text only, well below
/// the 128 messages and 8192 tokens it takes.
List<Map<String, dynamic>> liveInput(List<ChatEntry> chat,
    {int maxMessages = 20, int maxTokens = 4000}) {
  final out = <Map<String, dynamic>>[];
  var left = maxTokens;
  for (final m in chat.reversed) {
    if (out.length >= maxMessages) break;
    var text = m.text.trim();
    if (text.isEmpty) continue;
    if (text.runes.length > 2000) {
      text = '${String.fromCharCodes(text.runes.take(2000))}…';
    }
    left -= roughTokens(text);
    if (left < 0) break;
    final mine = m.role == 'user';
    out.insert(0, {
      'type': 'message',
      'role': mine ? 'user' : 'assistant',
      'content': [
        {'type': mine ? 'input_text' : 'output_text', 'text': text},
      ],
    });
  }
  return out;
}
