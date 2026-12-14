import 'assistant_api.dart';
import 'hosted_ai.dart';
import 'models.dart';

/// The data tool the assistant gives the model: `sh`, a script in the agent
/// shell of `atomic_lib`, run on this device's store as the person (see
/// `planning/agent-shell.md`). The web app's assistant has the same tool.
/// None on a host without the shell.
///
/// [drive] gives the subject of the drive the person is in (`$DRIVE`).
List<AiTool> assistantTools(AssistantApi api,
    {Future<String> Function()? drive}) {
  final description = api.shellToolDescription();
  return [
    if (description != null) shellTool(api, description, drive: drive),
  ];
}

/// `sh`: one bash-like script that reads and changes the person's data.
AiTool shellTool(AssistantApi api, String description,
        {Future<String> Function()? drive}) =>
    AiTool(
      name: 'sh',
      description: description,
      rawResult: true,
      parameters: {
        'type': 'object',
        'properties': {
          'script': {
            'type': 'string',
            'description': 'The bash script to run.',
          },
          'description': {
            'type': 'string',
            'description': 'One short sentence that tells the person what '
                'the script does, for example "Counting open tasks per '
                'project".',
          },
        },
        'required': ['script', 'description'],
      },
      execute: (input) async {
        final script = input['script'];
        if (script is! String || script.trim().isEmpty) {
          throw StateError('No script given');
        }
        final drives = [
          for (final d in visibleDrives(await api.drives())) d.subject,
        ];
        final current = await drive?.call() ?? '';
        return api.runShell(
          script,
          drive: current.isNotEmpty ? current : drives.firstOrNull,
          drives: drives,
        );
      },
    );
