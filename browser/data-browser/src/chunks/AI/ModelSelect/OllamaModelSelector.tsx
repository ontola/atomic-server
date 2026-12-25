import styled from 'styled-components';
import { ComboBox } from '@components/ComboBox';
import { Column } from '@tomic/ui/components/Row';
import { AIProvider } from '@components/AI/aiContstants';
import { type AIModelIdentifier } from '../types';
import { ModelInfoLayout } from './ModelInfoLayout';
import { ErrorLook } from '@tomic/resource-ui/components/ErrorLook';
import { TAB_PANEL_HAS_ERROR_CLASS } from '@components/Tabs';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { useAISettings } from '@components/AI/AISettingsContext';
import { ollamaOriginForThisApp } from '@components/AI/ollamaTags';
import { LocalNetworkNotice } from '@components/LocalNetworkNotice';

interface OllamaModelSelectorProps {
  onSelect: (model: AIModelIdentifier) => void;
  selectedModel: AIModelIdentifier;
}

export const OllamaModelSelector: React.FC<OllamaModelSelectorProps> = ({
  onSelect,
  selectedModel,
}) => {
  const { ollamaUrl, ollamaEndpoint, ollamaStatus } = useAISettings();
  const { models, error } = ollamaStatus;

  if (!ollamaEndpoint) return <LocalNetworkNotice url={ollamaUrl} />;

  if (error === 'unreachable') {
    const originsSetting = /* @wc-ignore */ `OLLAMA_ORIGINS="${ollamaOriginForThisApp()}"`;

    return (
      <ErrorLook className={TAB_PANEL_HAS_ERROR_CLASS} role='alert'>
        Could not reach Ollama at {ollamaEndpoint}. Check that it is running and
        accepts requests from this app. Set this in the environment of Ollama
        and restart it:{' '}
        <code style={{ overflowWrap: 'anywhere' }}>{originsSetting}</code>
      </ErrorLook>
    );
  }

  if (error) {
    return (
      <ErrorLook className={TAB_PANEL_HAS_ERROR_CLASS} role='alert'>
        The server at {ollamaEndpoint} answered, but not with a list of Ollama
        models. Check the Ollama URL in the settings.
      </ErrorLook>
    );
  }

  if (!models) {
    return <LoaderBlock>Loading...</LoaderBlock>;
  }

  if (models.length === 0) {
    return (
      <ModelInfoLayout.Empty role='status'>
        <span>
          Ollama has no models installed yet. Install one, for example with{' '}
          <code>ollama pull llama3.2</code>, and come back here.
        </span>
      </ModelInfoLayout.Empty>
    );
  }

  const currentModel = models.find(m => m.model === selectedModel.id);
  const options = models.map(model => ({
    label: model.name,
    searchLabel: model.model.toLowerCase(),
    value: model.model,
  }));

  return (
    <Column>
      <Column gap='0.2rem'>
        <ModelAmount>{models.length} Models</ModelAmount>
        <ComboBox
          selectedItem={selectedModel.id}
          options={options}
          onSelect={value => {
            const newVal = {
              id: value ?? selectedModel.id,
              provider: AIProvider.Ollama,
            };
            onSelect(newVal);
          }}
        />
      </Column>
      {currentModel ? (
        <ModelInfoLayout
          About={
            <ModelDetailsTable>
              <span>Format:</span>
              <span> {currentModel.details?.format}</span>
              <span>Parent Model:</span>
              <span> {currentModel.details?.parent_model || '-'}</span>
              <span>Family:</span>
              <span> {currentModel.details?.family}</span>
              <span>Parameter Size:</span>
              <span> {currentModel.details?.parameter_size}</span>
            </ModelDetailsTable>
          }
        />
      ) : (
        <ModelInfoLayout.Empty>Select a model</ModelInfoLayout.Empty>
      )}
    </Column>
  );
};

const ModelAmount = styled.div`
  font-size: 0.8em;
  color: ${p => p.theme.colors.textLight};
`;

const ModelDetailsTable = styled.div`
  display: grid;
  grid-template-columns: auto 1fr;
  gap: ${p => p.theme.size()};
  row-gap: 0.2rem;
`;
