import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileBot, MobileSnapshot } from './generated/mobile-protocol';
import { BOT_SEGMENTS, phoneBotStatus, type BotSegment } from './bot-page';
import { phonePendingApprovals } from './bot-cards';
import { SegmentIcon } from './BotPage';
import { C } from './theme';
import { Mascot } from './ui';

const SOFT = '#f1f1f3';

/** « de Pixel », « d’Atlas »: the name after « de », elided before a vowel. */
const of = (name: string) => (/^[aeiouyàâäéèêëîïôöùûü]/i.test(name) ? `d’${name}` : `de ${name}`);

/**
 * « Mes Bots » on the phone, as on the PC: a floating card per Bot with what it does now and a shortcut to each
 * segment of its page, then the card that creates a Bot. The phone has no pencil nor microphone on a card: it writes
 * to Mino only, and the threads of the other Bots stay read-only here.
 */
export function BotCards({ snapshot, online, open, create }: {
  snapshot: MobileSnapshot; online: boolean; open(botId: string, segment: BotSegment): void; create(): void;
}) {
  return (
    <View accessibilityLabel="Bots" style={styles.list}>
      {snapshot.bots.map(bot => <BotCard key={bot.id} bot={bot} snapshot={snapshot} online={online} open={open} />)}
      <Pressable accessibilityRole="button" accessibilityLabel="Nouveau Bot" onPress={create}
        style={({ pressed }) => [styles.create, pressed && { backgroundColor: SOFT }]}>
        <Text style={styles.createText}>+  Nouveau Bot</Text>
      </Pressable>
    </View>
  );
}

function BotCard({ bot, snapshot, online, open }: {
  bot: MobileBot; snapshot: MobileSnapshot; online: boolean; open(botId: string, segment: BotSegment): void;
}) {
  const status = phoneBotStatus(snapshot, bot.id, online);
  const pending = phonePendingApprovals(snapshot, bot.id);
  return (
    <View style={styles.card}>
      <Pressable accessibilityRole="button" accessibilityLabel={bot.name}
        accessibilityHint={[status.text, bot.title].filter(Boolean).join('. ')}
        onPress={() => open(bot.id, 'activity')} style={styles.top}>
        <View style={styles.mascot}><Mascot shape={bot.shape} color={bot.color} size={34} /></View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={styles.name}>{bot.name}</Text>
          <View style={styles.state}>
            {status.busy && <View style={[styles.dot, { backgroundColor: status.waiting ? '#ab661e' : '#2d7638' }]} />}
            <Text numberOfLines={1} style={styles.stateText}>{status.text}</Text>
          </View>
          {!!bot.title && <Text numberOfLines={1} style={styles.role}>{bot.title}</Text>}
        </View>
      </Pressable>
      <View style={styles.links}>
        {BOT_SEGMENTS.map(item => {
          const count = item.id === 'approvals' ? pending : 0;
          const name = `${item.label} ${of(bot.name)}`;
          return (
            <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={count ? `${name}, ${count} en attente` : name}
              onPress={() => open(bot.id, item.id)} style={({ pressed }) => [styles.link, pressed && { backgroundColor: C['surface-active'] }]}>
              <SegmentIcon name={item.id} size={18} />
              {count > 0 && <View style={styles.badge}><Text style={styles.badgeText}>{count > 9 ? '9+' : count}</Text></View>}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 12, paddingVertical: 4 },
  card: {
    padding: 12, borderRadius: 20, backgroundColor: C.float,
    shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 11, shadowOffset: { width: 0, height: 4 }, elevation: 3,
  },
  top: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  mascot: { width: 44, height: 44, borderRadius: 22, backgroundColor: SOFT, alignItems: 'center', justifyContent: 'center' },
  name: { fontSize: 15, fontWeight: '700', color: C.foreground },
  state: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  stateText: { fontSize: 12, color: C.foreground, flexShrink: 1 },
  role: { fontSize: 11, color: C['muted-foreground'] },
  links: { flexDirection: 'row', marginTop: 10, padding: 3, borderRadius: 999, backgroundColor: SOFT },
  link: { flex: 1, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 999 },
  badge: { position: 'absolute', top: 2, left: '55%', minWidth: 16, paddingHorizontal: 4, borderRadius: 8, backgroundColor: C.danger },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '700', lineHeight: 16, textAlign: 'center' },
  create: {
    minHeight: 64, borderRadius: 20, borderWidth: 1.5, borderStyle: 'dashed', borderColor: '#88888e',
    alignItems: 'center', justifyContent: 'center',
  },
  createText: { fontSize: 15, fontWeight: '700', color: C.foreground },
});
