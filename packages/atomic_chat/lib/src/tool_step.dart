import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColors, AppColorsExt, AtomicSpinner, Translate, shownError, tEn, tOf;
import 'package:flutter/material.dart';

import 'chat_parts.dart';
import 'chat_text_styles.dart';

String _cut(String s, int max) =>
    s.length <= max ? s : '${s.substring(0, max - 1)}…';

String? _str(Object? input, String key) {
  if (input is! Map) return null;
  final v = input[key];
  return v is String && v.trim().isNotEmpty ? v.trim() : null;
}

/// What a tool call does, in words, as the web app says it: `sh` with the
/// model's own description of the script, and the tools of chats from before
/// the shell (`semantic_search`, `get_atomic_resource` with the titles of what
/// it reads, from [titles], when known). Any other tool: its name.
String toolLabel(ToolPart p,
    {Map<String, String> titles = const {}, Translate t = tEn}) {
  final input = p.input;
  final running = p.state.running;
  switch (p.toolName) {
    case 'sh':
      return _str(input, 'description') ??
          (running ? t('Running a script') : t('Ran a script'));
    case 'semantic_search':
      final description = _str(input, 'description');
      if (description != null) return description;
      final query = _str(input, 'query');
      return query == null
          ? (running ? t('Searching your drives') : t('Searched your drives'))
          : running
              ? t('Searching your drives for “{query}”',
                  {'query': _cut(query, 40)})
              : t('Searched your drives for “{query}”',
                  {'query': _cut(query, 40)});
    case 'query':
      return _str(input, 'description') ??
          (running ? t('Querying your data') : t('Queried your data'));
    case 'get_atomic_resource':
      final subjects = input is Map && input['subjects'] is List
          ? [for (final s in input['subjects'] as List) '$s']
          : const <String>[];
      final named = [
        for (final s in subjects)
          if (titles[s] != null) _cut(titles[s]!, 20),
      ];
      if (named.length == subjects.length && named.isNotEmpty) {
        return running
            ? t('Reading {name}', {'name': named.join(', ')})
            : t('Read {name}', {'name': named.join(', ')});
      }
      if (subjects.length > 1) {
        return running
            ? t('Reading {n} resources', {'n': subjects.length})
            : t('Read {n} resources', {'n': subjects.length});
      }
      return running ? t('Reading a resource') : t('Read a resource');
    case 'read_file_resource':
      return running ? t('Reading a file') : t('Read a file');
    case 'web_search_exa':
      return running ? t('Searching online') : t('Searched online');
    case 'web_fetch_exa':
      return running ? t('Reading a web page') : t('Read a web page');
    case 'edit_atomic_resource':
    case 'edit_document_resource':
      return running ? t('Editing a resource') : t('Edited a resource');
    case 'get_schema':
      return t('Reading schema');
    case 'find_schema':
      return t('Searching schemas');
    case 'ensure_ontology':
      return t('Saving schema');
    case 'create_resource':
      final name = _createdName(input, t) ?? t('a resource');
      return running
          ? t('Creating {name}', {'name': name})
          : t('Created {name}', {'name': name});
    case 'create_table':
      final name = _str(input, 'name');
      if (name == null) return running ? t('Creating table') : t('Created table');
      return running
          ? t('Creating table {name}', {'name': name})
          : t('Created table {name}', {'name': name});
    case 'read_skill':
    case 'read_skill_reference':
      final name = _str(input, 'name');
      return name == null
          ? t('Loading skill')
          : t('Loading skill: {name}', {'name': name});
    case 'delete_resource':
      return running ? t('Deleting a resource') : t('Deleted a resource');
    case 'favorite_resource':
      return t('Toggling favorite');
    case 'navigate_to_resource':
      return t('Opening a resource');
    case 'open_share_settings':
      return t('Opening share settings');
    case 'show_history':
      return t('Opening history');
  }
  final name = p.toolName.replaceAll('_', ' ');
  return running
      ? t('Using tool {name}', {'name': name})
      : t('Used tool {name}', {'name': name});
}

