import type { HostReply, HostRequest } from './hostStore';

export const CHECK_NO_DATA_MESSAGE: string;

export function answerWithoutData(
  request: HostRequest,
  subjects: { app: string; table?: string },
): HostReply;
