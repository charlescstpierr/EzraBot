import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { phoneRoutineActions, type MobileBot, type MobileSnapshot } from './generated/mobile-protocol';
import type { BrowserControlClient } from './browser-control';
import { ThreadBrowser } from './BrowserControl';
import { Profile, type Dispatch, type LoadPinnedCatalog } from './details';
import { Button, Mascot, s, useMotion } from './ui';
import {
  BOT_SEGMENTS, phoneActivityRows, phoneApprovalRows, phoneBotStatus, phoneMemoryRows, phoneRoutineRows, shortDate,
  type BotSegment, type PhoneBotRow, type Tone,
} from './bot-page';
import { T } from './theme';

/** Lucide outlines, the same icons as the PC page. */
const PATHS: Record<BotSegment | 'pencil' | 'close' | 'back' | 'bolt', string> = {
  activity: '<path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
  approvals: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  browser: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  routines: '<path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h5"/><path d="M17.5 17.5 16 16.3V14"/><circle cx="16" cy="16" r="6"/>',
  memory: '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .131-5.354 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  bolt: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
};

function Icon({ name, size = 20, color = '#000', fill = 'none' }: { name: keyof typeof PATHS; size?: number; color?: string; fill?: string }) {
  const xml = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${fill}" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PATHS[name]}</svg>`;
  return <SvgXml xml={xml} width={size} height={size} />;
}

const TONES: Record<Tone, { color: string; background: string }> = {
  success: { color: '#245c2d', background: '#eef7ef' },
  danger: { color: '#8a2525', background: '#fdf1ef' },
  waiting: { color: '#3d46a8', background: '#ececf8' },
  active: { color: '#3d46a8', background: '#ececf8' },
  neutral: { color: '#5c5c63', background: '#f1f1f2' },
};

function BadgeMark({ badge }: { badge: NonNullable<PhoneBotRow['badge']> }) {
  const tone = TONES[badge.tone];
  return (
    <View style={[styles.badge, { backgroundColor: tone.background }]}>
      <View style={[styles.badgeDot, { backgroundColor: tone.color }]} />
      <Text style={[styles.badgeText, { color: tone.color }]}>{badge.label}</Text>
    </View>
  );
}

/** The icon of a segment, for the shortcuts of a Bot's card. */
export function SegmentIcon({ name, size }: { name: BotSegment; size?: number }) {
  return <Icon name={name} size={size} />;
}

function RoundButton({ icon, label, onPress }: { icon: keyof typeof PATHS; label: string; onPress(): void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={styles.round} hitSlop={6}>
      <Icon name={icon} size={18} />
    </Pressable>
  );
}

const EMPTY: Record<Exclude<BotSegment, 'browser'>, (name: string) => string> = {
  activity: name => `${name} n’a encore rien fait. Ses demandes et leurs résultats s’afficheront ici.`,
  approvals: name => `Aucune publication de ${name} à approuver.`,
  routines: name => `${name} n’a aucune routine. Elles se créent sur l’ordinateur.`,
  memory: name => `${name} n’a encore aucun souvenir.`,
};

/**
 * The page of one Bot, as in Muse: its mascot in a round, what it does now, and five icon segments over the data the
 * PC already sends to the phone. The pencil opens the settings editor that already exists.
 */
