// @wc-ignore-file
/** What an integration can start an automation on: which records count. */
export interface IntegrationEvent {
  id: string;
  name: string;
  description: string;
  filters: Array<{ property: string; value?: string }>;
}
