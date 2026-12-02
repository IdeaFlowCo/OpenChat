import { MachineAgentLink } from './MachineAgentLink';
import { isUnlinkedEmbed } from '../services/unlinkedEmbed';
import { ContextReviewLink } from './ContextReviewLink';
import { BeeperChatsLink } from './BeeperChatsLink';
import { ImportedChatsLink } from './ImportedChatsLink';
import { ConnectAgentLink } from './ConnectAgentLink';
/**
 * ConversationList — the list-of-conversations body, factored out so it can
 * be reused by:
 *   - ConversationsScreen (narrow / stack-mode navigation)
 *   - MasterDetailLayout (desktop / side-by-side mode)
 *
 * The renderer is identical in both contexts; the only thing that changes
 * is what happens on press:
 *   - narrow: navigate('Chat', ...) — pushes a Chat screen
 *   - desktop: setActiveConversation(id) — swaps the right pane
 *
 * Hover affordances are wired here (Pressable + onHoverIn/onHoverOut) and
 * are a no-op on native, where pointer events don't fire. We also highlight
 * the active row when an activeId is provided (desktop only — narrow mode
 * passes undefined so no row is "active").
 */

import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useTheme } from '../contexts/ThemeContext';
import { Conversation, CurrentUser } from '../api/client';
import { useChat } from '../contexts/ChatContext';
import { getColors } from '../theme/colors';
import { Avatar } from './Avatar';
import { BotBadge } from './BotBadge';
import {
  getDirectConversationParticipant,
  getDirectConversationTitle,
  getUserDisplayName,
} from '../utils/conversationDisplay';
import { ConversationShortcuts } from './ConversationShortcuts';
import { StoriesStrip } from './StoriesStrip';
import { formatListTime, onlinePresence } from '../utils/listTime';
import type { FeedStory } from '../api/client';
import { useSocialExperience } from '../contexts/SocialExperienceContext';


function getDisplayTitle(conv: Conversation, me: CurrentUser | null): string {
  if (conv.type === 'direct') {
    return getDirectConversationTitle(conv, me, 'Unknown');
  }
  if (conv.title) return conv.title;
  const others = (conv.participants || [])
    .filter(p => p?.user?.id !== me?.userId)
    .map(p => getUserDisplayName(p?.user));
  if (others.length === 0) return 'Group';
  if (others.length <= 2) return others.join(', ');
  return `${others[0]}, ${others[1]} +${others.length - 2}`;
}

interface RowProps {
  item: Conversation;
  isActive: boolean;
  onPress: () => void;
  /** Compact (collapsed-sidebar) mode: render avatar + unread badge only, no
   * name/preview text. On web we add a `title` attr for native hover tooltip. */
  compact?: boolean;
}