export function BotPage({ bot, snapshot, send, pinnedCatalog, online, browser, openWork, initialSegment = 'activity', editable = true }: {
  bot: MobileBot; snapshot: MobileSnapshot; send: Dispatch; pinnedCatalog: LoadPinnedCatalog; online: boolean; browser: BrowserControlClient; openWork(id: string): void;
  /** The segment shown first, for a shortcut of the Bot's card. */
  initialSegment?: BotSegment;
  /** The phone edits Mino only: the page of another Bot shows no pencil and no way to its settings. */
  editable?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [segment, setSegment] = useState<BotSegment>(initialSegment);
  const [openId, setOpenId] = useState<string | null>(null);
  if (editing)
    return (
      <View>
        <View style={styles.bar}><RoundButton icon="back" label={`Revenir à la page de ${bot.name}`} onPress={() => setEditing(false)} /></View>
        <Profile bot={bot} snapshot={snapshot} online={online} send={send} pinnedCatalog={pinnedCatalog} />
      </View>
    );
  const status = phoneBotStatus(snapshot, bot.id, online);
  let rows: PhoneBotRow[] = [];
  if (segment === 'activity') rows = phoneActivityRows(snapshot, bot.id);
  else if (segment === 'approvals') rows = phoneApprovalRows(snapshot, bot.id);
  else if (segment === 'routines') rows = phoneRoutineRows(snapshot, bot.id);
  else if (segment === 'memory') rows = phoneMemoryRows(bot);
  const current = BOT_SEGMENTS.find(item => item.id === segment) ?? BOT_SEGMENTS[0];
  // The sheet reads its line again on each snapshot, so a state that changes on the PC shows at once.
  const open = rows.find(row => row.id === openId) ?? null;
  const close = () => setOpenId(null);
  return (
    <View>
      <View style={styles.identity}>
        <View style={styles.big}>
          <Mascot shape={bot.shape} color={bot.color} size={76} alive={online} />
          {editable && (
            <Pressable accessibilityRole="button" accessibilityLabel={`Modifier la forme, la couleur et les réglages de ${bot.name}`}
              onPress={() => setEditing(true)} style={styles.pen} hitSlop={6}>
              <Icon name="pencil" size={16} />
            </Pressable>
          )}
        </View>
        <Text accessibilityRole="header" style={styles.name}>{bot.name}</Text>
        {!!bot.title && <Text style={styles.role}>{bot.title}</Text>}
        <View style={styles.state} accessibilityLiveRegion="polite">
          <View style={[styles.bolt, { backgroundColor: online && !status.busy ? '#2f7a3a' : '#8e8e93' }]}>
            <Icon name="bolt" size={12} color="#fff" fill="#fff" />
          </View>
          <Text style={styles.stateText}>{status.text}</Text>
        </View>
      </View>
      <View style={styles.segments} accessibilityRole="tablist" accessibilityLabel={`Sections de ${bot.name}`}>
        {BOT_SEGMENTS.map(item => {
          const selected = item.id === segment;
          return (
            <Pressable key={item.id} accessibilityRole="tab" accessibilityLabel={item.label} accessibilityState={{ selected }}
              onPress={() => setSegment(item.id)} style={[styles.segment, selected && styles.segmentOn]}>
              <Icon name={item.id} size={19} color={selected ? '#000' : '#5c5c63'} />
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.section}>{current.label}</Text>
      {segment === 'browser' ? (
        <View>
          <Text style={styles.note}>Le navigateur de {bot.name}. Chaque clic ou texte du Bot attend votre accord.</Text>
          <ThreadBrowser online={online} client={browser} bot={bot} />
        </View>
      ) : rows.length === 0 ? (
        <Empty segment={segment} bot={bot} edit={editable ? () => setEditing(true) : null} />
      ) : (
        rows.map(row => <Row key={row.id} row={row} icon={segment} open={() => setOpenId(row.id)} />)
      )}
      {segment === 'approvals' && <Text style={styles.note}>Les actions sur vos services s’approuvent sur l’ordinateur.</Text>}
      {segment === 'memory' && bot.memoryScope && (
        <Text style={styles.note}>La mémoire de {bot.name} est gérée par Honcho sur l’ordinateur.</Text>
      )}
      {open && (
        <DetailSheet row={open} close={close} send={send}
          openWork={open.workId ? () => { const id = open.workId; close(); if (id) openWork(id); } : null}
          edit={open.memory && editable ? () => { close(); setEditing(true); } : null} />
      )}
    </View>
  );
}

function Empty({ segment, bot, edit }: { segment: Exclude<BotSegment, 'browser'>; bot: MobileBot; edit: (() => void) | null }) {
  return (
    <View style={styles.empty}>
      <Icon name={segment} size={22} color="#5c5c63" />
      <Text style={styles.emptyText}>{EMPTY[segment](bot.name)}</Text>
      {segment === 'memory' && !bot.memoryScope && edit && <Button title="Ajouter un souvenir" onPress={edit} />}
    </View>
  );
}

function Row({ row, icon, open }: { row: PhoneBotRow; icon: BotSegment; open(): void }) {
  const date = row.date ? shortDate(row.date) : '';
  return (
    <Pressable accessibilityRole="button" accessibilityHint="Ouvre le détail" onPress={open} style={styles.row}>
      <View style={styles.rowIcon}><Icon name={icon} size={17} color="#5c5c63" /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.rowTitle}>{row.title}</Text>
        <Text style={styles.rowMuted}>{row.detail}</Text>
        {!!date && <Text style={styles.rowMuted}>{row.dateLabel ? `${row.dateLabel} : ` : ''}{date}</Text>}
      </View>
      {row.badge && <BadgeMark badge={row.badge} />}
    </Pressable>
  );
}

/** The detail of one line, in a sheet at the bottom of the screen. « Fermer », the back gesture and Échap close it. */
function DetailSheet({ row, close, send, openWork, edit }: {
  row: PhoneBotRow; close(): void; send: Dispatch; openWork: (() => void) | null; edit: (() => void) | null;
}) {
  const motion = useMotion();
  const date = row.date ? shortDate(row.date) : '';
  return (
    <Modal visible transparent animationType={motion ? 'slide' : 'none'} onRequestClose={close}>
      {/* The dim area closes the sheet to a touch; it stays apart from the sheet, so a screen reader reads each line. */}
      <View style={s.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} importantForAccessibility="no" onPress={close} />
        <View style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.grab} />
          <View style={styles.sheetTop}>
            {row.badge ? <BadgeMark badge={row.badge} /> : <View />}
            <RoundButton icon="close" label="Fermer" onPress={close} />
          </View>
          <Text accessibilityRole="header" style={styles.sheetTitle}>{row.title}</Text>
          {row.body !== row.title && <Text style={s.text}>{row.body}</Text>}
          <Text style={styles.rowMuted}>{row.detail}</Text>
          {!!date && <Text style={styles.rowMuted}>{row.dateLabel ? `${row.dateLabel} : ` : ''}{date}</Text>}
          <View style={{ marginTop: 12, gap: 4 }}>
            {openWork && <Button solid title="Ouvrir le résultat" onPress={openWork} />}
            {edit && <Button title="Modifier dans les réglages" onPress={edit} />}
            {row.routine && phoneRoutineActions(row.routine).map(action => (
              <Button key={action} title={action === 'pause' ? 'Mettre en pause' : 'Reprendre'} onPress={() => {
                const routineId = row.routine?.id;
                if (!routineId) return;
                void send(action === 'pause' ? { type: 'routine.pause', routineId } : { type: 'routine.resume', routineId });
                close();
              }} />
            ))}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', justifyContent: 'flex-start', marginBottom: 8 },
  round: { width: 38, height: 38, borderRadius: 19, backgroundColor: '#f1f1f2', alignItems: 'center', justifyContent: 'center' },
  identity: { alignItems: 'center', paddingTop: 4 },
  big: {
    width: 104, height: 104, borderRadius: 52, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#e4e4e7', shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 4,
  },
  pen: {
    position: 'absolute', right: -2, bottom: 2, width: 36, height: 36, borderRadius: 18, backgroundColor: '#fff', borderWidth: 1, borderColor: '#e4e4e7',
    alignItems: 'center', justifyContent: 'center', shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 3,
  },
  name: { fontSize: T.title2.fontSize, fontWeight: '700', color: '#000', marginTop: 12 },
  role: { fontSize: T.subhead.fontSize, color: '#5c5c63', marginTop: 2 },
  state: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  bolt: { width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  stateText: { fontSize: T.subhead.fontSize, fontWeight: '600', color: '#000' },
  segments: {
    flexDirection: 'row', marginTop: 18, marginBottom: 6, padding: 4, borderRadius: 24, backgroundColor: '#fff', borderWidth: 1, borderColor: '#e4e4e7',
    shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2,
  },
  segment: { flex: 1, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  segmentOn: { backgroundColor: '#ececee' },
  section: { fontSize: T.headline.fontSize, fontWeight: '700', color: '#000', marginTop: 12, marginBottom: 4 },
  note: { fontSize: T.subhead.fontSize, lineHeight: T.subhead.lineHeight, color: '#5c5c63', marginVertical: 8 },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 24, paddingHorizontal: 12 },
  emptyText: { fontSize: T.subhead.fontSize, lineHeight: T.subhead.lineHeight, color: '#5c5c63', textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 10, minHeight: 44 },
  rowIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#f1f1f2', alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontSize: T.subhead.fontSize, fontWeight: '600', color: '#000', lineHeight: T.subhead.lineHeight },
  rowMuted: { fontSize: T.footnote.fontSize, color: '#5c5c63', lineHeight: T.footnote.lineHeight },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3 },
  badgeDot: { width: 7, height: 7, borderRadius: 4 },
  badgeText: { fontSize: T.footnote.fontSize, fontWeight: '600' },
  sheet: { margin: 8, backgroundColor: '#fff', borderRadius: 30, paddingHorizontal: 20, paddingTop: 18, paddingBottom: 24 },
  grab: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: '#e4e4e7', marginTop: -8, marginBottom: 12 },
  sheetTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  sheetTitle: { fontSize: T.title3.fontSize, fontWeight: '700', color: '#000', marginTop: 14, marginBottom: 6 },
});