String? _createdName(Object? input, Translate t) {
  final raw = _str(input, 'jsonAD');
  if (raw == null) return null;
  try {
    final v = jsonDecode(raw);
    if (v is List) {
      return v.length == 1
          ? t('1 resource')
          : t('{n} resources', {'n': v.length});
    }
    if (v is Map) {
      final name = v['name'] ?? v['shortname'];
      if (name is String && name.isNotEmpty) return name;
    }
  } catch (_) {}
  return null;
}

/// How a host shows a step of its own tools ([ChatScreen.toolLook]): what it
/// does, in words for the state it is in (running, done or failed).
class ToolLook {
  final String label;

  /// The tool's usual icon when null.
  final IconData? icon;

  const ToolLook(this.label, {this.icon});
}

IconData _toolIcon(String name) => switch (name) {
      'semantic_search' || 'find_schema' => Icons.search,
      'sh' => Icons.terminal,
      'query' => Icons.storage_outlined,
      'get_atomic_resource' ||
      'read_file_resource' =>
        Icons.visibility_outlined,
      'web_search_exa' || 'web_fetch_exa' => Icons.public,
      'edit_atomic_resource' || 'edit_document_resource' => Icons.edit_outlined,
      'get_schema' ||
      'read_skill' ||
      'read_skill_reference' =>
        Icons.menu_book_outlined,
      'create_resource' || 'create_table' || 'ensure_ontology' => Icons.add,
      _ => Icons.build_outlined,
    };

/// What a finished call returned, in a line: the number of hits of a search,
/// what was read, else the start of its result.
String toolResultSummary(ToolPart p,
    {Map<String, String> titles = const {}, Translate t = tEn}) {
  if (p.state == ToolState.outputError) {
    final why = p.errorText;
    return why == null ? t('Failed') : shownError(t, why);
  }
  final out = p.output;
  if (p.toolName == 'semantic_search' && out is List) {
    if (out.isEmpty) return t('No results');
    final names = [
      for (final h in out)
        if (h is Map && h['title'] is String) h['title'] as String,
    ];
    final count = out.length == 1
        ? t('1 result')
        : t('{n} results', {'n': out.length});
    return '$count'
        '${names.isEmpty ? '' : ': ${names.take(5).join(', ')}'}'
        '${names.length > 5 ? '…' : ''}';
  }
  if (p.toolName == 'get_atomic_resource' && out is Map) {
    return out.length == 1
        ? t('Read 1 resource')
        : t('Read {n} resources', {'n': out.length});
  }
  if (out == null) return t('Done');
  if (out is String) return _cut(out, 300);
  return _cut(const JsonEncoder.withIndent('  ').convert(out), 600);
}

/// Titles of resources a message's tool calls found (search hits), by
/// subject: to name what a later call reads.
Map<String, String> toolTitles(Iterable<ChatPart> parts) => {
      for (final p in parts)
        if (p is ToolPart && p.output is List)
          for (final h in p.output as List)
            if (h is Map && h['subject'] is String && h['title'] is String)
              h['subject'] as String: h['title'] as String,
    };

/// One tool call of an answer, as a compact row: what it does, with a
/// spinner while it runs and a check or a cross after. A tap opens what
/// it was given and a short summary of its result.
class ToolStepRow extends StatefulWidget {
  final ToolPart part;
  final Map<String, String> titles;

  /// The host's own words and icon for it, if any.
  final ToolLook? look;

  const ToolStepRow(this.part, {super.key, this.titles = const {}, this.look});

  @override
  State<ToolStepRow> createState() => _ToolStepRowState();
}

