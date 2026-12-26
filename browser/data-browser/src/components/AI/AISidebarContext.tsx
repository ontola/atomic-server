import React, {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  createContext,
} from 'react';

import type { AIMessageContext } from '../../chunks/AI/types';
import { useRightPanel } from '../RightPanel/RightPanelContext';
import { useSettings } from '../../helpers/AppSettings';
import { askAssistant, hasActionsHost } from '../../embed/hostActions';

/**
 * A request handed to the assistant from another screen, with resource context.
 */
export interface AIAsk {
  /** Sent as the first message of a new chat. */
  prompt: string;
  /** Attached to it, so the assistant can read what the question is about. */
  context?: AIMessageContext[];
}

/**
 * In the Flutter app there is no sidebar: the app's own assistant opens a chat
 * with the ask. True when the app took it.
 */
function askOnHost(ask: AIAsk): boolean {
  if (!hasActionsHost()) return false;

  const about = ask.context?.find(c => c.type === 'atomic-resource');
  void askAssistant(ask.prompt, about?.subject ?? '');

  return true;
}

interface PendingChat {
  subject?: string;
  withoutContext?: boolean;
  /** It was open before the page reloaded. Nobody asked for it just now. */
  reopened?: boolean;
}

/** The chat this tab has open, so that a reload brings it back. */
const openChatKey = (agent: string) => `atomic.ai.openChat:${agent}`;

export const AISidebarContext = createContext<{
  isOpen: boolean;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  contextItems: AIMessageContext[];
  setContextItems: React.Dispatch<React.SetStateAction<AIMessageContext[]>>;
  /** Opens the panel on a new chat and asks. */
  askAI: (ask: AIAsk) => void;
  /** `withoutContext` starts the chat without attaching the current resource. */
  openChat: (subject?: string, options?: { withoutContext?: boolean }) => void;
  pendingChat: PendingChat | undefined;
  clearPendingChat: () => void;
  /** Which chat to reopen after a reload. None for a new chat. */
  rememberOpenChat: (subject?: string) => void;
  pendingAsk: AIAsk | undefined;
  clearPendingAsk: () => void;
}>({
  isOpen: false,
  setIsOpen: () => {},
  contextItems: [],
  setContextItems: () => {},
  // The embedded page in the Flutter app has no provider: asks go to the app.
  askAI: askOnHost,
  openChat: () => {},
  pendingChat: undefined,
  clearPendingChat: () => {},
  rememberOpenChat: () => {},
  pendingAsk: undefined,
  clearPendingAsk: () => {},
});

export const useAISidebar = () => {
  return useContext(AISidebarContext);
};

/**
 * Open state lives in the shared RightPanelContext so the AI sidebar and the
 * Comments panel are mutually exclusive. This provider keeps the boolean
 * isOpen/setIsOpen API the AI components already use.
 */
export const AISidebarContextProvider: React.FC<React.PropsWithChildren> = ({
  children,
}) => {
  const { activePanel, setPanelOpen } = useRightPanel();
  const isOpen = activePanel === 'ai';

  const setIsOpen = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    action => setPanelOpen('ai', action),
    [setPanelOpen],
  );

  const [contextItems, setContextItems] = useState<AIMessageContext[]>([]);
  // Held here rather than delivered directly, because the sidebar may not be
  // mounted yet when the ask is made — the caller opens it in the same breath.
  const [pendingAsk, setPendingAsk] = useState<AIAsk>();
  const [pendingChat, setPendingChat] = useState<PendingChat>();
  const agent = useSettings().agent?.subject;

  const rememberOpenChat = useCallback(
    (subject?: string) => {
      if (!agent) return;

      try {
        if (subject) sessionStorage.setItem(openChatKey(agent), subject);
        else sessionStorage.removeItem(openChatKey(agent));
      } catch {
        // Without storage a reload starts with the panel closed.
      }
    },
    [agent],
  );

  const reopenChat = useEffectEvent(() => {
    if (!agent) return;

    try {
      const subject = sessionStorage.getItem(openChatKey(agent));
      if (!subject) return;
      setPendingChat({ subject, reopened: true });
      setPanelOpen('ai', true);
    } catch {
      // See `rememberOpenChat`.
    }
  });

  useEffect(() => reopenChat(), [agent]);

  // Closing the panel is the end of it. A reload does not run this.
  useEffect(() => {
    if (isOpen) return () => rememberOpenChat();
  }, [isOpen, rememberOpenChat]);

  const openChat = useCallback(
    (subject?: string, options?: { withoutContext?: boolean }) => {
      setPendingAsk(undefined);
      setPendingChat({ subject, withoutContext: options?.withoutContext });
      rememberOpenChat(subject);
      setPanelOpen('ai', true);
    },
    [setPanelOpen, rememberOpenChat],
  );
  const clearPendingChat = useCallback(() => setPendingChat(undefined), []);

  const askAI = useCallback(
    (ask: AIAsk) => {
      if (askOnHost(ask)) return;

      setPendingChat(undefined);
      setPendingAsk(ask);
      rememberOpenChat();
      setPanelOpen('ai', true);
    },
    [setPanelOpen, rememberOpenChat],
  );

  const clearPendingAsk = useCallback(() => setPendingAsk(undefined), []);

  return (
    <AISidebarContext.Provider
      value={{
        isOpen,
        setIsOpen,
        contextItems,
        setContextItems,
        askAI,
        openChat,
        pendingChat,
        clearPendingChat,
        rememberOpenChat,
        pendingAsk,
        clearPendingAsk,
      }}
    >
      {children}
    </AISidebarContext.Provider>
  );
};

export function newContextItem<T extends AIMessageContext>(
  item: Omit<T, 'id'>,
): T {
  return {
    ...item,
    id: crypto.randomUUID() as string,
  } as T;
}
