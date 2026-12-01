/** Message provenance helpers. */

export const VISION_CAPTION = 'from Vision';

/**
 * The "from Vision" caption is shown only to the sender, on messages they sent
 * from Vision. Recipients see nothing different.
 */
export function showsVisionCaption(
  message: { senderId?: string | null; provenanceService?: string | null },
  currentUserId: string | null | undefined
): boolean {
  return !!currentUserId && message.senderId === currentUserId && message.provenanceService === 'vision';
}

export type AgentSentFields = {
  senderId?: string | null;
  sentByKind?: string | null;
  sentByAgentName?: string | null;
};

/**
 * Messages an agent sent on its owner's behalf (agent key, Ideaflow connector
 * or connector delegation) carry a server-stamped `sentByKind: 'agent'`; the
 * server derives it from the credential, never from the client. Everyone in
 * the chat sees the label, the owner included.
 */
export function agentSentLabel(
  message: AgentSentFields,
  senderName: string | null | undefined,
  currentUserId: string | null | undefined
): { chip: string; explanation: string } | null {
  if (message.sentByKind !== 'agent') return null;
  const own = !!currentUserId && message.senderId === currentUserId;
  const name = (senderName ?? '').trim().split(/\s+/)[0] || 'This person';
  const agent = message.sentByAgentName?.trim();
  const via = agent ? ` (${agent})` : '';
  return own
    ? {
        chip: 'AI · sent by your agent',
        explanation: `Your agent${via} sent this on your behalf. Everyone in this chat sees it labelled as AI.`,
      }
    : {
        chip: `AI · sent by ${name}’s agent`,
        explanation: `${name}’s agent${via} sent this on ${name}’s behalf using a connected AI tool. ${name} may not have written or reviewed it.`,
      };
}
