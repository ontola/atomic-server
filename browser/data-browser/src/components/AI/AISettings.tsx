import { Panel, usePanelList } from '@components/SideBar/usePanelList';
import SpeechSettings from './SpeechSettings';
import * as React from 'react';
import { Column } from '@tomic/ui/components/Row';
import styled from 'styled-components';
import { Suspense } from 'react';
import { transition } from '@tomic/ui/helpers/transition';
import { useAISettings } from './AISettingsContext';
import { SettingCheckbox, SettingsSection } from '@components/Settings';
import { WarningBlock } from '@tomic/ui/components/WarningBlock';
import { PRODUCT_NAME } from '@helpers/managed/product';
import { settingsKeywords } from '@components/Settings/settingsKeywords';
import { ConnectAgentsButton } from '@components/ConnectAgents/ConnectAgentsDialog';

const ProviderPicker = React.lazy(() => import('@chunks/AI/ProviderPicker'));

const AIConfigurationSections = React.lazy(
  () => import('@chunks/AI/AIConfigurationSections'),
);

// Text that lives in child components, so the section shows for it
const AISettings: React.FC = () => {
  const { enabledPanels, enablePanel, disablePanel } = usePanelList();
  const {
    enableAI,
    enableAISetting,
    needsAccountForAI,
    setEnableAI,
    showTokenUsage,
    setShowTokenUsage,
    shouldGenerateTitles,
    setShouldGenerateTitles,
  } = useAISettings();

  const usable = enableAI || needsAccountForAI;

  return (
    <SettingsSection
      label='AI'
      id='ai'
      childSearchKeywords={settingsKeywords.ai}
    >
      <Column gap='0.75rem'>
        <SettingCheckbox
          checked={needsAccountForAI ? enableAISetting : enableAI}
          onChange={setEnableAI}
        >
          Enable AI Features
        </SettingCheckbox>
        {needsAccountForAI && (
          <WarningBlock>
            <WarningBlock.Title>
              Sign in to use {PRODUCT_NAME} AI, or choose another provider
              below.
            </WarningBlock.Title>
          </WarningBlock>
        )}
        <ConditionalSettings enabled={usable} inert={!usable}>
          <SettingsSection
            label='AI provider'
            childSearchKeywords='provider included credits openrouter ollama api key url local server model default privacy retention zdr'
          >
            <Suspense>
              <ProviderPicker />
            </Suspense>
          </SettingsSection>
        </ConditionalSettings>
        <SettingCheckbox
          checked={enabledPanels.has(Panel.AIChats)}
          onChange={checked =>
            checked ? enablePanel(Panel.AIChats) : disablePanel(Panel.AIChats)
          }
        >
          Show AI Chats panel
        </SettingCheckbox>
        <SettingsSection
          label='Connect other agents'
          childSearchKeywords='mcp codex claude chatgpt cursor gemini agent connector endpoint'
        >
          <Column>
            <p>
              Let Claude, ChatGPT, Claude Code, Codex and other agents read and
              edit your drives. You approve each one and can revoke it under
              Apps and keys.
            </p>
            <div>
              <ConnectAgentsButton />
            </div>
          </Column>
        </SettingsSection>
        <ConditionalSettings enabled={usable} inert={!usable}>
          <SubGroup>
            <SettingsSection
              label='Generative features'
              childSearchKeywords='generative features generate chat titles show token usage chats'
            >
              <Column gap='0.5rem'>
                <SettingCheckbox
                  checked={showTokenUsage}
                  onChange={setShowTokenUsage}
                >
                  Show token usage in chats
                </SettingCheckbox>
                <SettingCheckbox
                  checked={shouldGenerateTitles}
                  onChange={setShouldGenerateTitles}
                >
                  Generate AI Chat titles
                </SettingCheckbox>
              </Column>
            </SettingsSection>
            <SpeechSettings />
            <Suspense fallback={<span>Loading AI settings…</span>}>
              <AIConfigurationSections />
            </Suspense>
          </SubGroup>
        </ConditionalSettings>
      </Column>
    </SettingsSection>
  );
};

const ConditionalSettings = styled(Column)<{ enabled: boolean }>`
  opacity: ${p => (p.enabled ? 1 : 0.3)};
  pointer-events: ${p => (p.enabled ? 'auto' : 'none')};
  touch-action: ${p => (p.enabled ? 'auto' : 'none')};
  ${transition('opacity')}
`;

const SubGroup = styled.div`
  margin-top: 0.25rem;
  display: flex;
  flex-direction: column;
  gap: 0;

  button[aria-label='collapse'],
  button[aria-label='expand'] {
    height: 1.5em;
    background: transparent !important;
    box-shadow: none !important;
  }
`;

export default AISettings;
