part of 'client.dart';

/// Why a Cloud Vault request did not do what was asked; the part a caller
/// decides on.
enum AtomicVaultFailure {
  /// No account session, or the portal no longer accepts it. Sign in again.
  signedOut,

  /// The account's vault has no room. Retrying does not help.
  full,

  /// An object is larger than the vault takes. Retrying does not help.
  tooLarge,

  /// The number was taken by another device in the meantime.
  taken,

  /// The portal or the storage did not answer, or not in time.
  unreachable,

  /// Anything else the portal refused, with its own words.
  refused,
}

class AtomicVaultException implements Exception {
  const AtomicVaultException(this.failure, this.message);
  final AtomicVaultFailure failure;

  /// Fit to show. Never contains a signed URL or a credential.
  final String message;

  @override
  String toString() => message;
}

/// A drive's vault as the portal lists it.
class AtomicVaultEnrollment {
  const AtomicVaultEnrollment({
    required this.drive,
    required this.pseudonym,
    required this.status,
    this.agent,
    this.keyEpoch = 1,
    this.usedBytes = 0,
    this.quotaBytes = 0,
    this.lastBackupAt,
  });

  factory AtomicVaultEnrollment.fromJson(Map<String, dynamic> json) {
    final at = (json['last_backup_at'] as num?)?.toInt();
    return AtomicVaultEnrollment(
      drive: json['drive_subject'] as String,
      pseudonym: _vaultPseudonym(json['drive_pseudonym']),
      status: json['status'] as String,
      agent: json['agent_subject'] as String?,
      keyEpoch: (json['key_epoch'] as num?)?.toInt() ?? 1,
      usedBytes: (json['used_bytes'] as num?)?.toInt() ?? 0,
      quotaBytes: (json['quota_bytes'] as num?)?.toInt() ?? 0,
      lastBackupAt: at == null
          ? null
          : DateTime.fromMillisecondsSinceEpoch(at * 1000, isUtc: true),
    );
  }

  /// The drive's subject.
  final String drive;

  /// What the portal calls the drive in storage and in request paths.
  final String pseudonym;

  /// `active`, `suspended` or `disabled`.
  final String status;
  final String? agent;
  final int keyEpoch;
  final int usedBytes;

  /// 0 when the plan's own limit applies.
  final int quotaBytes;
  final DateTime? lastBackupAt;

  bool get writable => status == 'active';

  /// A suspended vault still serves restores during its grace period.
  bool get readable => status == 'active' || status == 'suspended';
}

/// What a vault holds (`GET state`).
class AtomicVaultState {
  const AtomicVaultState({
    required this.enrollment,
    this.lanes = const {},
    this.newestCheckpoint = 0,
    this.unsuperseded = const [],
    this.confirmedObjects = 0,
    this.maxObjectParts = 0,
  });

  factory AtomicVaultState.fromJson(Map<String, dynamic> json) {
    var newest = 0;
    for (final c in json['checkpoints'] as List? ?? const []) {
      newest = math.max(newest, ((c as Map)['checkpoint_n'] as num).toInt());
    }
    return AtomicVaultState(
      enrollment: AtomicVaultEnrollment.fromJson(
        Map<String, dynamic>.from(json['enrollment'] as Map),
      ),
      lanes: {
        for (final e in (json['lanes'] as Map? ?? const {}).entries)
          e.key as String: (e.value as num).toInt(),
      },
      newestCheckpoint: newest,
      unsuperseded: [
        for (final n in json['unsuperseded_checkpoints'] as List? ?? const [])
          (n as num).toInt(),
      ],
      confirmedObjects: (json['confirmed_objects'] as num?)?.toInt() ?? 0,
      maxObjectParts: (json['max_object_parts'] as num?)?.toInt() ?? 0,
    );
  }

  final AtomicVaultEnrollment enrollment;

  /// Device lane to its newest segment.
  final Map<String, int> lanes;

  /// 0 when there is none.
  final int newestCheckpoint;
  final List<int> unsuperseded;
  final int confirmedObjects;

  /// 0 when the portal takes no objects in parts.
  final int maxObjectParts;
}

/// One stored object, sealed.
class AtomicVaultObject {
  const AtomicVaultObject({
    required this.id,
    required this.key,
    required this.kind,
  });

  factory AtomicVaultObject.fromJson(Map<String, dynamic> json) =>
      AtomicVaultObject(
        id: json['object_id'] as String,
        key: json['object_key'] as String,
        kind: json['kind'] as String,
      );

  final String id, key, kind;

