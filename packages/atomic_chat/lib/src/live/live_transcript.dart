import 'dart:math' as math;

/// One stretch of speech of one speaker.
class LiveTurn {
  LiveTurn._(this.id, this.role, this.start, this.end, this.at);

  final int id;

  /// `user` or `assistant`, as a chat message has it.
  final String role;

  /// Where it is on the session's timeline, in milliseconds.
  final int start;
  int end;

  /// When its newest piece arrived.
  DateTime at;

  /// The assistant reading out an answer that is in the chat already.
  bool readOut = false;

  bool _closed = false;
  final _text = StringBuffer();

  /// What the other speaker said since this turn began.
  final _other = StringBuffer();

  String get text => _text.toString().trim();
}

/// Makes chat messages of the transcript of a live call. Pieces arrive per
/// speaker, unevenly, and both can speak at once: each keeps a turn of their
/// own, and a short "mm-hmm" of one does not cut the other's sentence in two.
class LiveTranscript {
  int _nextId = 0;

  /// The turns that were not taken yet, in the order they began.
  final turns = <LiveTurn>[];

  /// The next thing the assistant says reads out the answer just given.
  bool _readOutNext = false;
  final _sinceAnswer = StringBuffer();

  /// A pause this short does not end a sentence, whatever the other says.
  static const _breath = 500;

  /// After a longer one the turn goes on only when the other said nothing
  /// of substance.
  static const _pause = 1500;

  /// Fewer words than this are a listening sound ("ja", "oké, goed").
  static const _substance = 3;

  static int _words(Object text) => RegExp(r'\S+').allMatches('$text').length;

  /// How long after its last piece a turn may still get more.
  static const settle = Duration(seconds: 2);

  /// A turn nobody answered is taken after this long.
  static const lonely = Duration(seconds: 8);

  /// Takes a piece in: [delta] of [role], from [start] to [end].
  void add(String role, String delta, int start, int end, DateTime now) {
    if (delta.isEmpty) return;
    for (final t in turns) {
      if (t.role != role) t._other.write(delta);
    }
    if (role == 'user' && _readOutNext) {
      _sinceAnswer.write(delta);
      // They asked something else first: what follows may answer that.
      if (_words(_sinceAnswer) >= _substance) _readOutNext = false;
    }
    var turn = turns.where((t) => t.role == role).lastOrNull;
    if (turn != null && !_continues(turn, start)) turn = null;
    if (turn == null) {
      turn = LiveTurn._(_nextId++, role, start, end, now);
      if (role == 'assistant' && _readOutNext) {
        turn.readOut = true;
        _readOutNext = false;
      }
      final at = turns.indexWhere((t) => t.start > start);
      turns.insert(at < 0 ? turns.length : at, turn);
    } else if (start - turn.end > _breath &&
        turn._text.isNotEmpty &&
        !delta.startsWith(RegExp(r'\s'))) {
      turn._text.write(' ');
    }
    turn._text.write(delta);
    turn.end = math.max(turn.end, end);
    turn.at = now;
  }

  bool _continues(LiveTurn turn, int start) {
    if (turn._closed) return false;
    final gap = start - turn.end;
    if (gap <= _breath) return true;
    final said = _words(turn._other);
    return said == 0 || gap <= _pause && said < _substance;
  }

  /// An answer with its own message in the chat was handed to the voice
  /// model: what it says next is that answer again, in other words. With
  /// false: what it says next is new.
  void answered([bool inChat = true]) {
    turns.where((t) => t.role == 'assistant').lastOrNull?._closed = true;
    _readOutNext = inChat;
    _sinceAnswer.clear();
  }

  /// Takes out the first turns that are finished: the ones that can be saved
  /// without a later piece changing them.
  List<LiveTurn> takeSettled(DateTime now) {
    final done = <LiveTurn>[];
    while (turns.isNotEmpty) {
      final head = turns.first;
      final quiet = now.difference(head.at);
      final answered =
          turns.any((t) => t.role != head.role && t.start >= head.start);
      if (quiet < (answered ? settle : lonely)) break;
      done.add(turns.removeAt(0));
    }
    return done;
  }

  /// Takes out every turn.
  List<LiveTurn> takeAll() {
    final all = List.of(turns);
    turns.clear();
    return all;
  }

  /// Takes out what the assistant said before the person spoke again.
  List<LiveTurn> takeBeforeUser() {
    final taken = <LiveTurn>[];
    while (turns.isNotEmpty && turns.first.role != 'user') {
      taken.add(turns.removeAt(0));
    }
    return taken;
  }

  /// What of [turn] goes in the chat; empty for nothing. Of an answer that
  /// was read out only a question at its end: the person's next words may
  /// answer it.
  static String textOf(LiveTurn turn) {
    if (!turn.readOut) return turn.text;
    if (!turn.text.endsWith('?')) return '';
    return RegExp(r'[^.!?\n]*\?$').firstMatch(turn.text)?.group(0)?.trim() ??
        '';
  }
}

/// About how many tokens [text] is, on the high side: three Latin letters to
/// a token, other scripts one each.
int roughTokens(String text) {
  var plain = 0, other = 0;
  for (final r in text.runes) {
    r < 0x250 ? plain++ : other++;
  }
  return (plain / 3).ceil() + other;
}

/// [answer] as it can be said aloud: no Markdown, links or ids, and no more
/// than [maxTokens]. The rest is in the chat.
String spokenText(String answer, {int maxTokens = 400}) {
  var text = answer
      .replaceAll(RegExp(r'```[\s\S]*?(```|$)'), '\n')
      .replaceAllMapped(RegExp(r'!?\[([^\]]*)\]\([^)]*\)'), (m) => m[1]!)
      .replaceAll(RegExp(r'<?\b(https?://|did:ad:|atomic:)[^\s>)]+>?'), '')
      .replaceAll(RegExp(r'^\s*\|?[\s:|-]*-{3,}[\s:|-]*$', multiLine: true), '')
      .replaceAll(
          RegExp(r'^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+', multiLine: true), '')
      .replaceAll(RegExp(r'[*`~]+'), '')
      .replaceAll(RegExp(r'(?<!\w)_+|_+(?!\w)'), '')
      .replaceAll('|', ' ')
      .replaceAll(RegExp(r'[ \t]+'), ' ')
      .replaceAll(RegExp(r' ?\n ?'), '\n')
      .replaceAll(RegExp(r'\n{3,}'), '\n\n')
      .trim();
  // The first paragraph is the answer (see [voiceTurnPrompt]); one that only
  // announces a list needs what follows.
  final cut = text.indexOf('\n\n');
  if (cut >= 40 && !text.substring(0, cut).trimRight().endsWith(':')) {
    text = text.substring(0, cut);
  }
  if (roughTokens(text) <= maxTokens) return text;
  final out = StringBuffer();
  for (final sentence in RegExp(r'[^.!?\n]*([.!?\n]+|$)').allMatches(text)) {
    if (roughTokens('$out${sentence[0]}') > maxTokens) break;
    out.write(sentence[0]);
  }
  if (out.isNotEmpty) return out.toString().trim();
  var end = math.min(text.length, maxTokens);
  // Not between the halves of an emoji.
  if (end < text.length && (text.codeUnitAt(end) & 0xFC00) == 0xDC00) end--;
  return text.substring(0, end);
}
