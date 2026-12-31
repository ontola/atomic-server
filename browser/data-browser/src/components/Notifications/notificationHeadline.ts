/**
 * Keep the same wording for live messages, the inbox and individual
 * notifications. `comment`: the notification is about a comment (an assigned
 * comment rather than an assigned row). `documentItem`: an assigned
 * checklist item of the document `on`.
 */
export function notificationHeadline(
  kind: string | undefined,
  who: string,
  on: string,
  count = 1,
  comment = false,
  documentItem = false,
) {
  switch (kind) {
    case 'chat':
      return count === 1
        ? `${who} in ${on}`
        : `${who}: ${count} messages in ${on}`;
    case 'comment':
      return count === 1
        ? `${who} commented on ${on}`
        : `${who}: ${count} comments on ${on}`;
    case 'reply':
      return count === 1
        ? `${who} replied to you in ${on}`
        : `${who}: ${count} replies to you in ${on}`;
    case 'mention':
      return count === 1
        ? `${who} mentioned you in ${on}`
        : `${who}: ${count} mentions of you in ${on}`;
    case 'assigned':
      if (documentItem) return `${who} assigned you something in ${on}`;

      return comment
        ? `${who} assigned you a comment on ${on}`
        : `${who} assigned ${on} to you`;
    case 'access-granted':
      return `${who} shared ${on} with you`;
    default:
      return undefined;
  }
}
