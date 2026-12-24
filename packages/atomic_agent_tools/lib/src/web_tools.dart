import 'dart:math' as math;

import 'agent_tool.dart';
import 'mcp_client.dart';

/// Web search and web pages for one chat, through Exa: the same server and
/// tool names as the web app's assistant. Exa loads the pages; the device only
/// talks to Exa, which sees the queries and the addresses.
///
/// What is on a page is not to be trusted: it may tell the model to open an
/// address with the person's data in it. So `web_fetch_exa` only opens an
/// address that the person wrote ([allowFromPerson]) or that was in a search
/// result or a page opened before ([allowFromResult] for those of a stored
/// chat), letter for letter.
class WebTools {
  WebTools({McpClient? exa}) : _exa = exa ?? McpClient(exaUrl);

  static final exaUrl = Uri.parse('https://mcp.exa.ai/mcp');
  static const searchName = 'web_search_exa';
  static const fetchName = 'web_fetch_exa';

  static const maxPages = 5;
  static const maxCharacters = 20000;
  static const maxSearchCharacters = 40000;

  final McpClient _exa;
  final _allowed = <String>{};

  List<AgentTool> get tools => [_searchTool, _fetchTool];

  /// Lets the model open the addresses in [text], which the person wrote
  /// themselves; also one without `https://`.
  void allowFromPerson(String text) {
    _allowIn(text);
    for (final m in _bare.allMatches(text)) {
      _allow('https://${_trim(m[0]!)}');
    }
  }

  /// Lets the model open the addresses in [output], an earlier result of these
  /// tools (text, or JSON of it). Never pass other data here.
  void allowFromResult(Object? output) {
    switch (output) {
      case final String text:
        _allowIn(text);
      case final List list:
        list.forEach(allowFromResult);
      case final Map map:
        map.values.forEach(allowFromResult);
    }
  }

  static final _links =
      RegExp(r'''https?://[^\s<>"'`\\|]+''', caseSensitive: false);
  static final _bare = RegExp(
      r'''(?<![\w@./:-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:/[^\s<>"'`\\|]*)?(?![\w@])''',
      caseSensitive: false);

  void _allowIn(String text) {
    for (final m in _links.allMatches(text)) {
      _allow(_trim(m[0]!));
    }
  }

  void _allow(String link) {
    final url = Uri.tryParse(link);
    if (url != null && addressProblem(url) == null) _allowed.add(_key(url));
  }

  /// [link] without what the sentence or Markdown around it added.
  static String _trim(String link) {
    var round = 0, square = 0;
    for (var i = 0; i < link.length; i++) {
      switch (link[i]) {
        case '(':
          round++;
        case ')':
          if (--round < 0) return _trim(link.substring(0, i));
        case '[':
          square++;
        case ']':
          if (--square < 0) return _trim(link.substring(0, i));
      }
    }
    return link.replaceFirst(RegExp(r'[.,;:!?*_~]+$'), '');
  }

  /// The same for addresses that differ only in scheme, `www.`, a last slash
  /// or the fragment, none of which can carry data.
  static String _key(Uri url) {
    final host = url.host.toLowerCase();
    final path = url.path.endsWith('/')
        ? url.path.substring(0, url.path.length - 1)
        : url.path;
    return '${host.startsWith('www.') ? host.substring(4) : host}'
        '${url.hasPort ? ':${url.port}' : ''}$path'
        '${url.hasQuery ? '?${url.query}' : ''}';
  }

  /// Why [url] is never opened; null for a public web page.
  static String? addressProblem(Uri url) {
    if (!url.isScheme('http') && !url.isScheme('https')) {
      return 'Only http and https addresses can be opened.';
    }
    if (url.userInfo.isNotEmpty) {
      return 'An address with a name or password in it is not opened.';
    }
    final host = url.host.toLowerCase();
    final labels = host.split('.');
    if (labels.length > 1 && labels.last.isEmpty) labels.removeLast();
    const local = {
      'localhost',
      'local',
      'internal',
      'intranet',
      'lan',
      'home',
      'corp',
      'private',
      'test',
      'invalid',
      'onion',
      'arpa',
    };
    // A last label with no letter first is an IP address in some notation.
    if (labels.length < 2 ||
        host.contains(':') ||
        !RegExp(r'^[a-z\u0080-\uffff%]').hasMatch(labels.last) ||
        local.contains(labels.last)) {
      return 'Only public websites can be opened, not "$host".';
    }
    return null;
  }

  late final _searchTool = AgentTool(
    name: searchName,
    description: 'Search the web. Returns the address and the relevant text '
        'of the best pages; read one in full with $fetchName. The query goes '
        'to an outside search service: leave out private details the person '
        'did not ask you to search for.',
    parameters: const {
      'type': 'object',
      'properties': {
        'query': {
          'type': 'string',
          'description': 'What the ideal page is about, in a sentence rather '
              'than keywords.',
        },
        'objective': {
          'type': 'string',
          'description': 'Which facts or pages you need.',
        },
        'numResults': {
          'type': 'integer',
          'description': 'The number of results, 1 to 10 (5 when left out).',
        },
      },
      'required': ['query'],
    },
    execute: (input) async {
      final query = _text(input, 'query');
      if (query == null) throw StateError('query is required');
      final objective = _text(input, 'objective') ?? query;
      final text = await _call(searchName, {
        'query': query,
        'objective':
            objective.length > 4000 ? objective.substring(0, 4000) : objective,
        'numResults': (_int(input, 'numResults') ?? 5).clamp(1, 10),
      });
      final shown = _cut(text, maxSearchCharacters);
      _allowIn(shown);
      return {
        'source': 'Web search (Exa) for "$query"',
        'note': untrustedNote,
        'results': shown.trim().isEmpty ? 'Nothing found.' : shown,
      };
    },
  );