function ConversationRow({ item, isActive, onPress, compact }: RowProps) {
  const { scheme } = useTheme();
  const c = getColors(scheme);
  const { currentUser, presence, unreadByConv, typingByConv } = useChat();
  const [hovered, setHovered] = useState(false);

  const title = getDisplayTitle(item, currentUser);
  const other = item.type === 'direct'
    ? getDirectConversationParticipant(item, currentUser)
    : null;
  const unread = unreadByConv.get(item.id) ?? 0;
  const live = other ? presence.get(other.id) : null;
  const typingSet = typingByConv.get(item.id);
  const someoneTyping = typingSet && typingSet.size > 0
    && Array.from(typingSet).some(uid => uid !== currentUser?.userId);

  // Background priority: active > hover > default.
  // desktop-ux-audit: the active row previously used c.bubbleOther, which in
  // LIGHT mode is gray-100 (#f3f4f6) — identical to the surfaceElevated hover
  // wash, so the selected conversation was indistinguishable from a row you
  // merely hovered. Use primaryMuted (a cobalt wash) for the active row so it
  // is clearly distinct from hover in both light + dark, plus a left accent
  // bar below for an unmistakable "this chat is open" marker.
  const rowBg = isActive
    ? c.primaryMuted
    : hovered
      ? c.surfaceElevated
      : 'transparent';

  if (compact) {
    return (
      <Pressable
        onPress={onPress}
        onHoverIn={Platform.OS === 'web' ? () => setHovered(true) : undefined}
        onHoverOut={Platform.OS === 'web' ? () => setHovered(false) : undefined}
        // @ts-ignore — title is a web-only DOM attr; passes through on RN-web
        title={title}
        style={[styles.compactRow, { backgroundColor: rowBg }]}
        accessibilityLabel={title}
      >
        <View>
          <Avatar
            name={item.type === 'direct' ? (other?.name || other?.email || title) : title}
            email={other?.email}
            isBot={other?.isBot}
            presenceStatus={item.type === 'direct' ? onlinePresence(live?.status || other?.presenceStatus) : undefined}
            size={36}
          />
          {unread > 0 && (
            <View style={[styles.compactUnread, { backgroundColor: c.primary, borderColor: c.surface }]}>
              <Text style={[styles.unreadPillText, { color: c.onPrimary }]}>{unread > 9 ? '9+' : String(unread)}</Text>
            </View>
          )}
        </View>
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      onHoverIn={Platform.OS === 'web' ? () => setHovered(true) : undefined}
      onHoverOut={Platform.OS === 'web' ? () => setHovered(false) : undefined}
      style={[styles.row, { borderColor: c.divider, backgroundColor: rowBg }]}
    >
      {isActive && (
        <View
          pointerEvents="none"
          style={[styles.activeAccent, { backgroundColor: c.primary }]}
        />
      )}
      <Avatar
        name={item.type === 'direct' ? (other?.name || other?.email || title) : title}
        email={other?.email}
        isBot={other?.isBot}
        presenceStatus={item.type === 'direct' ? onlinePresence(live?.status || other?.presenceStatus) : undefined}
        size={48}
      />
      <View style={{ flex: 1 }}>
        <View style={styles.rowTop}>
          <View style={styles.titleRow}>
            <Text
              style={[
                styles.rowTitle,
                { color: c.textPrimary, fontWeight: unread > 0 ? '700' : '600' },
              ]}
              numberOfLines={1}
            >
              {title}
            </Text>
            {item.type === 'direct' && <BotBadge isBot={other?.isBot} compact />}
            {item.type === 'direct' && (other?.profileStatus?.emoji || other?.profileStatus?.text) && (
              <Text style={{ color: c.textMetadata, fontSize: 13, flexShrink: 1, marginLeft: 6 }} numberOfLines={1}>
                {`${other.profileStatus.emoji ? other.profileStatus.emoji + ' ' : ''}${other.profileStatus.text || ''}`.trim()}
              </Text>
            )}
          </View>
          <Text style={[styles.rowTime, { color: c.textMetadata }]}>
            {formatListTime(item.lastMessageAt)}
          </Text>
        </View>
        <View style={styles.previewRow}>
          <Text
            style={[
              styles.rowPreview,
              { color: unread > 0 ? c.textPrimary : c.textSecondary, fontWeight: unread > 0 ? '500' : '400' },
            ]}
            numberOfLines={1}
          >
            {someoneTyping ? 'typing…' : (item.lastMessagePreview || (item.type === 'group' ? 'Group conversation' : ''))}
          </Text>
          {unread > 0 && (
            <View style={[styles.unreadPill, { backgroundColor: c.primary }]}>
              <Text style={[styles.unreadPillText, { color: c.onPrimary }]}>{unread > 99 ? '99+' : String(unread)}</Text>
            </View>
          )}
        </View>
      </View>
    </Pressable>
  );
}

export interface ConversationListProps {
  /** Conversation id to highlight as active (desktop only). Undefined in narrow mode. */
  activeId?: string | null;
  /** Called when a row is pressed. */
  onSelect: (conversationId: string) => void;
  /** Rendered above the list when the list is empty. Receives a "start new chat" callback. */
  onStartChat?: () => void;
  /** When true, rows render avatar + unread badge only (used by collapsed sidebar). */
  compact?: boolean;
  onCreateStory?: () => void;
  onOpenStory?: (story: FeedStory) => void;
  onOpenReview?: () => void;
}

export function ConversationList({ activeId, onSelect, onStartChat, compact, onCreateStory, onOpenStory, onOpenReview }: ConversationListProps) {
  const { scheme } = useTheme();
  const c = getColors(scheme);
  const { conversations, conversationsLoaded, refreshConversations } = useChat();
  const { enhanced } = useSocialExperience();
  const [refreshing, setRefreshing] = useState(false);
  const orderedConversations = useMemo(() => [...conversations].sort((a, b) => {
    const aAssistant = a.participants?.some(participant => participant?.user?.id === 'assistant') ? 1 : 0;
    const bAssistant = b.participants?.some(participant => participant?.user?.id === 'assistant') ? 1 : 0;
    return Number(bAssistant) - Number(aAssistant);
  }), [conversations]);

  if (!conversationsLoaded) {
    return (
      <View style={[styles.center, { backgroundColor: c.background }]}>
        <ActivityIndicator color={c.primary} />
      </View>
    );
  }

  return (
    <FlatList
      style={{ backgroundColor: c.background }}
      data={orderedConversations}
      keyExtractor={item => item.id}
      ListHeaderComponent={<>{compact || isUnlinkedEmbed() ? <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{!compact && <ConnectAgentLink />}{!isUnlinkedEmbed() && <MachineAgentLink />}<ContextReviewLink compact={compact} />{!isUnlinkedEmbed() && <BeeperChatsLink compact={compact} />}
{!isUnlinkedEmbed() && <ImportedChatsLink variant={compact ? 'compact' : 'link'} />}</View> : <ConversationShortcuts />}{onCreateStory && onOpenStory && onOpenReview ? (
        <StoriesStrip
          compact={compact}
          onCreate={onCreateStory}
          onOpenStory={onOpenStory}
          onOpenReview={onOpenReview}
        />
      ) : null}</>}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={async () => {
            setRefreshing(true);
            await refreshConversations();
            setRefreshing(false);
          }}
          tintColor={c.primary}
        />
      }
      ListEmptyComponent={
        compact ? (
          <View />
        ) : (
          <View style={styles.empty}>
            <Text style={{ color: c.textPrimary, fontSize: 18, fontWeight: '600', marginBottom: 8 }}>
              No chats yet
            </Text>
            <Text style={{ color: c.textSecondary, textAlign: 'center', paddingHorizontal: 32 }}>
              Tap ＋ in the top-right to start a direct message or create a group.
            </Text>
            {onStartChat && (
              <Pressable
                onPress={onStartChat}
                style={[styles.emptyBtn, { backgroundColor: c.primary }]}
              >
                <Text style={{ color: c.onPrimary, fontWeight: '600' }}>Start a chat</Text>
              </Pressable>
            )}
          </View>
        )
      }
      renderItem={({ item }) => (
        <ConversationRow
          item={item}
          isActive={activeId === item.id}
          onPress={() => onSelect(item.id)}
          compact={compact}
        />
      )}
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
    // @ts-ignore — web-only: rows are clickable, show a pointer cursor.
    cursor: 'pointer',
  },
  // Left accent bar marking the active conversation row (desktop-ux-audit).
  activeAccent: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  titleRow: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  rowTitle: { fontSize: 16, flexShrink: 1 },
  rowTime: { fontSize: 12 },
  previewRow: { flexDirection: 'row', alignItems: 'center', marginTop: 2, gap: 8 },
  rowPreview: { fontSize: 14, flex: 1 },
  unreadPill: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadPillText: { fontSize: 12, fontWeight: '700' },
  compactRow: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    // @ts-ignore — web-only: rows are clickable, show a pointer cursor.
    cursor: 'pointer',
  },
  compactUnread: {
    position: 'absolute',
    top: -2,
    right: -2,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: { alignItems: 'center', paddingTop: 80 },
  emptyBtn: {
    marginTop: 16,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
  },
});
