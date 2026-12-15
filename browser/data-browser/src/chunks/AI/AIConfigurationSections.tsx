import { SettingsSection } from '@components/Settings';
import { Column } from '@tomic/ui/components/Row';
import { AgentConfigTab, useAIAgentConfig } from './AgentConfig';
import { SkillsConfigTab } from './SkillsConfigTab';
import { MCPConfigTab } from './MCPConfigTab';
import { ConnectAgentsButton } from '../../components/ConnectAgents/ConnectAgentsDialog';

export default function AIConfigurationSections() {
  const { agents, defaultAgentId, setDefaultAgentId } = useAIAgentConfig();

  return (
    <Column gap='0'>
      <SettingsSection
        label='Agents'
        childSearchKeywords='agent default system prompt temperature context tools model'
      >
        <Column>
          <p>Choose the default agent for new chats.</p>
          <AgentConfigTab
            selectedAgent={
              agents.find(agent => agent.id === defaultAgentId) ?? agents[0]
            }
            onSelectAgent={agent => setDefaultAgentId(agent.id)}
          />
        </Column>
      </SettingsSection>
      <SettingsSection
        label='Skills'
        childSearchKeywords='skills content references'
      >
        <SkillsConfigTab />
      </SettingsSection>
      <SettingsSection
        label='MCP'
        childSearchKeywords='mcp server url transport headers command stdio import'
      >
        <MCPConfigTab />
      </SettingsSection>
      <SettingsSection
        label='Connect other agents'
        childSearchKeywords='mcp codex claude chatgpt cursor gemini agent connector endpoint'
      >
        <Column>
          <p>
            Let Claude, ChatGPT, Claude Code, Codex and other agents read and
            edit your drives. You approve each one and can revoke it under
            Connected apps.
          </p>
          <div>
            <ConnectAgentsButton />
          </div>
        </Column>
      </SettingsSection>
    </Column>
  );
}