class _ToolStepRowState extends State<ToolStepRow> {
  Translate get t => tOf(context);

  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final p = widget.part;
    final running = p.state.running;
    final failed = p.state == ToolState.outputError;
    final look = widget.look;
    final label = look?.label ?? toolLabel(p, titles: widget.titles, t: t);
    final small = ChatTextStyles.of(context).status;
    final Widget status = running
        ? SizedBox(
            width: 14,
            height: 14,
            child: AtomicSpinner(color: c.textSecondary),
          )
        : Icon(
            failed ? Icons.close_rounded : Icons.check_rounded,
            size: 16,
            color: failed ? c.alert : c.success,
          );
    return Semantics(
      button: true,
      expanded: _open,
      label: '$label, ${running ? t('running') : failed ? t('failed') : t('done')}',
      excludeSemantics: true,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          mouseCursor: WidgetStateMouseCursor.clickable,
          key: Key('tool-step-${p.toolCallId}'),
          borderRadius: BorderRadius.circular(6),
          onTap: () => setState(() => _open = !_open),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Icon(look?.icon ?? _toolIcon(p.toolName),
                        size: 15, color: c.textSecondary),
                    const SizedBox(width: 8),
                    Flexible(
                      child: Text(
                        running ? '$label…' : label,
                        maxLines: _open ? 4 : 1,
                        overflow: TextOverflow.ellipsis,
                        style: small,
                      ),
                    ),
                    const SizedBox(width: 6),
                    status,
                    Icon(
                      _open ? Icons.expand_less : Icons.expand_more,
                      size: 16,
                      color: c.textSecondary,
                    ),
                  ],
                ),
                if (_open) _details(c, small),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _details(AppColors c, TextStyle small) {
    final p = widget.part;
    final input = p.input;
    final mono = ChatTextStyles.of(context).statusMono;
    String args;
    try {
      args = const JsonEncoder.withIndent('  ').convert(input ?? const {});
    } catch (_) {
      args = '$input';
    }
    return Padding(
      padding: const EdgeInsets.only(left: 23, top: 4, bottom: 2),
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.all(8),
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(color: c.border),
        ),
        child: SelectionArea(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(t('Tool: {name}', {'name': p.toolName}),
                  style: small.copyWith(fontSize: ChatTextStyles.metaSize)),
              const SizedBox(height: 4),
              Text(_cut(args, 800), style: mono),
              if (!p.state.running) ...[
                const SizedBox(height: 6),
                Text(
                  toolResultSummary(p, titles: widget.titles, t: t),
                  key: Key('tool-result-${p.toolCallId}'),
                  style: small.copyWith(
                    fontSize: ChatTextStyles.metaSize,
                    color: p.state == ToolState.outputError
                        ? c.alert
                        : c.textSecondary,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// The text of a reasoning part (the AI SDK's `reasoning`, kept as a
/// [RawPart]); null for any other part or an empty one.
String? reasoningText(ChatPart p) {
  if (p is! RawPart || p.json['type'] != 'reasoning') return null;
  final text = p.json['text'];
  return text is String && text.trim().isNotEmpty ? text.trim() : null;
}

/// What the model thought before it answered, folded away like a tool call;
/// a tap opens it (the web app's "Thinking").
class ReasoningRow extends StatefulWidget {
  final String text;

  const ReasoningRow(this.text, {super.key});

  @override
  State<ReasoningRow> createState() => _ReasoningRowState();
}

class _ReasoningRowState extends State<ReasoningRow> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final small = ChatTextStyles.of(context).status;
    return Semantics(
      button: true,
      expanded: _open,
      label: tOf(context)('Thinking'),
      excludeSemantics: true,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          mouseCursor: WidgetStateMouseCursor.clickable,
          key: const Key('reasoning-row'),
          borderRadius: BorderRadius.circular(6),
          onTap: () => setState(() => _open = !_open),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.psychology_outlined,
                        size: 15, color: c.textSecondary),
                    const SizedBox(width: 8),
                    Text(tOf(context)('Thinking'), style: small),
                    Icon(
                      _open ? Icons.expand_less : Icons.expand_more,
                      size: 16,
                      color: c.textSecondary,
                    ),
                  ],
                ),
                if (_open)
                  Padding(
                    padding: const EdgeInsets.only(left: 23, top: 4),
                    child: Text(
                      widget.text,
                      key: const Key('reasoning-text'),
                      style: small.copyWith(fontStyle: FontStyle.italic),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
