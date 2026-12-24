/// A search as [StoreBackend.search] reads it, for code that looks through
/// text itself: to filter a list it already holds, or to mark the words in a
/// hit.
///
/// All words must match; `OR` makes the words on either side enough; `-word`
/// leaves out; `"two words"` stand in a row. Matching is a case-insensitive
/// substring: without the typos the index forgives, and without its rules for
/// word boundaries.
class SearchQuery {
  SearchQuery(this.anyOf, this.none);

  factory SearchQuery.parse(String query) {
    final groups = <List<String>>[[]];
    final none = <String>[];
    for (final m in _token.allMatches(query)) {
      if (m[3] == 'OR') {
        groups.add([]);
        continue;
      }
      var leftOut = m[1] == '-';
      var term = m[2] ?? m[3]!;
      if (m[3] != null) {
        if (term.startsWith('-') && term.length > 1) {
          leftOut = true;
          term = term.substring(1);
        }
        // A quote that is not closed (yet).
        term = term.replaceAll('"', '');
      }
      term = term.toLowerCase().trim();
      if (term.isEmpty) continue;
      (leftOut ? none : groups.last).add(term);
    }
    groups.removeWhere((g) => g.isEmpty);
    return SearchQuery(groups, none);
  }

  static final _space = RegExp(r'\s+');
  static final _token = RegExp(r'(-?)"([^"]*)"|(\S+)');

  /// Groups of terms, in lower case; all terms of one of them must match.
  final List<List<String>> anyOf;

  /// Terms that must not match.
  final List<String> none;

  bool get isEmpty => anyOf.isEmpty && none.isEmpty;

  /// Whether [text] matches, together with [lower]: more text that is in lower
  /// case already, with one space between words.
  bool matches(String text, [String lower = '']) {
    var t = text.toLowerCase();
    // Words in a row can be on two lines.
    if (none.followedBy(anyOf.expand((g) => g)).any((w) => w.contains(' '))) {
      t = t.replaceAll(_space, ' ');
    }
    bool has(String term) => t.contains(term) || lower.contains(term);
    if (none.any(has)) return false;
    return anyOf.isEmpty || anyOf.any((g) => g.every(has));
  }
}
