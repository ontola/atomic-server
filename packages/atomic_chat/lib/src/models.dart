import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show listEquals;

import 'chat_parts.dart';
import 'chat_window.dart';

/// An AI chat of the active drive; `lastActivity` is unix ms, 0 when empty.
/// `emoji` is the chat's own (the web app picks one when it names the chat).
typedef ChatSummary = ({
  String subject,
  String name,
  int lastActivity,
  String? emoji
});

/// One message of a chat: the text parts of an entry, `role` user or assistant.
typedef ChatMessage = ({String id, String role, String text, int createdAt});

/// One message of a conversation (a DM or group chat): who wrote it, and its
/// text once opened (null when this device cannot decrypt it). `blocked`: by
/// someone this person blocked, shown only when asked.
typedef ConversationMessage = ({
  String id,
  String author,
  String authorName,
  bool mine,
  String? text,
  // [text] with each mention as `@Name`: what the screen shows.
  String? shown,
  int createdAt,
  bool blocked
});

/// What a line of a meeting or chat room is: a message from someone, or a
/// system line of a meeting ("Joep is viewing Roadmap", "Started the meeting").
enum ChatRoomKind { text, event }

/// One line of a meeting or chat room (`atomic_lib::host::chat_rooms`): a
/// message with its author, or an event line. `authorName` is '' until the
/// name is known. An event that follows someone to a resource has `about` (that
/// resource) and `aboutTitle`.
typedef ChatRoomMessage = ({
  String id,
  ChatRoomKind kind,
  String author,
  String authorName,
  bool mine,
  String text,
  // [text] with each mention as `@Name`: what the screen shows.
  String shown,
  int createdAt,
  String? about,
  String aboutTitle,
  bool blocked
});

/// A row of the Messages list: the conversation and the text of its newest
/// message ('' when there is none or it cannot be read). `resource.openedAt`
/// is the time of that message in ms (0 when none).
typedef ConversationRow = ({RecentResource resource, String lastMessage});

/// What a list shows of a task: whether it is done (a routine: for this
/// period), its open due day (`2026-12-24`), how far a routine is (`1/2`) and
/// the names of its assignees; '' for what it has not.
typedef TaskInfo = ({bool done, String due, String progress, String assignees});

/// Someone this person blocked. `picture` is null when this device does not
/// hold their profile.
typedef BlockedPerson = ({
  String subject,
  String name,
  int blockedAt,
  ResourcePicture? picture
});

/// The picture a row shows for what it lists, besides its emoji: a File
/// (`file`, whose bytes this device may hold) and/or a URL a server serves.
/// `person` marks an agent's picture (round, with the initial of `name` as
/// fallback); `group` a conversation with several others (no picture). For a
/// task, [task] is what its row shows (a circle instead of the picture, and
/// its details); [parentName] is where it is ('' straight in the drive), also
/// given for a resource whose class has no name on this device.
class ResourcePicture {
  final String? file;
  final String? url;
  final String? name;
  final String? emoji;
  final bool person;
  final bool group;
  final TaskInfo? task;
  final String parentName;

  const ResourcePicture(
      {this.file,
      this.url,
      this.name,
      this.emoji,
      this.person = false,
      this.group = false,
      this.task,
      this.parentName = ''});

  /// Null when [e] (a row's JSON object) says none of this.
  static ResourcePicture? fromJson(Object? e, {bool person = false}) {
    if (e is! Map) return null;
    String? s(String k) {
      final v = e[k];
      return v is String && v.trim().isNotEmpty ? v.trim() : null;
    }

    final p = ResourcePicture(
        file: s('icon_file'),
        url: s('image_url'),
        name: s('name'),
        emoji: s('emoji'),
        person: person,
        task: _task(e['task']),
        parentName: s('parent_name') ?? '');
    return p.hasImage || person || p.task != null || p.parentName.isNotEmpty
        ? p
        : null;
  }

  static TaskInfo? _task(Object? e) {
    if (e is! Map) return null;
    return (
      done: e['done'] == true,
      due: e['due'] as String? ?? '',
      progress: e['progress'] as String? ?? '',
      assignees: (e['assignees'] as List? ?? const []).join(', '),
    );
  }

  bool get hasImage => file != null || url != null;

