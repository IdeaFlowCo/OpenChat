import AsyncStorage from '@react-native-async-storage/async-storage';

const preferenceKey = (userId: string) => `openchat_delivery_reports:${userId}`;

export async function getDeliveryReportsEnabled(userId: string): Promise<boolean> {
  return (await AsyncStorage.getItem(preferenceKey(userId))) === 'enabled';
}

export async function setDeliveryReportsEnabled(userId: string, enabled: boolean): Promise<void> {
  if (enabled) await AsyncStorage.setItem(preferenceKey(userId), 'enabled');
  else await AsyncStorage.removeItem(preferenceKey(userId));
}
