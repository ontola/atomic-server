import { Column } from '@tomic/ui/components/Row';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { AIProvider } from '@components/AI/aiContstants';
import { providerLabel } from '@components/AI/providerLabel';
import { type AIModelIdentifier } from '../types';
import { OpenRouterModelSelector } from './OpenRouterModelSelector';
import { OllamaModelSelector } from './OllamaModelSelector';
import { ModelInfoLayout } from './ModelInfoLayout';
import { useAISettings } from '@components/AI/AISettingsContext';

interface ModelSelectorProps {
  model: AIModelIdentifier;
  onSelect: (model: AIModelIdentifier) => void;
  enforceToolSupport?: boolean;
}

/** The models of the provider of `model`. atomic.place has nothing to choose. */
export function ProviderModelSelector({
  model,
  onSelect,
  enforceToolSupport,
}: ModelSelectorProps) {
  if (model.provider === AIProvider.Hosted) return null;

  return model.provider === AIProvider.OpenRouter ? (
    <OpenRouterModelSelector
      selectedModel={model}
      onSelect={onSelect}
      enforceToolSupport={enforceToolSupport}
    />
  ) : (
    <OllamaModelSelector selectedModel={model} onSelect={onSelect} />
  );
}

/** Chooses a provider that is set up, and one of its models. */
export const ModelSelect = ({
  model: choice,
  onSelect,
  enforceToolSupport,
}: ModelSelectorProps) => {
  const { configuredProviders, effectiveModel } = useAISettings();
  const model = effectiveModel(choice);

  if (configuredProviders.length === 0) {
    return (
      <ModelInfoLayout.Empty>
        Choose an AI provider in the AI settings first.
      </ModelInfoLayout.Empty>
    );
  }

  return (
    <Column gap='0.75rem'>
      <BasicSelect
        aria-label='Provider'
        value={model.provider}
        onChange={event =>
          onSelect(
            effectiveModel({
              id: '',
              provider: event.target.value as AIProvider,
            }),
          )
        }
      >
        {configuredProviders.map(provider => (
          <option key={provider} value={provider}>
            {providerLabel(provider)}
          </option>
        ))}
      </BasicSelect>
      <ProviderModelSelector
        model={model}
        onSelect={onSelect}
        enforceToolSupport={enforceToolSupport}
      />
    </Column>
  );
};