  @override
  bool operator ==(Object other) =>
      other is ResourcePicture &&
      other.file == file &&
      other.url == url &&
      other.name == name &&
      other.emoji == emoji &&
      other.person == person &&
      other.group == group &&
      other.task == task &&
      other.parentName == parentName;

  @override
  int get hashCode => Object.hash(
      file, url, name, emoji, person, group, task, parentName);
}

typedef SearchHit = ({
  String subject,
  String title,
  String className,
  // The subject of the resource's class ('' when unknown); what picks a native view.
  String classUrl,
  // The drive the hit lives in; '' when unknown.
  String drive,
  double score,
  // The resource's own icon (an emoji); null when it has none.
  String? emoji,
  // The resource's own picture (its `icon` File); null when it has none.
  ResourcePicture? picture
});

/// A Notification of the Inbox in the private drive (as the web app records
/// it): `title` the one-line summary, `body` a short excerpt, `about` what to
/// open ('' when unknown), `occurredAt` in unix ms, `read` once seen.
typedef NotificationItem = ({
  String subject,
  String title,
  String body,
  String about,
  String kind,
  int occurredAt,
  bool read,
  // The comment on `about` this is for; null when it is for something else.
  String? comment,
  // Who did it (their picture and name); null when unknown to this device.
  ResourcePicture? actor
});

/// One of My tasks: something assigned to the person (a table row, a
/// document, a message), as the web app's My tasks lists it. `status` is the
/// `task/v1` tag's subject ('' without one), `due` a `YYYY-MM-DD` date ('' when
/// none), `open` what a tap shows (a message opens its chat or what it
/// comments on), `parentName` the table or folder it is in ('' when straight
/// in the drive).
typedef Subtask = ({String subject, String title, bool done});

typedef TaskItem = ({
  String subject,
  String title,
  String className,
  String classUrl,
  String status,
  String due,
  String progress,

  /// Whether it repeats: there is no due date to move, only a period to skip.
  bool repeat,
  int createdAt,
  String open,
  String drive,
  String driveName,
  String parentName,
  String? emoji,
  ResourcePicture? picture,
  List<Subtask> subtasks,

  /// The practice step this row is for (`profile`, `table`, ...); null for
  /// any other task.
  String? onboarding,
});

/// The person's newest work interval in their Task time table: which task,
/// since when (ms), and until when once it is paused. [drive] is the one the
/// task is in, '' when that is not known. [done] is whether the task has been
/// completed since.
typedef TaskTimer = ({
  String task,
  String title,
  String drive,
  int startedAt,
  int? endedAt,
  bool paused,
  bool done,
});

typedef DriveInfo = ({
  String subject,
  String name,
  String? emoji,
  ResourcePicture? picture
});

/// One child of a drive or folder, as the web sidebar lists it. `expandable`
/// is false for what shows its children in a page of its own (tables, chat
/// rooms, meetings, AI chats, ontologies, forms).
typedef DriveChild = ({
  String subject,
  String title,
  String className,
  String classUrl,
  bool expandable,
  String? emoji,
  ResourcePicture? picture
});

/// The children of a drive or folder in the web sidebar's order, and how many
/// there are (more than listed when `total > children.length`).
class DriveChildren {
  final List<DriveChild> children;
  final int total;
  DriveChildren(this.children, [int? total]) : total = total ?? children.length;
  const DriveChildren.empty()
      : children = const [],
        total = 0;
}

typedef RecentResource = ({
  String subject,
  String title,
  String className,
  String classUrl,
  int openedAt,
  // The resource's own icon (an emoji); null when it has none.
  String? emoji,
  // The resource's own picture (its `icon` File); null when it has none. A
  // DM's is the other member's, a group's is marked `group`.
  ResourcePicture? picture
});

/// One change in the activity feed: something another member did (the
/// person's own changes are not activity; they show in Recents).
class ActivityEntry {
  final String subject;
  final String drive;

  /// `created`, `changed` or `deleted`.
  final String kind;

  /// Unix ms.
  final int at;

  /// Display name of the member that did it: their name, or the start of
  /// their key (`a3f9…`) while it is not known; null only from an older host.
  final String? actor;
  final String name;
  final String className;

