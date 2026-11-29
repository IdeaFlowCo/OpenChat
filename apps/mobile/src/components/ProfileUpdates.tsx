import { useCallback, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import { api, type FeedUpdate } from '../api/client';
import { useTheme } from '../contexts/ThemeContext';
import { getColors } from '../theme/colors';
import { roles, space, type } from '../theme/tokens';
import { Button, Card, SectionLabel } from './ui';

/**
 * Updates on a person's profile (pod phase 3): what they shared to their
 * updates feed that you may read, their public RSS link, and, on someone
 * else's profile, an explicit control to let them read your private updates.
 */
export function ProfileUpdates({ userId, name, isSelf }: { userId: string; name: string; isSelf: boolean }) {
  const r = roles(getColors(useTheme().scheme));
  const generation = useRef(0);
  const [updates, setUpdates] = useState<FeedUpdate[]>([]);
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [readerActive, setReaderActive] = useState(false);
  const [invitedUrl, setInvitedUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useFocusEffect(useCallback(() => {
    const request = ++generation.current;
    void api.getUpdates(userId)
      .then(result => { if (request === generation.current) { setUpdates(result.updates); setFeedUrl(result.publicFeedUrl); } })
      .catch(() => { if (request === generation.current) setUpdates([]); });
    if (!isSelf) {
      void api.listUpdateReaders()
        .then(result => {
          if (request === generation.current) {
            setReaderActive(result.readers.some(reader => reader.readerId === userId && reader.status === 'active'));
          }
        })
        .catch(() => undefined);
    }
    return () => { ++generation.current; };
  }, [userId, isSelf]));

  const copy = async (text: string, label: string) => {
    setMessage(await Clipboard.setStringAsync(text) ? `${label} copied` : 'Clipboard unavailable');
  };
  const invite = async () => {
    setBusy(true); setMessage(null);
    try {
      const result = await api.inviteUpdateReader(userId);
      setInvitedUrl(result.privateFeedUrl);
      setReaderActive(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not invite'); }
    finally { setBusy(false); }
  };
  const revoke = async () => {
    setBusy(true); setMessage(null);
    try {
      await api.revokeUpdateReader(userId);
      setReaderActive(false);
      setInvitedUrl(null);
      setMessage(`${name} can no longer read your private updates`);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not revoke'); }
    finally { setBusy(false); }
  };

  return (
    <>
      <SectionLabel>Updates</SectionLabel>
      <Card>
        <View style={{ gap: space[3] }}>
          {updates.length === 0 ? (
            <Text style={[type.body, { color: r.textSecondary }]}>
              {isSelf ? 'Share a Stream entry to your updates feed to publish it here.' : `No updates from ${name} yet.`}
            </Text>
          ) : updates.map(update => (
            <View key={update.id} accessibilityLabel={`Update: ${update.text}`} style={{ gap: space[1] }}>
              <Text selectable style={[type.body, { color: r.text }]}>{update.text}</Text>
              <Text style={[type.meta, { color: r.textMeta }]}>
                {[update.feed === 'private' ? 'Private' : 'Public', ...update.tags.map(tag => `#${tag}`)].join(' · ')}
              </Text>
            </View>
          ))}
          {feedUrl && <Button label="Copy public feed link (RSS)" variant="ghost" onPress={() => void copy(feedUrl, 'Feed link')} />}
          {!isSelf && (readerActive ? (
            <Button label={`Stop ${name} reading your private updates`} variant="ghost" disabled={busy} onPress={() => void revoke()} />
          ) : (
            <Button label={`Let ${name} read your private updates`} variant="secondary" disabled={busy} onPress={() => void invite()} />
          ))}
          {invitedUrl && (
            <View accessibilityLabel="Private feed link" style={{ gap: space[2] }}>
              <Text style={[type.meta, { color: r.textSecondary }]}>
                {name} can now see your private updates here. For an RSS reader, send them this private link yourself; anyone holding it can read until you stop sharing.
              </Text>
              <Text selectable style={[type.meta, { color: r.text }]}>{invitedUrl}</Text>
              <Button label="Copy private link" variant="ghost" onPress={() => void copy(invitedUrl, 'Private link')} />
            </View>
          )}
          {!!message && <Text accessibilityRole="alert" style={[type.meta, { color: r.textSecondary }]}>{message}</Text>}
        </View>
      </Card>
    </>
  );
}
