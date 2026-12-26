import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync/atomic_sync.dart'
    show ChangeKind, ChangeRecorder, RecordedChange;

/// The edits of a host's own tools, for `ChatScreen.changes`: [recorder]
/// remembers what [tools] write through its `Store`, and undoes it.
///
/// ```dart
/// final changes = RecordedChanges(ChangeRecorder(store));
/// ChatScreen(tools: changes.tools(myTools), changes: changes, …)
/// ```
///
/// Make it once per chat screen. A script ([AssistantApi.runShell]) writes past
/// the `Store`: its edits are not recorded.
class RecordedChanges implements PartialUndo {
  RecordedChanges(this.recorder);
  final ChangeRecorder recorder;

  /// [tools], with what they write recorded.
  List<AiTool> tools(Iterable<AiTool> tools) => [
        for (final t in tools)
          AiTool(
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            rawResult: t.rawResult,
            execute: (input) => recorder.run(() => t.execute(input)),
          ),
      ];

  @override
  List<PendingChange> leftAlone = const [];

  @override
  Future<List<PendingChange>> pendingChanges() async =>
      [for (final c in recorder.changes) _pending(c)];

  @override
  Future<List<PendingChange>> acceptChanges([String? subject]) {
    recorder.keep(subject);
    return pendingChanges();
  }

  @override
  Future<List<PendingChange>> revertChanges([String? subject]) async {
    leftAlone = const [];
    final result = await recorder.undo(subject);
    leftAlone = [for (final c in result.left) _pending(c)];
    return pendingChanges();
  }

  static PendingChange _pending(RecordedChange c) => PendingChange(
        subject: c.subject,
        title: c.title,
        summary: switch (c.kind) {
          ChangeKind.added => 'Added',
          ChangeKind.removed => 'Removed',
          ChangeKind.changed =>
            'Changed ${c.properties.map((p) => p.split('/').last).join(', ')}',
        },
      );
}
