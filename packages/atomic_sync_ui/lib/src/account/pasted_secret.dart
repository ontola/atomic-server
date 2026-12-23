import 'dart:convert';

import 'identity_handback.dart';

/// Reads an agent secret as people paste it, by the same rules as
/// `Agent::from_secret` in `atomic_lib`: a mail or notes app may have wrapped
/// it over several lines or put it in quotes, a copy can pick up invisible
/// characters, and the decoded JSON itself is accepted too. Returns the clean
/// secret with the agent and the drive it names, or null for a text that is no
/// whole secret, so a screen can say so before it opens a store with it.
({String secret, String subject, String? drive})? parsePastedSecret(
    String pasted) {
  const ignored = '\\s\u200B\u200C\u200D\u2060\uFEFF';
  final text = pasted.replaceAll(
      RegExp('^[$ignored"\'`“”‘’]+|[$ignored"\'`“”‘’]+\$'), '');
  try {
    final secret = text.startsWith('{')
        ? base64.encode(utf8.encode(text))
        : text.replaceAll(RegExp('[$ignored]'), '');
    final json =
        jsonDecode(utf8.decode(AtomicIdentityHandback.decodeBase64Url(secret)))
            as Map<String, dynamic>;
    final key =
        AtomicIdentityHandback.decodeBase64Url(json['privateKey'] as String);
    if (key.length != 32) return null;
    return (
      secret: secret,
      subject: json['subject'] as String,
      // `atomic_lib` writes the first, the web app the second.
      drive: (json['initial_drive'] ?? json['initialDrive']) as String?,
    );
  } catch (_) {
    return null;
  }
}
