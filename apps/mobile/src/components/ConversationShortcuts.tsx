import { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useTheme } from '../contexts/ThemeContext';
import { getColors } from '../theme/colors';
import { space, touchTarget, type } from '../theme/tokens';
import { isUnlinkedEmbed } from '../services/unlinkedEmbed';
import type { NavProp } from '../navigation/types';
import { ConnectAgentLink } from './ConnectAgentLink';
import { MachineAgentLink } from './MachineAgentLink';
import { ContextReviewLink } from './ContextReviewLink';
import { BeeperChatsLink } from './BeeperChatsLink';
import { ImportedChatsLink } from './ImportedChatsLink';

/** Keep the first chat visible; secondary destinations expand only on request. */
export function ConversationShortcuts({ friendRequestCount = 0 }: { friendRequestCount?: number }) {
  const navigation = useNavigation<NavProp<'Conversations'>>();
  const { scheme } = useTheme();
  const c = getColors(scheme);
  const [expanded, setExpanded] = useState(false);
  if (isUnlinkedEmbed()) return null;
  return <View style={{ borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }}>
    <View style={styles.bar}>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={friendRequestCount ? `People, ${friendRequestCount} friend requests` : 'People'} onPress={() => navigation.navigate('Friends', { section: friendRequestCount ? 'requests' : 'friends' })} style={styles.action}>
        <Text style={[type.label, { color: c.primary }]}>People{friendRequestCount ? ` (${friendRequestCount})` : ''}</Text>
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" onPress={() => navigation.navigate('Communities')} style={styles.action}>
        <Text style={[type.label, { color: c.primary }]}>Communities</Text>
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel="More chat tools" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)} style={styles.action}>
        <Text style={[type.label, { color: c.textSecondary }]}>{expanded ? 'Less' : 'More'}</Text>
      </TouchableOpacity>
    </View>
    {expanded && <View accessibilityLabel="Chat tools">
      <ConnectAgentLink />
      <MachineAgentLink />
      <ContextReviewLink />
      <BeeperChatsLink />
      <ImportedChatsLink variant="link" />
    </View>}
  </View>;
}
const styles = StyleSheet.create({
  bar: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: space[2] },
  action: { minHeight: touchTarget, minWidth: touchTarget, paddingHorizontal: space[2], justifyContent: 'center' },
});
