import { useEffect, useId, useState, type JSX } from 'react';
import styled from 'styled-components';
import { Column, Row } from '@tomic/ui/components/Row';
import { RadioGroup, RadioInput } from '@tomic/ui/components/forms/RadioInput';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { useAISettings } from '@components/AI/AISettingsContext';
import { AIProvider } from '@components/AI/aiContstants';
import { OpenRouterLoginButton } from '@components/AI/OpenRouterLoginButton';
import { ProviderStatus, Subtle } from '@components/AI/ProviderStatus';
import { providerLabel } from '@components/AI/providerLabel';
import { DEFAULT_CHAT_MODEL } from '@components/AI/resolveChatModel';
import { effectFetch } from '@helpers/effectFetch';
import { allowLocalNetwork } from '@helpers/localNetworkAccess';
import { ProviderModelSelector } from './ModelSelect/ModelSelect';

const LOCAL_OLLAMA_URL = 'http://localhost:11434';
const CREDITS_ENDPOINT = 'https://openrouter.ai/api/v1/credits';

interface ProviderPickerProps {
  onPick?: (provider: AIProvider) => void;
}

/** Chooses who answers in AI chats. Clicking an option is the choice. */
export function ProviderPicker({ onPick }: ProviderPickerProps): JSX.Element {
  const {
    hostedAI,
    openRouterApiKey,
    ollamaUrl,
    setOllamaUrl,
    defaultChatModel,
    setDefaultChatModel,
    configuredProviders,
  } = useAISettings();
  const name = useId();
  // A choice that still misses its key or URL stays open here, while chats keep
  // using the previous provider.
  const [picked, setPicked] = useState<AIProvider>();
  const selected =
    picked && !configuredProviders.includes(picked)
      ? picked
      : defaultChatModel.provider;

  const open = (provider: AIProvider) => {
    setPicked(provider);
    onPick?.(provider);
  };

  const pick = (provider: AIProvider) => {
    open(provider);

    if (provider === AIProvider.Hosted && hostedAI) {
      setDefaultChatModel({ id: hostedAI.model, provider });
    }

    if (provider === AIProvider.OpenRouter && openRouterApiKey) {
      setDefaultChatModel(DEFAULT_CHAT_MODEL);
    }

    if (provider === AIProvider.Ollama) {
      const url = ollamaUrl ?? LOCAL_OLLAMA_URL;
      // The click is the consent: nothing local is contacted before it.
      allowLocalNetwork(url);
      setOllamaUrl(url);
      // No id: an installed model is picked once Ollama answers.
      setDefaultChatModel({ id: '', provider });
    }
  };

  const options = [
    ...(hostedAI?.enabled
      ? [
          {
            provider: AIProvider.Hosted,
            description: `${Math.floor(hostedAI.remaining_micros / 1000)} credits remaining across your drives.`,
          },
        ]
      : []),
    {
      provider: AIProvider.Ollama,
      description: 'Models on your own computer',
    },
    {
      provider: AIProvider.OpenRouter,
      description: 'Cloud models with your own key',
    },
  ];

  return (
    <Options role='radiogroup' aria-label='AI provider'>
      {options.map(({ provider, description }) => (
        <Column key={provider} gap='0.75rem'>
          <RadioInput
            name={name}
            value={provider}
            checked={selected === provider}
            onChange={() => pick(provider)}
          >
            <Column gap='0.35rem'>
              <span>{providerLabel(provider)}</span>
              <Subtle>{description}</Subtle>
            </Column>
          </RadioInput>
          {selected === provider && (
            <Fields gap='0.75rem'>
              {provider === AIProvider.Hosted && (
                <Subtle>
                  Prompts and selected document content pass through Atomic and
                  our AI provider. Atomic does not save prompt or response
                  content in the AI service.
                </Subtle>
              )}
              {/* Emptying a field to type another value must not close it. */}
              {provider === AIProvider.Ollama && (
                <OllamaFields onEdit={() => open(provider)} />
              )}
              {provider === AIProvider.OpenRouter && (
                <OpenRouterFields onEdit={() => open(provider)} />
              )}
              {configuredProviders.includes(provider) && (
                <ProviderModelSelector
                  model={defaultChatModel}
                  onSelect={setDefaultChatModel}
                  enforceToolSupport
                />
              )}
            </Fields>
          )}
        </Column>
      ))}
    </Options>
  );
}

function OllamaFields({ onEdit }: { onEdit: () => void }): JSX.Element {
  const {
    ollamaUrl,
    setOllamaUrl,
    ollamaStatus,
    ollamaChecking,
    ollamaBlocked,
  } = useAISettings();
  const id = useId();

  return (
    <Column gap='0.5rem'>
      <Row center gap='1ch'>
        <label htmlFor={id}>Ollama URL</label>
        <ProviderStatus
          connected={ollamaStatus.models !== undefined}
          configured={Boolean(ollamaUrl)}
          checking={ollamaChecking}
          blocked={ollamaBlocked}
        />
      </Row>
      <InputWrapper>
        <InputStyled
          id={id}
          type='url'
          value={ollamaUrl || ''}
          onChange={e => {
            onEdit();
            setOllamaUrl(e.target.value || undefined);
          }}
          placeholder={LOCAL_OLLAMA_URL}
        />
      </InputWrapper>
    </Column>
  );
}

function OpenRouterFields({ onEdit }: { onEdit: () => void }): JSX.Element {
  const { openRouterApiKey, setOpenRouterApiKey } = useAISettings();
  const id = useId();

  return (
    <Column gap='0.5rem'>
      <label htmlFor={id}>OpenRouter API key</label>
      <Row center wrapItems>
        {!openRouterApiKey && <OpenRouterLoginButton />}
        {!openRouterApiKey && <span>or</span>}
        <KeyWrapper>
          <InputStyled
            id={id}
            type='password'
            value={openRouterApiKey || ''}
            onChange={e => {
              onEdit();
              setOpenRouterApiKey(e.target.value || undefined);
            }}
            placeholder='Enter your OpenRouter API key'
          />
        </KeyWrapper>
      </Row>
      {openRouterApiKey && (
        <OpenRouterCredits key={openRouterApiKey} apiKey={openRouterApiKey} />
      )}
    </Column>
  );
}

const usd = new Intl.NumberFormat('default', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'narrowSymbol',
});

function OpenRouterCredits({ apiKey }: { apiKey: string }): JSX.Element | null {
  const [usage, setUsage] = useState<{ total: number; used: number }>();

  useEffect(() => {
    return effectFetch(CREDITS_ENDPOINT, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })(
      ({ data }) =>
        setUsage({ total: data.total_credits, used: data.total_usage }),
      // A half-typed or restricted key: there is just no usage to show.
      () => undefined,
    );
  }, [apiKey]);

  if (!usage) return null;

  return (
    <Subtle>
      Credits used: {usd.format(usage.used)} / {usd.format(usage.total)}
    </Subtle>
  );
}

const Options = styled(RadioGroup)`
  gap: 1rem;
  /* The first radio sticks out a little; a dialog would cut it off. */
  padding-block-start: 0.25rem;
`;

/** Lines the fields up with the text of the option they belong to. */
const Fields = styled(Column)`
  margin-inline-start: 1.5rem;
  margin-block-end: 0.5rem;
  min-width: 0;
`;

const KeyWrapper = styled(InputWrapper)`
  flex: 1 1 12rem;
`;

export default ProviderPicker;
