import { useState } from 'react';
import { AccessibilityInfo, Text, TouchableOpacity, View, type TextStyle } from 'react-native';
import { agentSentLabel, type AgentSentFields } from '../utils/messageProvenance';

/**
 * "AI · sent by Jacob's agent" under a message an agent sent for its owner
 * (server-stamped from the sending credential). Tapping it explains who sent
 * it. Local state, so it works inside memoized message rows.
 */
export function AgentSentChip({
  message,
  senderName,
  currentUserId,
  color,
  textStyle,
}: {
  message: AgentSentFields & { deletedAt?: string | null };
  senderName: string | null | undefined;
  currentUserId: string | null | undefined;
  color: string;
  textStyle: TextStyle;
}) {
  const [open, setOpen] = useState(false);
  const label = message.deletedAt ? null : agentSentLabel(message, senderName, currentUserId);
  if (!label) return null;
  return (
    <View style={{ marginTop: 4 }}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`${label.chip}. ${open ? 'Hide details' : 'Show details'}`}
        accessibilityState={{ expanded: open }}
        testID="agent-sent-chip"
        hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
        onPress={() => {
          const next = !open;
          setOpen(next);
          if (next) AccessibilityInfo.announceForAccessibility?.(label.explanation);
        }}
        style={{ alignSelf: 'flex-start', minHeight: 24, justifyContent: 'center' }}
      >
        <Text style={{ ...textStyle, color, fontWeight: '600' }}>{label.chip}</Text>
      </TouchableOpacity>
      {open && (
        <Text testID="agent-sent-explanation" style={{ ...textStyle, color, marginTop: 2 }}>
          {label.explanation}
        </Text>
      )}
    </View>
  );
}
