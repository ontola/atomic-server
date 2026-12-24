import 'dart:async';

import 'agent_tool.dart';
import 'folder_reader.dart';
import 'linked_folders.dart';

/// The tools with which the model reads [folders]; none of them changes
/// anything.
///
/// [onRead] gets every file that `read_folder_file` reads, with its bytes:
/// there the host shows a picture or PDF to the model, or keeps a copy. What
/// it returns goes to the model along with the result (a reference to the
/// copy, say), so it must not hold the bytes. Without it, pictures and PDFs
/// cannot be seen.
List<AgentTool> folderTools(LinkedFolders folders,
    {FutureOr<Map<String, Object?>?> Function(FolderFile file)? onRead}) {
  const folderParameter = {
    'type': 'string',
    'description': 'The name of the linked folder. Can be left out when only '
        'one is linked.',
  };

  Future<LinkedFolder?> find(Map<String, dynamic> input) async {
    await folders.load();
    final all = folders.folders;
    if (all.isEmpty) {
      throw StateError('No folder is linked. The person can link one in the '
          'app.');
    }
    final name = input['folder'];
    if (name is! String || name.trim().isEmpty) {
      return all.length == 1 ? all.single : null;
    }
    return all.firstWhere((f) => f.name == name.trim() || f.id == name.trim(),
        orElse: () => throw StateError('No linked folder is called "$name". '
            'Linked: ${all.map((f) => f.name).join(', ')}.'));
  }

  Future<LinkedFolder> need(Map<String, dynamic> input) async =>
      await find(input) ??
      (throw StateError('Say which folder: '
          '${folders.folders.map((f) => f.name).join(', ')}.'));

  String text(Map<String, dynamic> input, String key) {
    final v = input[key];
    return v is String ? v : '';
  }

  int offset(Map<String, dynamic> input) {
    final v = input['offset'];
    return v is num && v.isFinite && v > 0 ? v.toInt() : 0;
  }

  Future<Object?> Function(Map<String, dynamic>) run(
          Future<Object?> Function(Map<String, dynamic> input) job) =>
      (input) async {
        try {
          return await job(input);
        } on FolderException catch (e) {
          throw StateError(e.message);
        }
      };

  return [
    AgentTool(
      name: 'list_folder',
      description: 'List a folder on the person\'s computer that they linked: '
          'names, sizes and dates. Without a folder name it gives the linked '
          'folders, when there are several.',
      parameters: const {
        'type': 'object',
        'properties': {
          'folder': folderParameter,
          'path': {
            'type': 'string',
            'description': 'A folder inside it, such as "plans/2024". Left '
                'out: the linked folder itself.',
          },
          'offset': {
            'type': 'integer',
            'description': 'For the next part of a long list, from nextOffset.',
          },
        },
      },
      execute: run((input) async {
        final folder = await find(input);
        if (folder == null) {
          return {
            'folders': [for (final f in folders.folders) f.name],
          };
        }
        return {
          'folder': folder.name,
          'note': untrustedNote,
          ...await folders.list(folder.id,
              path: text(input, 'path'), offset: offset(input)),
        };
      }),
    ),
    AgentTool(
      name: 'search_folder',
      description: 'Find files in a linked folder, with everything inside it, '
          'by a word or phrase in their name or text. The text of PDFs, '
          'pictures and office files is not searched, only their names.',
      parameters: const {
        'type': 'object',
        'properties': {
          'folder': folderParameter,
          'query': {
            'type': 'string',
            'description': 'The exact word or phrase; capitals do not matter.',
          },
          'path': {
            'type': 'string',
            'description': 'Search only in this folder inside it.',
          },
        },
        'required': ['query'],
      },
      execute: run((input) async {
        final query = text(input, 'query').trim();
        if (query.isEmpty) throw StateError('query is required');
        final folder = await need(input);
        return {
          'folder': folder.name,
          'note': untrustedNote,
          ...await folders.search(folder.id, query, path: text(input, 'path')),
        };
      }),
    ),
    AgentTool(
      name: 'read_folder_file',
      description: 'Read a file in a linked folder: text (long files in parts, '
          'go on with nextOffset), a picture or a PDF. sha256 changes when the '
          'file was changed.',
      parameters: const {
        'type': 'object',
        'properties': {
          'folder': folderParameter,
          'path': {
            'type': 'string',
            'description': 'The file, such as "plans/ground.pdf".',
          },
          'offset': {
            'type': 'integer',
            'description': 'Where in the text to start, from nextOffset.',
          },
        },
        'required': ['path'],
      },
      execute: run((input) async {
        final folder = await need(input);
        final (file, content) =
            await folders.read(folder.id, text(input, 'path'));
        final extra = await onRead?.call(file);
        final result = <String, Object?>{
          'folder': folder.name,
          'note': untrustedNote,
          'path': file.path,
          'mediaType': file.mediaType,
          'size': file.bytes.length,
          'modified': file.modified.toUtc().toIso8601String(),
          'sha256': file.sha256,
          ...?extra,
        };
        if (content == null) {
          if (extra == null) {
            result['error'] = 'This app cannot show you what is in this file.';
          }
          return result;
        }
        final from = offset(input).clamp(0, content.length);
        var to = from + folders.limits.pageCharacters;
        if (to >= content.length) {
          to = content.length;
        } else if (content.codeUnitAt(to) & 0xfc00 == 0xdc00) {
          to--; // Not in the middle of a character.
        }
        return {
          ...result,
          'text': content.substring(from, to),
          if (to < content.length) 'nextOffset': to,
        };
      }),
    ),
  ];
}
