/// What a server says about itself, and what a drive costs on it.
///
/// Plain HTTP against two endpoints every atomic-server has, so this works
/// against any node — self-hosted included — with no bridge call:
///
///   GET /server       → a `Server` resource (JSON-AD). Public.
///   GET /drive-usage  → a drive's resource count + bytes. Signed; the server
///                       checks read access to the drive.
library;

import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show DriveUsage, ServerInfo;
import 'package:http/http.dart' as http;

import 'atomic_auth.dart';

export 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show DriveUsage, ServerInfo, ServerProps, formatBytes;

/// Asks `serverUrl` what it is. Returns [ServerInfo.unknown] when the node is
/// unreachable, or too old to describe itself.
Future<ServerInfo> fetchServerInfo(String serverUrl,
    {http.Client? client}) async {
  if (serverUrl.isEmpty) {
    return ServerInfo.unknown;
  }

  final http.Client httpClient = client ?? http.Client();

  try {
    final response = await httpClient.get(
      Uri.parse('$serverUrl/server'),
      headers: const {'Accept': 'application/ad+json'},
    );

    if (response.statusCode != 200) {
      return ServerInfo.unknown;
    }

    return ServerInfo.fromJsonAd(
      jsonDecode(response.body) as Map<String, dynamic>,
    );
  } catch (_) {
    return ServerInfo.unknown;
  } finally {
    if (client == null) httpClient.close();
  }
}

/// What `driveSubject` stores on `serverUrl`. Null when the node is
/// unreachable, the agent may not read the drive, or the drive is not there.
Future<DriveUsage?> fetchDriveUsage(
  String serverUrl,
  String driveSubject,
  AtomicAgent agent, {
  http.Client? client,
}) async {
  if (serverUrl.isEmpty || driveSubject.isEmpty) {
    return null;
  }

  final url = Uri.parse('$serverUrl/drive-usage')
      .replace(queryParameters: {'subject': driveSubject});
  final http.Client httpClient = client ?? http.Client();

  try {
    // Sign the URL being fetched, query string and all — the server rebuilds
    // the signed message from the request it received.
    final response = await httpClient.get(
      url,
      headers: {
        ...signedHeaders(url.toString(), agent),
        'Accept': 'application/json',
      },
    );

    if (response.statusCode != 200) {
      return null;
    }

    final json = jsonDecode(response.body) as Map<String, dynamic>;
    final name = json['name'];

    return DriveUsage(
      driveName: name is String && name.isNotEmpty ? name : null,
      resourceCount: (json['resourceCount'] as num?)?.toInt() ?? 0,
      blobBytes: (json['blobBytes'] as num?)?.toInt() ?? 0,
      loroBytes: (json['loroBytes'] as num?)?.toInt() ?? 0,
    );
  } catch (_) {
    return null;
  } finally {
    if (client == null) httpClient.close();
  }
}
