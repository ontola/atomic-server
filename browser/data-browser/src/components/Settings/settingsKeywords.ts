/**
 * Extra search words per top-level settings section, keyed by its `?section=`
 * id. One list, read by the settings page's own search and by the ⌘K
 * palette's settings actions, so both find the same section for the same word.
 *
 * Plain words, not UI text: English plus the Dutch words people type for
 * signing in and out, since the section labels themselves are translated.
 */
export const settingsKeywords = {
  profile:
    'profile account name avatar picture user agent sign out log out logout login log in sign in uitloggen afmelden inloggen aanmelden switch account add another account other accounts wisselen ander account toevoegen',
  account:
    'security account check recovery passkey backup agent secret connected apps and keys api key token script sleutel sleutels mcp device lock idle forget email recovery herstel e-mail',
  drive:
    'drive drives switch current my drives recently visited open url did new private remove delete',
  sync: 'sync devices device backup paired pairing connect another device local database restore offline atomic.place account cloud vault cloud server hosting plan subscription abonnement credits email',
  appearance:
    'appearance theme thema dark donker light licht color colour kleur taal sidebar icons pictures avatars language locale panels messages favorites shared with me templates ontology aichats apps hide templates',
  accessibility:
    'accessibility enable disable page transition animations view transitions motion',
  notifications: 'notify notifications alerts messages comments replies push',
  ai: 'ai enable features token usage panel sidebar openrouter ollama mcp server generative model chat provider api key local agents skills default voice microphone speech stt transcription privacy retention zdr generate titles follow up prompts temperature context tools system prompt content references transport headers',
  apps: 'integration proxy catalog marketplace marketplaces server url experimental apps plugins',
} as const;

export type SettingsSectionKey = keyof typeof settingsKeywords;