  /// The subject of the resource's class ('' when unknown).
  final String classUrl;

  /// The resource's own picture and emoji; null when it has none.
  final ResourcePicture? picture;

  /// The member's picture (a person); null when none is known.
  final ResourcePicture? actorPicture;

  /// The drive's name and picture, so a feed across drives says which.
  final String? driveName;
  final ResourcePicture? drivePicture;

  const ActivityEntry({
    required this.subject,
    required this.drive,
    required this.kind,
    required this.at,
    this.actor,
    required this.name,
    required this.className,
    this.classUrl = '',
    this.picture,
    this.actorPicture,
    this.driveName,
    this.drivePicture,
  });

  /// An entry whose pictures are the host's `pictures` JSON (`{emoji?,
  /// icon_file?, image_url?, actor: {...}, drive: {name?, ...}}`).
  factory ActivityEntry.withPictures({
    required String subject,
    required String drive,
    required String kind,
    required int at,
    String? actor,
    required String name,
    required String className,
    String classUrl = '',
    required String pictures,
  }) {
    Object? json;
    try {
      json = jsonDecode(pictures);
    } catch (_) {}
    final map = json is Map ? json : const <String, Object?>{};
    final driveJson = map['drive'];
    final driveName = driveJson is Map && driveJson['name'] is String
        ? (driveJson['name'] as String).trim()
        : '';
    return ActivityEntry(
      subject: subject,
      drive: drive,
      kind: kind,
      at: at,
      actor: actor,
      name: name,
      className: className,
      classUrl: classUrl,
      picture: ResourcePicture.fromJson(map),
      actorPicture: ResourcePicture.fromJson(
          (map['actor'] is Map
              ? {...map['actor'] as Map, 'name': actor}
              : null),
          person: true),
      driveName: driveName.isEmpty ? null : driveName,
      drivePicture: ResourcePicture.fromJson(driveJson),
    );
  }

  @override
  int get hashCode => Object.hash(subject, drive, kind, at, actor, name,
      className, classUrl, picture, actorPicture, driveName, drivePicture);

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is ActivityEntry &&
          subject == other.subject &&
          drive == other.drive &&
          kind == other.kind &&
          at == other.at &&
          actor == other.actor &&
          name == other.name &&
          className == other.className &&
          classUrl == other.classUrl &&
          picture == other.picture &&
          actorPicture == other.actorPicture &&
          driveName == other.driveName &&
          drivePicture == other.drivePicture;
}

/// The identifier without its scheme: `did:ad:X` and `atomic:X` are one drive.
String driveKey(String subject) =>
    subject.replaceFirst(RegExp(r'^(did:ad:|atomic:)'), '').split('?').first;

/// The drives worth showing: each drive once (the personal drive is listed
/// under both spellings), and only those that are on this device with a name
/// — a drive the personal drive lists but this device has not received has
/// nothing to show yet. The [active] drive stays whatever its state.
List<DriveInfo> visibleDrives(List<DriveInfo> all, {String? active}) {
  final seen = <String>{};
  final out = <DriveInfo>[];
  for (final d in all) {
    final key = driveKey(d.subject);
    if (!seen.add(key)) continue;
    if (d.name.isEmpty && (active == null || driveKey(active) != key)) {
      continue;
    }
    out.add(d);
  }
  return out;
}

/// The JSON the host's store answers with (`atomic_lib::host`), read into the
/// types above. A host whose store speaks this JSON can use these directly.
abstract final class AssistantJson {
  /// A window `{<field>: [...], older, newest, more}` from the host, its
  /// items read with [parse] (one of the list parsers below).
  static ChatPage<T> parsePage<T>(
      String json, String field, List<T> Function(String) parse) {
    final m = jsonDecode(json) as Map;
    return ChatPage<T>(parse(jsonEncode(m[field] ?? const [])),
        older: m['older'] as String?,
        newest: m['newest'] as String?,
        more: m['more'] == true);
  }

  static String? _emoji(Map e) {
    final v = e['emoji'];
    return v is String && v.isNotEmpty ? v : null;
  }

