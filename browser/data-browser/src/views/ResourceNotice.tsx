import { Suspense, type JSX, type ReactNode } from 'react';
import { styled } from 'styled-components';
import { useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Details } from '@tomic/ui/components/Details';
import { useOptionalResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import { ButtonStack, Landing, Mark, Title } from './getting-started/chrome';

/**
 * What a page shows instead of a resource it cannot open (yet): the mark, what
 * is going on in plain words, and what someone can do. The subject and the raw
 * error are for a report, so they stay folded away.
 */
export function ResourceNotice({
  title,
  busy = false,
  subject,
  error,
  children,
  actions,
  ...props
}: {
  title: string;
  /** Something is happening: the mark orbits instead of standing still. */
  busy?: boolean;
  subject: string;
  error?: Error;
  /** The explanation, as `Subtitle` paragraphs. */
  children?: ReactNode;
  actions?: ReactNode;
  'data-testid'?: string;
}): JSX.Element {
  const store = useStore();
  const FeedbackButton = useOptionalResourceUIHost()?.FeedbackButton;

  return (
    <Surface {...props}>
      <Landing>
        <Mark still={!busy} size='5rem' />
        <Title as='h1'>{title}</Title>
        {children}
        {actions && <ButtonStack>{actions}</ButtonStack>}
        <Technical>
          <Details
            titleButton='Technical details'
            initialState={false}
            subtle
            noIndent
          >
            <code>{subject}</code>
            {error && <code>{error.message}</code>}
            {error && FeedbackButton && (
              <Suspense fallback={null}>
                <FeedbackButton reportError={error} />
              </Suspense>
            )}
            {error && /^https?:/.test(subject) && (
              <Button
                subtle
                onClick={() =>
                  void store
                    .fetchResourceFromServer(subject, { fromProxy: true })
                    .catch(() => undefined)
                }
                title={`Asks your server (${store.getServerUrl()}) for its copy of this page, instead of the address itself.`}
              >
                Use proxy
              </Button>
            )}
          </Details>
        </Technical>
      </Landing>
    </Surface>
  );
}

const Surface = styled.div`
  /* Its own stacking context: the glow of the mark sits behind it. */
  isolation: isolate;
  overflow: clip;
  min-height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: ${p => p.theme.size(7)} ${p => p.theme.size(5)};

  h1 {
    text-wrap: balance;
  }
`;

const Technical = styled.div`
  width: 100%;
  margin-top: ${p => p.theme.size(4)};
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};

  /* The toggle is a full-width button that reads from the left. */
  button[aria-expanded] {
    justify-content: center;
  }

  code {
    display: block;
    margin-block: ${p => p.theme.size(3)};
    text-align: start;
    white-space: pre-wrap;
  }
`;