  /// A chunk of a file, as opposed to the drive's history.
  bool get isFile => kind == 'blob';
}

/// An object to store: where it belongs, and where the portal must put it.
class AtomicVaultUpload {
  const AtomicVaultUpload._(this.key, this.size, this._request, this._hash);

  /// One object of a sealed pass. [chunk] numbers a part; [parts] is on the
  /// head of an object in parts.
  factory AtomicVaultUpload.pass({
    required String key,
    required int size,
    required int keyEpoch,
    required String lane,
    required int segment,
    int? checkpoint,
    int? chunk,
    int? parts,
  }) =>
      AtomicVaultUpload._(
          key,
          size,
          {
            'kind': checkpoint == null
                ? 'pack'
                : chunk == null
                    ? 'checkpoint'
                    : 'checkpoint_image',
            'size_bytes': size,
            'key_epoch': keyEpoch,
            if (checkpoint == null) ...{
              'lane_device_pubkey': lane,
              'segment': segment,
            } else
              'checkpoint_n': checkpoint,
            if (chunk != null) 'chunk_index': chunk,
            if (parts != null) 'part_count': parts,
          },
          null);

  /// Chunk [chunk] of the file the vault calls [blobId].
  factory AtomicVaultUpload.file({
    required String pseudonym,
    required String blobId,
    required int chunk,
    required int size,
    required int keyEpoch,
  }) =>
      AtomicVaultUpload._(
        'vault/$pseudonym/blobs/$blobId/${'$chunk'.padLeft(6, '0')}',
        size,
        {
          'kind': 'blob',
          'size_bytes': size,
          'key_epoch': keyEpoch,
          'content_hash': blobId,
          'chunk_index': chunk,
        },
        blobId,
      );

  final String key;
  final int size;
  final Map<String, Object> _request;
  final String? _hash;
}

/// Where the portal says an [AtomicVaultUpload] goes.
class AtomicVaultSlot {
  AtomicVaultSlot._(
    this.upload,
    this._id,
    this._url,
    this._headers, {
    required this.alreadyStored,
  });
  final AtomicVaultUpload upload;
  final String _id;
  final Uri? _url;
  final Map<String, String> _headers;

  /// The vault holds an object under this key. It need not be this one.
  final bool alreadyStored;

  String get objectId => _id;
}

String _vaultPseudonym(Object? value) {
  if (value is! String || !RegExp(r'^[0-9a-f]{64}$').hasMatch(value)) {
    throw const FormatException('Invalid Cloud Vault drive');
  }
  return value;
}

/// The portal's Cloud Vault (`/api/cloud-vault`), for [account]'s session: the
/// network half of a backup. It moves sealed objects and wrapped keys; it never
/// sees a drive key or plaintext. Mirrors `helpers/managed/vault.ts` of the web
/// app. Every method throws [AtomicVaultException].
class AtomicVaultClient {
  AtomicVaultClient(this.account, {this.silence = const Duration(minutes: 1)});
  final AtomicAccountClient account;

  /// How long a download may bring nothing. Not how long it may take: that
  /// depends on its size and the connection.
  final Duration silence;

  /// The most objects one request may name.
  static const maxBatch = 64;

  static const _timeout = Duration(seconds: 30);

  /// What storage gets for [bytes]: a minute, and more at 64 KB a second.
  static Duration transferTimeout(int bytes) =>
      Duration(milliseconds: 60000 + bytes ~/ 64);

  Future<http.Response> _send(
    String method,
    String path, [
    Map<String, dynamic>? body,
  ]) async {
    if (!account.linked) {
      throw const AtomicVaultException(
        AtomicVaultFailure.signedOut,
        AtomicAccountClient.sessionExpired,
      );
    }
    final http.Response response;
    try {
      response = await account._request(
        method,
        'cloud-vault/$path',
        body: body,
        timeout: _timeout,
      );
    } on StateError catch (e) {
      throw AtomicVaultException(AtomicVaultFailure.unreachable, e.message);
    }
    final status = response.statusCode;
    if (status == 401) {
      throw const AtomicVaultException(
        AtomicVaultFailure.signedOut,
        AtomicAccountClient.sessionExpired,
      );
    }
    if (status >= 200 && status < 300) return response;
    String? said;
    try {
      said = account._errorOf(response);
    } on FormatException {
      // An error page of a proxy.
    }
    final failure = status == 409
        ? AtomicVaultFailure.taken
        : RegExp('quota exceeded', caseSensitive: false).hasMatch(said ?? '')
            ? AtomicVaultFailure.full
            : (said ?? '').contains('per-object limit of')
                ? AtomicVaultFailure.tooLarge
                : status == 429 || status >= 500 && said == null
                    ? AtomicVaultFailure.unreachable
                    : AtomicVaultFailure.refused;
    throw AtomicVaultException(
      failure,
      said ?? 'Cloud Vault request failed ($status)',
    );
  }