  /// A row's picture: its DM peer's (round), a group's marker, else its own.
  static ResourcePicture? _picture(Map e) {
    if (e['group'] == true) return const ResourcePicture(group: true);
    if (e['peer'] is Map) {
      return ResourcePicture.fromJson(e['peer'], person: true);
    }
    return ResourcePicture.fromJson(e);
  }

  /// `[{subject, name, emoji}]`, filtered by [visibleDrives].
  static List<DriveInfo> parseDrives(String json, {String? active}) =>
      visibleDrives([
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            name: e['name'] as String? ?? '',
            emoji: _emoji(e),
            picture: ResourcePicture.fromJson(e),
          ),
      ], active: active);

  static List<ConversationMessage> parseConversationMessages(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            id: e['id'] as String,
            author: e['author'] as String? ?? '',
            authorName: e['author_name'] as String? ?? '',
            mine: e['mine'] == true,
            text: e['text'] as String?,
            shown: (e['shown'] ?? e['text']) as String?,
            createdAt: (e['c'] as num?)?.toInt() ?? 0,
            blocked: e['blocked'] == true,
          ),
      ];

  static List<ChatRoomMessage> parseChatRoomMessages(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            id: e['id'] as String,
            kind: e['kind'] == 'event' ? ChatRoomKind.event : ChatRoomKind.text,
            author: e['author'] as String? ?? '',
            authorName: e['author_name'] as String? ?? '',
            mine: e['mine'] == true,
            text: e['text'] as String? ?? '',
            shown: (e['shown'] ?? e['text']) as String? ?? '',
            createdAt: (e['c'] as num?)?.toInt() ?? 0,
            about: e['about'] as String?,
            aboutTitle: e['about_title'] as String? ?? '',
            blocked: e['blocked'] == true,
          ),
      ];

  static List<BlockedPerson> parseBlockedPeople(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            name: e['name'] as String? ?? '',
            blockedAt: (e['blocked_at'] as num?)?.toInt() ?? 0,
            picture: ResourcePicture.fromJson(e['picture'], person: true),
          ),
      ];

  /// Conversation rows: resources with their `last_message`.
  static List<ConversationRow> parseConversations(String json) {
    final rows = jsonDecode(json) as List;
    final resources = parseRecentResources(json);
    return [
      for (var i = 0; i < rows.length; i++)
        (
          resource: resources[i],
          lastMessage: (rows[i]['last_message'] as String?) ?? '',
        ),
    ];
  }

  static List<NotificationItem> parseNotifications(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            title: e['title'] as String? ?? '',
            body: e['body'] as String? ?? '',
            about: e['about'] as String? ?? '',
            kind: e['kind'] as String? ?? '',
            occurredAt: (e['occurred_at'] as num?)?.toInt() ?? 0,
            read: e['read'] == true,
            comment: e['comment'] as String?,
            actor: ResourcePicture.fromJson(e['actor_picture'], person: true),
          ),
      ];

  static List<TaskItem> parseTasks(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            title: e['title'] as String? ?? '',
            className: e['class_name'] as String? ?? '',
            classUrl: e['class_url'] as String? ?? '',
            status: e['status'] as String? ?? '',
            due: e['due'] as String? ?? '',
            progress: e['progress'] as String? ?? '',
            repeat: e['repeat'] as bool? ?? false,
            createdAt: (e['created_at'] as num?)?.toInt() ?? 0,
            open: e['open'] as String? ?? '',
            drive: e['drive'] as String? ?? '',
            driveName: e['drive_name'] as String? ?? '',
            parentName: e['parent_name'] as String? ?? '',
            emoji: _emoji(e),
            picture: _picture(e),
            subtasks: [
              for (final s in e['subtasks'] as List? ?? const [])
                (
                  subject: s['subject'] as String,
                  title: s['title'] as String? ?? '',
                  done: s['done'] == true,
                ),
            ],
            onboarding: e['onboarding'] as String?,
          ),
      ];

  /// The timer, or null when there is none (`null`).
  static TaskTimer? parseTaskTimer(String? json) {
    final e = json == null || json.isEmpty ? null : jsonDecode(json);
    if (e is! Map) return null;
    final ended = (e['ended_at'] as num?)?.toInt();
    return (
      task: e['task'] as String,
      title: e['title'] as String? ?? '',
      drive: e['drive'] as String? ?? '',
      startedAt: (e['started_at'] as num?)?.toInt() ?? 0,
      endedAt: ended,
      paused: e['paused'] == true || ended != null,
      done: e['done'] == true,
    );
  }

  static Map<String, String> parseIcons(String json) => {
        for (final e in (jsonDecode(json) as Map).entries)
          if (e.value is String && (e.value as String).isNotEmpty)
            e.key as String: e.value as String,
      };

  static List<ChatSummary> parseChats(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            name: e['name'] as String? ?? '',
            lastActivity: (e['last_activity'] as num?)?.toInt() ?? 0,
            emoji: e['emoji'] as String?,
          ),
      ];

  /// Text parts only (tool calls, reasoning and files are left out); entries
  /// without text, and roles other than user and assistant, are skipped.
  static List<ChatMessage> parseChatMessages(String json) {
    final out = <ChatMessage>[];
    for (final e in jsonDecode(json) as List) {
      final role = e['role'] as String? ?? '';
      if (role != 'user' && role != 'assistant') continue;
      final text = [
        for (final p in (e['parts'] as List? ?? const []))
          if (p is Map && p['type'] == 'text') p['text'] as String? ?? '',
      ].join('\n\n').trim();
      if (text.isEmpty) continue;
      out.add((
        id: e['id'] as String,
        role: role,
        text: text,
        createdAt: (e['c'] as num?)?.toInt() ?? 0,
      ));
    }
    return out;
  }

  /// Every message of a chat with all its parts (text, files, tool calls,
  /// and the rest as is), user and assistant only; an entry without any
  /// part is skipped. `ctx` (resources attached as context) is read too.
  static List<ChatEntry> parseChatEntries(String json) {
    final out = <ChatEntry>[];
    for (final e in jsonDecode(json) as List) {
      final role = e['role'] as String? ?? '';
      if (role != 'user' && role != 'assistant') continue;
      final parts = [
        for (final p in (e['parts'] as List? ?? const []))
          if (p is Map) ChatPart.fromJson(Map<String, dynamic>.from(p)),
      ];
      if (parts.isEmpty) continue;
      out.add(ChatEntry(
        id: e['id'] as String,
        role: role,
        createdAt: (e['c'] as num?)?.toInt() ?? 0,
        parts: parts,
        context: _context(e['ctx']),
      ));
    }
    return out;
  }

  static List<ContextResource> _context(Object? raw) {
    Object? list = raw;
    if (raw is String && raw.isNotEmpty) {
      try {
        list = jsonDecode(raw);
      } catch (_) {
        return const [];
      }
    }
    if (list is! List) return const [];
    return [
      for (final c in list)
        if (c is Map &&
            c['type'] == 'atomic-resource' &&
            c['subject'] is String)
          (
            subject: c['subject'] as String,
            title: c['title'] as String? ?? '',
            className: c['class_name'] as String? ?? '',
            emoji: null,
          ),
    ];
  }

  /// `{total, children: [{subject, title, class_name, expandable, ...}]}`.
  static DriveChildren parseDriveChildren(String json) {
    final m = jsonDecode(json) as Map;
    final list = [
      for (final e in (m['children'] as List? ?? const []))
        (
          subject: e['subject'] as String,
          title: e['title'] as String? ?? '',
          className: e['class_name'] as String? ?? '',
          classUrl: e['class_url'] as String? ?? '',
          expandable: e['expandable'] != false,
          emoji: _emoji(e),
          picture: ResourcePicture.fromJson(e),
        ),
    ];
    return DriveChildren(list, (m['total'] as num?)?.toInt() ?? list.length);
  }

  static List<RecentResource> parseRecentResources(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            title: e['title'] as String? ?? '',
            className: e['class_name'] as String? ?? '',
            classUrl: e['class_url'] as String? ?? '',
            openedAt: (e['opened_at'] as num?)?.toInt() ?? 0,
            emoji: _emoji(e),
            picture: _picture(e),
          ),
      ];

  static List<SearchHit> parseHits(String json) => [
        for (final e in jsonDecode(json) as List)
          (
            subject: e['subject'] as String,
            title: e['title'] as String? ?? '',
            className: e['class_name'] as String? ?? '',
            classUrl: e['class_url'] as String? ?? '',
            drive: e['drive'] as String? ?? '',
            score: (e['score'] as num?)?.toDouble() ?? 0,
            emoji: _emoji(e),
            picture: ResourcePicture.fromJson(e),
          ),
      ];

  /// The body of a text chat entry, as `appendChatEntry` takes it.
  static String textParts(String text) => jsonEncode([
        {'type': 'text', 'text': text}
      ]);
}

