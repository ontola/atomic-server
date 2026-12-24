import type { JSONValue } from '@tomic/react';

export type TemplateContext = {
  driveURL: string;
  serverURL: string;
};

export type Template = {
  rootResourceLocalIDs: string[];
  id: string;
  title: string;
  description: string;
  resources: Record<string, JSONValue>[];
};

export type TemplateFn = (context: TemplateContext) => Template;