  Future<T> _read<T>(
    String method,
    String path,
    T Function(dynamic json) read, [
    Map<String, dynamic>? body,
  ]) async {
    final response = await _send(method, path, body);
    try {
      return read(jsonDecode(response.body));
    } catch (_) {
      // A portal without Cloud Vault answers with its web page, and a 200.
      throw const AtomicVaultException(
        AtomicVaultFailure.refused,
        'Cloud Vault is not available on this account',
      );
    }
  }

  static List<Map<String, dynamic>> _maps(dynamic list) => [
        for (final m in list as List) Map<String, dynamic>.from(m as Map),
      ];

  /// The account's vaults. One that was switched off is not among them.
  Future<List<AtomicVaultEnrollment>> vaults() => _read(
        'GET',
        'drives',
        (json) => _maps(json).map(AtomicVaultEnrollment.fromJson).toList(),
      );

  /// Whether this account may back [drive] up.
  Future<bool> canEnroll(String drive) => _read(
        'POST',
        'eligibility',
        (json) => (json as Map)['can_enroll'] as bool,
        {'drive_subject': drive},
      );

  /// Turn the backup of [drive] on, or get the vault it has. Also switches one
  /// on again that was switched off, so ask the person first in that case.
  /// [name] and [emoji] are shown on the account's pages, unencrypted.
  Future<AtomicVaultEnrollment> enroll(
    String drive,
    String agent, {
    String? name,
    String? emoji,
  }) =>
      _read(
        'POST',
        'enroll',
        (json) => AtomicVaultEnrollment.fromJson(
          Map<String, dynamic>.from((json as Map)['enrollment'] as Map),
        ),
        {
          'drive_subject': drive,
          'agent_subject': agent,
          if (name != null && name.isNotEmpty)
            'drive_name': String.fromCharCodes(name.runes.take(256)),
          if (emoji != null && emoji.runes.length <= 32) 'drive_emoji': emoji,
        },
      );

  /// The wrapped drive key, or null when none was stored yet. A stored key
  /// that cannot be read is an error, never "none": a second key would make
  /// what is there unreadable.
  Future<({String envelope, int epoch})?> key(String pseudonym) async {
    final response = await _send('GET', '${_vaultPseudonym(pseudonym)}/key');
    if (response.statusCode == 204) return null;
    try {
      final json = jsonDecode(response.body) as Map;
      final envelope = json['envelope'] as String;
      if (envelope.isNotEmpty) {
        return (
          envelope: envelope,
          epoch: (json['key_epoch'] as num?)?.toInt() ?? 1,
        );
      }
    } catch (_) {
      // Reported below.
    }
    throw const AtomicVaultException(
      AtomicVaultFailure.refused,
      'The stored vault key is malformed',
    );
  }

  /// Store the first wrapped key of a vault, and return the one it holds
  /// after that: another device may have been first, and then its key counts.
  Future<({String envelope, int epoch})> putFirstKey(
    String pseudonym,
    String envelope,
  ) async {
    AtomicVaultException? refused;
    try {
      await _send('PUT', '${_vaultPseudonym(pseudonym)}/key', {
        'envelope': envelope,
        'replace': false,
      });
    } on AtomicVaultException catch (e) {
      if (e.failure == AtomicVaultFailure.signedOut) rethrow;
      refused = e;
    }
    final stored = await key(pseudonym);
    if (stored != null) return stored;
    throw refused ??
        const AtomicVaultException(
          AtomicVaultFailure.refused,
          'The vault key was not stored',
        );
  }

  Future<AtomicVaultState> state(String pseudonym) => _read(
        'GET',
        '${_vaultPseudonym(pseudonym)}/state',
        (json) =>
            AtomicVaultState.fromJson(Map<String, dynamic>.from(json as Map)),
      );

  Future<List<AtomicVaultObject>> objects(String pseudonym) => _read(
        'GET',
        '${_vaultPseudonym(pseudonym)}/objects',
        (json) => _maps(json is Map ? json['objects'] : json)
            .map(AtomicVaultObject.fromJson)
            .toList(),
      );