/// Who the person is, for the bar's profile button: the name, picture and
/// emoji of this device's agent. Every part is optional.
class ProfileIdentity {
  final String? name;

  /// The agent's subject, to open its profile as a resource; null when
  /// unknown (the profile menu then has no "View profile").
  final String? subject;

  /// The picture's download URL.
  final String? imageUrl;

  /// The picture's bytes, when this device holds the profile's picture file.
  final Uint8List? imageBytes;
  final String? emoji;

  /// The profile has a picture this device could not show yet (the file or
  /// its bytes have not arrived): worth loading again soon.
  final bool pendingImage;

  const ProfileIdentity(
      {this.name,
      this.subject,
      this.imageUrl,
      this.imageBytes,
      this.emoji,
      this.pendingImage = false});

  @override
  bool operator ==(Object other) =>
      other is ProfileIdentity &&
      other.name == name &&
      other.subject == subject &&
      other.imageUrl == imageUrl &&
      other.pendingImage == pendingImage &&
      (identical(other.imageBytes, imageBytes) ||
          (other.imageBytes != null &&
              imageBytes != null &&
              listEquals(other.imageBytes, imageBytes))) &&
      other.emoji == emoji;

  @override
  int get hashCode =>
      Object.hash(name, imageUrl, imageBytes?.length, emoji, pendingImage);
}

