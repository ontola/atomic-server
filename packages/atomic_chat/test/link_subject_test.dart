import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('a subject is its own link', () {
    expect(linkSubject('atomic:abc'), 'atomic:abc');
    expect(linkSubject('did:ad:abc'), 'did:ad:abc');
  });

  test("the web app's link to a resource opens that resource", () {
    expect(linkSubject('https://atomic.place/app/show?subject=atomic:abc'),
        'atomic:abc');
    expect(linkSubject('/app/show?subject=did:ad:abc'), 'did:ad:abc');
  });

  test('anything else is not a resource', () {
    expect(linkSubject('#5UDnqor5'), isNull);
    expect(linkSubject('https://example.com/?subject=x'), isNull);
    expect(linkSubject('https://example.com/page'), isNull);
  });

  test('a short ref is recognised, nothing else is', () {
    expect(isShortRef('#RbGIlHy6'), isTrue);
    expect(isShortRef('#short'), isFalse);
    expect(isShortRef('#has space1'), isFalse);
    expect(isShortRef('atomic:RbGIlHy6'), isFalse);
  });

  test('only web, mail and phone links leave the app', () {
    expect(launchableLink('https://example.com/page'), isNotNull);
    expect(launchableLink('http://example.com'), isNotNull);
    expect(launchableLink('mailto:someone@example.com'), isNotNull);
    expect(launchableLink('tel:+31201234567'), isNotNull);
    expect(launchableLink('HTTPS://example.com'), isNotNull);
  });

  test('a pairing code or another app link in a message does not launch', () {
    const node =
        '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    expect(launchableLink('did:ad:node:$node'), isNull);
    expect(launchableLink('DID:ad:node:$node'), isNull);
    expect(launchableLink('atomic://pair?v=1&node=$node'), isNull);
    expect(launchableLink('atomic:node:$node'), isNull);
    expect(launchableLink('intent://pair#Intent;scheme=did;end'), isNull);
    expect(launchableLink('file:///etc/hosts'), isNull);
    expect(launchableLink('javascript:alert(1)'), isNull);
    expect(launchableLink('/app/show'), isNull);
    expect(launchableLink('not a link'), isNull);
  });
}
