// @wc-ignore-file
// Only display data crosses the webview boundary. Search, navigation and
// commands stay in the main window with the current agent and drive.
export interface LauncherRequest {
  session: string;
  revision: number;
  query: string;
  pick?: string;
  /** Selected result in this query, or null when moving onto an action. */
  preview?: string | null;
  selection?: number;
}

/** Only the selected row needs an excerpt. Never transfer resource objects. */
export interface LauncherPreview {
  session: string;
  revision: number;
  preview: string;
  selection: number;
  type?: string;
  meta?: string;
  text?: string;
  items?: string[];
}

export interface LauncherRow {
  id: string;
  kind: 'place' | 'result' | 'chat' | 'aiChat';
  title: string;
  icon?: string;
  heading?: string;
  detail?: string;
  drive?: string;
}

export interface LauncherResults {
  session: string;
  revision: number;
  rows: LauncherRow[];
  error?: string;
  theme: {
    bg: string;
    bg1: string;
    bg2: string;
    text: string;
    textLight: string;
    main: string;
    radius: string;
  };
  placeholder: string;
  recentLabel: string;
}