/// One session of someone else announcing itself on a drive's presence
/// channel, as the web app's `PresenceEntry` (`browser/lib/src/presence.ts`)
/// plus the id of the session. One agent can have several (a browser tab, the
/// app).
class PresenceItem {
  /// The browsing session (a tab, the app); unique per agent and device.
  final String sessionId;

  /// The agent behind the session.
  final String agent;

  /// The resource the session is viewing; null when it shows none.
  final String? resource;

  /// The agent this session is following, if it is in follow mode.
  final String? following;

  /// Whether others may follow this session's agent. The web treats an
  /// absent value as allowed, so does this.
  final bool allowFollow;

  /// When the session last wrote its entry (ms since epoch); a lingering
  /// older session of the same agent loses against the freshest.
  final int updatedAt;

  /// The Meeting this session leads (the web's `session`): followers open its
  /// chat. Null when it leads none.
  final String? session;

  /// What the session's view says about itself (a cursor in a document, a
  /// table cell): opaque here, the web page reads it. Null when absent.
  final Object? data;

  /// The thread or chat room this session is typing in, if any.
  final String? typing;

  const PresenceItem({
    required this.sessionId,
    required this.agent,
    this.resource,
    this.following,
    this.allowFollow = true,
    this.updatedAt = 0,
    this.session,
    this.data,
    this.typing,
  });

  factory PresenceItem.fromJson(Map<String, dynamic> json) {
    String? text(Object? v) => v is String && v.isNotEmpty ? v : null;
    return PresenceItem(
      sessionId: '${json['sessionId'] ?? ''}',
      agent: '${json['agent'] ?? ''}',
      resource: text(json['resource']),
      following: text(json['following']),
      allowFollow: json['allowFollow'] != false,
      updatedAt:
          json['updatedAt'] is num ? (json['updatedAt'] as num).toInt() : 0,
      session: text(json['session']),
      data: json['data'],
      typing: text(json['typing']),
    );
  }

  /// The web's `PresenceItem`, as the page takes it: unset fields are left
  /// out, and `allowFollow` only when it is the opt-out.
  Map<String, Object?> toJson() => {
        'sessionId': sessionId,
        'agent': agent,
        if (resource != null) 'resource': resource,
        if (following != null) 'following': following,
        if (!allowFollow) 'allowFollow': false,
        if (updatedAt != 0) 'updatedAt': updatedAt,
        if (session != null) 'session': session,
        if (data != null) 'data': data,
        if (typing != null) 'typing': typing,
      };
}