  /// Ask where [uploads] (at most [maxBatch]) go. The portal decides; an
  /// answer that differs from the key the object was sealed for is refused.
  Future<List<AtomicVaultSlot>> reserve(
    String pseudonym,
    List<AtomicVaultUpload> uploads,
  ) async {
    final slots = await _read(
      'POST',
      '${_vaultPseudonym(pseudonym)}/upload-urls',
      (json) => _maps((json as Map)['uploads']),
      {
        'objects': [for (final u in uploads) u._request],
      },
    );
    final byKey = {for (final s in slots) s['object_key']: s};
    return [
      for (final u in uploads)
        () {
          final slot = byKey[u.key];
          final stored = slot?['already_stored'] == true;
          final url = stored ? null : _storageUrl(slot?['url']);
          if (slot == null || slot['object_id'] is! String) {
            throw const AtomicVaultException(
              AtomicVaultFailure.refused,
              'Cloud Vault gave no place for a part of this backup',
            );
          }
          return AtomicVaultSlot._(
              u,
              slot['object_id'] as String,
              url,
              {
                for (final h in slot['headers'] as List? ?? const [])
                  // The client sets the length itself.
                  if ('${(h as List)[0]}'.toLowerCase() != 'content-length')
                    '${h[0]}': '${h[1]}',
              },
              alreadyStored: stored);
        }(),
    ];
  }

  /// A signed URL the portal issued. It names storage, not the portal, and it
  /// is a credential: it is never put in an error.
  static Uri _storageUrl(Object? value) {
    final url = value is String ? Uri.tryParse(value) : null;
    if (url == null || !url.isScheme('https') || url.host.isEmpty) {
      throw const AtomicVaultException(
        AtomicVaultFailure.refused,
        'Cloud Vault answered with an invalid address',
      );
    }
    return url;
  }

  /// Storage requests carry no portal credentials and follow no redirect.
  /// Without a [timeout] the answer may take as long as it keeps coming.
  Future<http.Response> _storage(
    String method,
    Uri url,
    Duration? timeout, {
    Map<String, String> headers = const {},
    Uint8List? bytes,
  }) async {
    // Whole sentences, so that they can be translated (`errorTexts`).
    final failed = method == 'PUT'
        ? 'Uploading the backup failed'
        : 'Downloading the backup failed';
    final request = http.Request(method, url)
      ..followRedirects = false
      ..headers.addAll(headers);
    if (bytes != null) request.bodyBytes = bytes;
    final http.Response response;
    try {
      if (timeout == null) {
        final answer = await account._http.send(request).timeout(silence);
        // Ends the connection too when it goes quiet.
        response = http.Response.bytes(
          await http.ByteStream(answer.stream.timeout(silence)).toBytes(),
          answer.statusCode,
        );
      } else {
        response = await (() async => http.Response.fromStream(
                  await account._http.send(request),
                ))()
            .timeout(timeout);
      }
    } catch (e) {
      // The exception's text can carry the signed URL.
      throw AtomicVaultException(
        AtomicVaultFailure.unreachable,
        e is TimeoutException
            ? (method == 'PUT'
                ? 'Uploading the backup took too long'
                : 'Downloading the backup took too long')
            : '$failed (${e.runtimeType})',
      );
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw AtomicVaultException(
        AtomicVaultFailure.unreachable,
        '$failed (${response.statusCode})',
      );
    }
    return response;
  }

  /// Send the sealed [bytes] of one object to its slot.
  Future<void> put(AtomicVaultSlot slot, Uint8List bytes) async {
    final url = slot._url;
    if (url == null || bytes.length != slot.upload.size) {
      throw const AtomicVaultException(
        AtomicVaultFailure.refused,
        'This part of the backup does not fit its place',
      );
    }
    await _storage(
      'PUT',
      url,
      transferTimeout(bytes.length),
      headers: slot._headers,
      bytes: bytes,
    );
  }

  /// Tell the portal the objects are there, in the order given. It checks.
  Future<void> confirm(String pseudonym, List<AtomicVaultSlot> slots) =>
      _send('POST', '${_vaultPseudonym(pseudonym)}/confirm-upload', {
        'confirmations': [
          for (final s in slots)
            {
              'object_id': s._id,
              'size_bytes': s.upload.size,
              if (s.upload._hash != null) 'content_hash': s.upload._hash,
            },
        ],
      });

  /// Make a confirmed checkpoint the one restores start from.
  /// [AtomicVaultFailure.taken] when another device has that number.
  Future<void> publishCheckpoint(
    String pseudonym,
    AtomicVaultSlot slot, {
    required int number,
    required Map<String, int> coverage,
    required List<int> contains,
  }) =>
      _send('POST', '${_vaultPseudonym(pseudonym)}/checkpoint', {
        'checkpoint_n': number,
        'coverage': coverage,
        'contains': contains,
        'checkpoint_object_id': slot._id,
      });

