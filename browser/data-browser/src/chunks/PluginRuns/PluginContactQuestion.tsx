import { useEffect, useState } from 'react';
import { useResource, useTitle } from '@tomic/react';
import { ContactDialog } from '@views/PluginView/useRequestPermissionDialog';
import { onPluginContact } from './pluginContacts';

interface Question {
  /** The same question can come again: that is a new dialog. */
  id: string;
  plugin: string;
  origin: string;
  answer: (allowed: boolean) => void;
}

/** Asks for `requireContacts`, whichever page or chat a plugin is run from. */
export function PluginContactQuestion(): React.JSX.Element | null {
  // They come one at a time.
  const [question, setQuestion] = useState<Question>();

  useEffect(
    () =>
      onPluginContact(
        (plugin, origin) =>
          new Promise(answer =>
            setQuestion({ id: crypto.randomUUID(), plugin, origin, answer }),
          ),
      ),
    [],
  );

  if (!question) return null;

  return (
    <Ask
      key={question.id}
      {...question}
      answer={allowed => {
        setQuestion(undefined);
        question.answer(allowed);
      }}
    />
  );
}

function Ask({ plugin, origin, answer }: Question): React.JSX.Element {
  const [title] = useTitle(useResource(plugin));

  return <ContactDialog app={title} origin={origin} onAnswer={answer} />;
}
