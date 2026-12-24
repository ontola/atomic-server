import 'package:atomic_agent_tools/web_tools.dart' show WebTools;

import 'assistant_api.dart';
import 'chat_parts.dart';
import 'hosted_ai.dart';
import 'models.dart';

/// The tools the assistant gives the model. For the person's data: `sh`, a script in the agent
/// shell of `atomic_lib`, run on this device's store as the person (see
/// `planning/agent-shell.md`). The web app's assistant has the same tool.
/// None on a host without the shell. For the web: those of [web], which are
/// used when the web app's page (whose tools of the same name go first) cannot
/// be reached.
///
/// [drive] gives the subject of the drive the person is in (`$DRIVE`).
List<AiTool> assistantTools(AssistantApi api,
    {Future<String> Function()? drive, WebTools? web}) {
  final description = api.shellToolDescription();
  return [
    if (description != null) shellTool(api, description, drive: drive),
    if (web != null)
      for (final t in web.tools)
        AiTool(
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          execute: t.execute,
          rawResult: t.rawResult,
        ),
  ];
}

/// Lets [web] open the addresses the person wrote in [messages], and those in
/// its own earlier results there.
void allowLinksOf(List<ChatEntry> messages, WebTools web) {
  for (final m in messages) {
    for (final p in m.parts) {
      if (p is TextPart && m.role == 'user') web.allowFromPerson(p.text);
      if (p is ToolPart &&
          (p.toolName == WebTools.searchName ||
              p.toolName == WebTools.fetchName)) {
        web.allowFromResult(p.output);
      }
    }
  }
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