  /// How many pieces of a drive's history are on their way at once. They are
  /// mostly small, so that the time goes to waiting for each answer.
  static const _atOnce = 8;

  /// Download [objects] and hand them to [receive], one after the other and in
  /// this order.
  Future<void> download(
    String pseudonym,
    List<AtomicVaultObject> objects,
    Future<void> Function(AtomicVaultObject object, Uint8List sealed) receive, {
    void Function(int done, int total)? onProgress,
  }) async {
    for (var i = 0; i < objects.length; i += maxBatch) {
      final batch = objects.skip(i).take(maxBatch).toList();
      final answer = await _read(
        'POST',
        '${_vaultPseudonym(pseudonym)}/download-urls',
        (json) => _maps((json as Map)['downloads']),
        {
          'object_ids': [for (final o in batch) o.id],
        },
      );
      final urls = {for (final d in answer) d['object_key']: d['url']};
      final coming = <Future<http.Response>>[];
      for (final (n, object) in batch.indexed) {
        // Chunks of files are large: one at a time.
        final until = object.isFile ? n + 1 : n + _atOnce;
        while (coming.length < batch.length && coming.length < until) {
          coming.add(
            _storage(
              'GET',
              _storageUrl(urls[batch[coming.length].key]),
              null,
              // Told when it is its turn.
            )..ignore(),
          );
        }
        final response = await coming[n];
        await receive(object, response.bodyBytes);
        onProgress?.call(i + n + 1, objects.length);
        // Not kept until the end of the batch.
        coming[n] = Future.value(http.Response('', 200));
      }
    }
  }

  /// The agents this account is known to belong to: the identity it keeps a
  /// recovery backup of, else the one it was made with (which proved itself to
  /// the account service), else those of its hosted drives. Empty when the
  /// account names none. The same evidence the web app goes by
  /// (`evaluateIdentityReconciliation`).
  Future<List<String>> accountAgents() async {
    try {
      final recovery = await account._request('GET', 'recovery-secret');
      if (recovery.statusCode == 401) {
        throw const AtomicVaultException(
          AtomicVaultFailure.signedOut,
          AtomicAccountClient.sessionExpired,
        );
      }
      if (recovery.statusCode == 200) {
        final agent = account._object(recovery)['agent_subject'];
        if (agent is String && agent.isNotEmpty) return [agent];
      } else if (recovery.statusCode != 204 && recovery.statusCode != 404) {
        throw AtomicVaultException(
          AtomicVaultFailure.unreachable,
          recovery.statusCode == 429
              ? 'atomic.place limits how often an account is checked. It '
                  'allows it again within an hour'
              : 'The account could not be checked',
        );
      }
      final me = await account._request('GET', 'me');
      if (me.statusCode == 200) {
        final linked = account._object(me)['linked_agent'];
        if (linked is String && linked.isNotEmpty) return [linked];
      }
      return [
        for (final e in await account.enrollments())
          if (e['status'] != 'Disabled' && e['agent_subject'] is String)
            e['agent_subject'] as String,
      ];
    } on AtomicVaultException {
      rethrow;
    } on StateError catch (e) {
      throw AtomicVaultException(
        e.message == AtomicAccountClient.sessionExpired
            ? AtomicVaultFailure.signedOut
            : AtomicVaultFailure.unreachable,
        e.message,
      );
    } on FormatException {
      throw const AtomicVaultException(
        AtomicVaultFailure.unreachable,
        'The account could not be checked',
      );
    }
  }

  /// Subjects of the drives the account's Cloud Server hosts.
  Future<List<String>> hostedDrives() async {
    try {
      return [
        for (final e in await account.enrollments())
          if ((e['status'] == 'Active' || e['status'] == 'Error') &&
              e['resource_count'] != 0 &&
              e['http_origin'] is String &&
              e['drive_subject'] is String)
            e['drive_subject'] as String,
      ];
    } on StateError catch (e) {
      throw AtomicVaultException(
        e.message == AtomicAccountClient.sessionExpired
            ? AtomicVaultFailure.signedOut
            : AtomicVaultFailure.unreachable,
        e.message,
      );
    } on FormatException {
      throw const AtomicVaultException(
        AtomicVaultFailure.unreachable,
        'The account could not be checked',
      );
    }
  }
}
