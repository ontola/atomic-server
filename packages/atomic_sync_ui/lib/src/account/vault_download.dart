part of 'client.dart';

/// One confirmed object. The portal signs by [id], while the importer reads
/// by [key], so both identifiers must match before a byte is handed over.
class AtomicVaultObject {
  final String id, key, kind;
  final int sizeBytes, keyEpoch;

  const AtomicVaultObject({
    required this.id,
    required this.key,
    required this.sizeBytes,
    required this.keyEpoch,
    required this.kind,
  });

  factory AtomicVaultObject._parse(Map<String, dynamic> row) {
    if (row
        case {
          'object_id': String id,
          'object_key': String key,
          'size_bytes': int size,
          'key_epoch': int epoch,
          'kind': String kind,
        }) {
      return AtomicVaultObject(
          id: id, key: key, sizeBytes: size, keyEpoch: epoch, kind: kind);
    }
    throw const FormatException('Invalid Cloud Vault object');
  }
}

String _vaultPath(String pseudonym, String action) {
  if (!RegExp(r'^[0-9a-f]{64}$').hasMatch(pseudonym)) {
    throw const FormatException('Invalid Cloud Vault identifier');
  }
  return 'cloud-vault/$pseudonym/$action';
}

// The portal's build_object_key and lib/src/vault/parts.rs. Only accept keys
// the importer could have produced, including the parts of a split object.
final _vaultNames = {
  'pack': RegExp(r'^lanes/[0-9a-f]{64}/seg-\d{6,10}\.(pack|part/\d{6})$'),
  'checkpoint': RegExp(r'^checkpoints/ckpt-\d{6,20}\.loro$'),
  'checkpoint_image': RegExp(r'^checkpoints/ckpt-\d{6,20}\.image/\d{6}$'),
  'blob': RegExp(r'^blobs/[0-9a-f]{64}/\d{6}$'),
  'index': RegExp(r'^indexes/ckpt-\d{6,20}\.idx$'),
  'dictionary': RegExp(r'^dictionaries/dict-\d{1,10}\.zstd$'),
};

/// Older uploads could leave several confirmed records for a single
/// storage key. Only one file exists at that path. Validate every record
/// and stage it once, never letting concurrent writers open the same file.
List<AtomicVaultObject> _validatedObjects(
    String pseudonym, Iterable<AtomicVaultObject> objects) {
  final ids = <String>{};
  final byKey = <String, AtomicVaultObject>{};
  final prefix = 'vault/$pseudonym/';
  final id = RegExp(r'^[A-Za-z0-9_-]{1,128}$');
  for (final o in objects) {
    if (!id.hasMatch(o.id) ||
        !o.key.startsWith(prefix) ||
        _vaultNames[o.kind]?.hasMatch(o.key.substring(prefix.length)) != true ||
        o.sizeBytes <= 0 ||
        o.sizeBytes > 64 * 1024 * 1024 ||
        o.keyEpoch < 1 ||
        o.keyEpoch > 0xffffffff ||
        !ids.add(o.id)) {
      throw const FormatException('Invalid Cloud Vault object list');
    }
    final first = byKey.putIfAbsent(o.key, () => o);
    if (first.kind != o.kind ||
        first.keyEpoch != o.keyEpoch ||
        first.sizeBytes != o.sizeBytes) {
      throw const FormatException('Conflicting Cloud Vault objects');
    }
  }
  return byKey.values.toList();
}

void _checkVaultListing(int status) {
  if (status == 404 || status == 410) {
    throw StateError(AtomicAccountClient.vaultListingChanged);
  }
}

/// Presigned URLs may be returned out of order. Never guess which bytes
/// belong to which object, and never put a signed URL into an error.
Map<String, Uri> _signedUrls(List<AtomicVaultObject> batch, Object? downloads) {
  const invalid = FormatException('Invalid Cloud Vault downloads');
  if (downloads is! List || downloads.length != batch.length) throw invalid;
  final pending = {for (final object in batch) object.id: object};
  final urls = <String, Uri>{};
  for (final row in downloads) {
    if (row is! Map || row['url'] is! String) throw invalid;
    final o = pending.remove(row['object_id']);
    final url = Uri.tryParse(row['url'] as String);
    if (o == null ||
        row['object_key'] != o.key ||
        (row['size_bytes'] ?? o.sizeBytes) != o.sizeBytes ||
        (row['kind'] ?? o.kind) != o.kind ||
        (row['method'] ?? 'GET') != 'GET' ||
        url == null ||
        url.scheme != 'https' ||
        url.host.isEmpty ||
        url.userInfo.isNotEmpty ||
        url.hasFragment) {
      throw invalid;
    }
    urls[o.id] = url;
  }
  return urls;
}

Future<void> _saveSealedObject(
    http.Client client,
    Uri url,
    AtomicVaultObject object,
    Future<void> Function(AtomicVaultObject, Stream<List<int>>) save) async {
  var complete = false;
  Stream<List<int>> read() async* {
    // The bucket receives just the signed GET. The portal's session token,
    // cookie and origin must never be copied to the storage service.
    const timeout = Duration(seconds: 30);
    final abort = Completer<void>();
    final get = http.AbortableRequest('GET', url, abortTrigger: abort.future)
      ..followRedirects = false;
    late final int status;
    var received = 0;
    try {
      final response = await client.send(get).timeout(timeout);
      status = response.statusCode;
      if (status == 200) {
        await for (final chunk in response.stream.timeout(timeout)) {
          received += chunk.length;
          if (received > object.sizeBytes) break;
          yield chunk;
        }
      } else {
        await response.stream.listen(null).cancel();
      }
    } catch (error) {
      // A raw network error can include the signed URL.
      throw StateError(AtomicAccountClient.unreachable(error));
    } finally {
      abort.complete();
    }
    _checkVaultListing(status);
    if (status != 200) {
      throw StateError('Cloud Vault download failed ($status)');
    }
    if (received != object.sizeBytes) {
      throw StateError('The downloaded backup has an unexpected size.');
    }
    complete = true;
  }

  await save(object, read());
  if (!complete) throw StateError('The download did not finish.');
}
