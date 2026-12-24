## Unreleased

* While a meeting call fills the screen, the keyboard and a screen reader skip
  the pages behind it.
* Hardening: a link in a chat message is handed to the OS only when it is
  `http`, `https`, `mailto` or `tel` (`launchableLink`); any other scheme
  shows "Could not open". The embedded page stays on its own origin, compared
  as a parsed origin (`isSameOrigin`) rather than by prefix.

## 0.1.0

* Extract the atomic.place assistant screens (home, AI chat, conversations,
  search, resource views, voice, shell) from the app behind `AssistantApi`.
