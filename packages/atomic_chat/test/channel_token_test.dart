import 'dart:math';

import 'package:atomic_chat/src/warm_resource_web_view.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('accepts only messages that carry the page token', () {
    const t = 'abc123';
    expect(acceptsChannelMessage(t, '{"token":"abc123","method":"x"}'), isTrue);
    expect(acceptsChannelMessage(t, channelReadyMessage(t)), isTrue);
    expect(acceptsChannelMessage(t, '{"method":"x"}'), isFalse);
    expect(acceptsChannelMessage(t, '{"token":"nope","method":"x"}'), isFalse);
    expect(
        acceptsChannelMessage(t, '{"method":"x","token":"abc123"}'), isFalse);
    expect(acceptsChannelMessage(t, 'not json'), isFalse);
    expect(acceptsChannelMessage('', '{"token":"","method":"x"}'), isFalse);
  });

  test('navigation stays on the page origin, compared as parsed', () {
    const origin = 'https://app.example';
    expect(
        isSameOrigin('https://app.example/app/show?subject=x', origin), isTrue);
    expect(isSameOrigin('https://app.example', origin), isTrue);
    expect(isSameOrigin('https://APP.example:443/x', origin), isTrue);
    // A prefix of the string, another host.
    expect(isSameOrigin('https://app.example.other.test/x', origin), isFalse);
    expect(isSameOrigin('https://app.example@other.test/x', origin), isFalse);
    expect(isSameOrigin('https://app.example:8443/x', origin), isFalse);
    expect(isSameOrigin('http://app.example/x', origin), isFalse);
    expect(isSameOrigin('about:blank', origin), isFalse);
    expect(isSameOrigin('javascript:alert(1)', origin), isFalse);
    expect(isSameOrigin('/relative', origin), isFalse);
    expect(
        isSameOrigin(
            'http://localhost:8080.other.test/', 'http://localhost:8080'),
        isFalse);
    expect(isSameOrigin('http://localhost:8080/app', 'http://localhost:8080'),
        isTrue);
  });

  // The app's own scripts in the page (reveal, paint, flush answers) post
  // through the raw channel, so they have to add the token themselves: run
  // in a page, this script posts `{"token":"abc123","method":"revealed",..}`,
  // which acceptsChannelMessage takes. Without it, every open waited for the
  // 2 s reveal fallback and every leave for the 2 s flush timeout.
  test('scripts the app runs in the page post with the token', () {
    expect(
        appMessageScript('abc123', '{method:"revealed",ms:1}'),
        'AtomicFlutter.postMessage(JSON.stringify(Object.assign('
        '{token:"abc123"},{method:"revealed",ms:1})))');
    expect(appMessageScript('', '{method:"x"}'),
        'AtomicFlutter.postMessage(JSON.stringify({method:"x"}))');
  });

  test('the token joins the fragment and is random', () {
    expect(withChannelToken(Uri.parse('http://a/b?x=1'), 't').toString(),
        'http://a/b?x=1#ch=t');
    expect(withChannelToken(Uri.parse('http://a/b#k=v'), 't').fragment,
        'k=v&ch=t');
    final a = newChannelToken(Random(1));
    expect(a, hasLength(32));
    expect(newChannelToken(), isNot(newChannelToken()));
  });

  test('only a plain web address is opened outside the app', () {
    expect(externalLink('https://atomic.place/pricing?drive=x').toString(),
        'https://atomic.place/pricing?drive=x');
    for (final url in [
      'about:blank',
      'javascript:alert(1)',
      'intent://scan/#Intent;scheme=zxing;end',
      'file:///etc/hosts',
      'https://app.example@other.test/x',
    ]) {
      expect(externalLink(url), isNull, reason: url);
    }
  });
}