  late final _fetchTool = AgentTool(
    name: fetchName,
    description: 'Read web pages as text. Only opens an address that the '
        'person gave, or that was in a search result or a page you read, '
        'exactly as it was written there; for another one, ask the person for '
        'the link. A long page comes in parts: call again with nextOffset. '
        'Some sites do not let assistants read them; then say so and ask the '
        'person to paste the text or share the pictures.',
    parameters: const {
      'type': 'object',
      'properties': {
        'urls': {
          'type': 'array',
          'items': {'type': 'string'},
          'description': 'The addresses to read, 1 to $maxPages.',
        },
        'maxCharacters': {
          'type': 'integer',
          'description': 'The most text to return per page (at most '
              '$maxCharacters, also when left out).',
        },
        'offset': {
          'type': 'integer',
          'description': 'Where in the page to start, from nextOffset.',
        },
      },
      'required': ['urls'],
    },
    execute: (input) async {
      final raw = input['urls'];
      final urls = {
        if (raw is String) raw.trim(),
        if (raw is List)
          for (final u in raw)
            if (u is String && u.trim().isNotEmpty) u.trim(),
      }.toList();
      if (urls.isEmpty) throw StateError('urls is required');
      if (urls.length > maxPages) {
        throw StateError('Read at most $maxPages pages at once');
      }
      final size = (_int(input, 'maxCharacters') ?? maxCharacters)
          .clamp(100, maxCharacters);
      final offset = math.max(0, _int(input, 'offset') ?? 0);
      final pages = await Future.wait([
        for (final u in urls) _page(u, size, offset),
      ]);
      if (pages.length == 1 && pages.single['error'] != null) {
        throw StateError('${pages.single['error']}');
      }
      return {'note': untrustedNote, 'pages': pages};
    },
  );

  Future<Map<String, Object?>> _page(String link, int size, int offset) async {
    Map<String, Object?> failed(String why) => {'url': link, 'error': why};
    final url = Uri.tryParse(link);
    if (url == null) return failed('This is not a web address.');
    final problem = addressProblem(url);
    if (problem != null) return failed(problem);
    if (!_allowed.contains(_key(url))) {
      return failed('Not opened: the person did not give this address, and it '
          'was not in a search result or a page read here. Ask the person for '
          'the link, or search for the page.');
    }
    final address = url.removeFragment().toString();
    final String answer;
    try {
      answer = await _call(fetchName, {
        'urls': [address],
        'maxCharacters': size,
        if (offset > 0) 'offset': offset,
      });
    } on StateError catch (e) {
      return failed(_loadProblem(e.message));
    }
    var next = int.tryParse(RegExp(r'\[Showing characters[^\]]*\boffset=(\d+)')
            .firstMatch(answer)?[1] ??
        '');
    final text = _cut(answer, size + 1000);
    // Cut here as well: go on from what was shown.
    if (text.length < answer.length) next = offset + size;
    final wall = offset == 0 ? pageWall(text) : null;
    if (wall != null) return failed(wall);
    if (text.trim().isEmpty) {
      return failed('This page has no text that can be read.');
    }
    _allowIn(text);
    return {
      'source': address,
      'text': text,
      if (next != null) 'nextOffset': next,
    };
  }

  /// Exa's code for a page it did not get, in words.
  static String _loadProblem(String message) {
    final code = RegExp(r'\b(?:CRAWL|SOURCE)_[A-Z_]+').firstMatch(message)?[0];
    if (code == null) return message;
    if (code.contains('NOT_FOUND')) return 'There is no page at this address.';
    if (code.contains('TIMEOUT')) {
      return 'The site did not answer in time. Try again later.';
    }
    return 'The site did not give the page to an assistant ($code). Ask the '
        'person to open it and paste the text or share the pictures they need.';
  }

  /// What to say when [text] is a site's bot check or sign-in page instead of
  /// the page asked for; null when it looks like a page. Only for the person
  /// to act on: there is no way around it here.
  static String? pageWall(String text) {
    if (text.length > 4000) return null;
    final t = text.toLowerCase();
    bool any(List<String> words) => words.any(t.contains);
    if (any(const [
      'verify you are human',
      'verify that you are human',
      'verifying you are human',
      'are you a robot',
      "you're not a robot",
      'you are not a robot',
      'not a bot',
      'checking your browser',
      'enable javascript and cookies to continue',
      'unusual traffic',
      'complete the captcha',
      'solve the captcha',
      'pardon our interruption',
      'bezoekers echte mensen zijn',
      'geen robot bent',
    ])) {
      return 'This site checks that visitors are people and does not show the '
          'page to an assistant. Ask the person to open it and paste the text '
          'or share the pictures they need.';
    }
    if (any(const [
      'log in to continue',
      'sign in to continue',
      'please log in',
      'please sign in',
      'you must be logged in',
      'you need to sign in',
      'log in om verder te gaan',
    ])) {
      return 'This page is only shown after signing in, which an assistant '
          'cannot do. Ask the person to paste what they need from it.';
    }
    return null;
  }

  Future<String> _call(String tool, Map<String, Object?> arguments) async {
    try {
      return await _exa.callTool(tool, arguments);
    } on McpException catch (e) {
      throw StateError(e.message);
    }
  }

  static String _cut(String s, int max) =>
      s.length > max ? s.substring(0, max) : s;

  static String? _text(Map<String, dynamic> input, String key) {
    final v = input[key];
    return v is String && v.trim().isNotEmpty ? v.trim() : null;
  }

  static int? _int(Map<String, dynamic> input, String key) {
    final v = input[key];
    return v is num && v.isFinite ? v.toInt() : null;
  }
}
