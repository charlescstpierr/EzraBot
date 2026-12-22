import React, { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import {
  AccessibilityInfo,
  Animated,
  BackHandler,
  findNodeHandle,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Mascot, useMotion } from './ui';
import { T } from './theme';

/** A view that takes the focus: the first entry of the open menu, or ☰ once it closes. */
export type FocusRef = RefObject<React.ComponentRef<typeof View> | null>;

/** The pages of the phone, as in Muse: five tabs in a floating pill, and the same five at the top of the menu. */
export type Tab = 'chat' | 'waiting' | 'missions' | 'carnet' | 'results';
export const TABS: readonly { id: Tab; label: string; icon: IconName }[] = [
  { id: 'chat', label: 'Fil', icon: 'chat' },
  { id: 'waiting', label: 'À votre tour', icon: 'waiting' },
  { id: 'missions', label: 'Missions', icon: 'missions' },
  { id: 'carnet', label: 'Carnet', icon: 'carnet' },
  { id: 'results', label: 'Résultats', icon: 'results' },
];

const iconPaths = {
  menu: 'M4 7h16M4 12h11M4 17h16',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z',
  waiting: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  missions: 'M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9',
  carnet: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6zM6 3v18M10 8h5M10 12h5',
  results: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  threads: 'M4 5h16v11H8l-4 4zM8 9h8M8 12h5',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4z',
  search: 'M21 21l-5-5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
  plus: 'M12 5v14M5 12h14',
};
type IconName = keyof typeof iconPaths;
function Icon({ name, size = 22, color = '#181818' }: { name: IconName; size?: number; color?: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" accessible={false}>
      <Path d={iconPaths[name]} />
    </Svg>
  );
}

/** The round button at the top left of the Fil that opens the menu. */
export function MenuButton({ open, expanded, buttonRef }: { open(): void; expanded: boolean; buttonRef: FocusRef }) {
  return (
    <Pressable ref={buttonRef} accessibilityRole="button" accessibilityLabel="Ouvrir le menu" aria-expanded={expanded} onPress={open}
      style={({ pressed }) => [st.round, pressed && st.pressed]}>
      <Icon name="menu" />
    </Pressable>
  );
}

/** The floating pill of the five tabs, at the foot of the Fil. A dot on « À votre tour » shows a request waits. */
export function TabBar({ current, waiting, go, bottomInset }: {
  current: Tab; waiting: number; go(tab: Tab): void; bottomInset: number;
}) {
  return (
    <View accessibilityRole="tablist" accessibilityLabel="Onglets" style={[st.dock, { paddingBottom: 10 + bottomInset }]}>
      <View style={st.pill}>
        {TABS.map(tab => {
          const selected = tab.id === current;
          const count = tab.id === 'waiting' ? waiting : 0;
          return (
            <Pressable key={tab.id} accessibilityRole="tab"
              accessibilityLabel={count ? `${tab.label}, ${count} en attente` : tab.label}
              aria-selected={selected} onPress={() => go(tab.id)}
              style={({ pressed }) => [st.tab, (selected || pressed) && st.tabOn]}>
              <Icon name={tab.icon} />
              {count > 0 && <View pointerEvents="none" style={st.dot} />}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

type MenuBot = { id: string; name: string; shape: string; color: string };
/**
 * What the menu shows: the active Bot, the Bots to switch to, the tabs, then « Tous les fils » and the foot.
 * The phone has no thread to create: the foot's round « + » creates a Bot instead.
 */
export function MenuContent({ active, bots, current, waiting, firstRef, openBot, chooseBot, go, threads, settings, search, createBot }: {
  active: MenuBot | undefined; bots: readonly MenuBot[]; current: Tab; waiting: number;
  firstRef: FocusRef;
  openBot(): void; chooseBot(id: string): void; go(tab: Tab): void; threads(): void;
  settings(): void; search(): void; createBot(): void;
}) {
  return (
    <SafeAreaView edges={['top', 'bottom', 'left']} style={st.menu}>
      {active && (
        <Pressable ref={firstRef} accessibilityRole="button" accessibilityLabel={`Page de ${active.name}`} onPress={openBot}
          style={({ pressed }) => [st.activeBot, pressed && st.pressed]}>
          <Mascot shape={active.shape} color={active.color} size={32} />
          <Text numberOfLines={1} style={st.activeName}>{active.name}</Text>
        </Pressable>
      )}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 12 }}>
        <Text accessibilityRole="header" style={st.label}>Bots</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.botRow}>
          {bots.map(bot => {
            const on = bot.id === active?.id;
            return (
              <Pressable key={bot.id} accessibilityRole="button" accessibilityLabel={bot.name} aria-selected={on}
                onPress={() => chooseBot(bot.id)} style={({ pressed }) => [st.botChip, (on || pressed) && st.soft]}>
                <Mascot shape={bot.shape} color={bot.color} size={34} />
                <Text numberOfLines={1} style={[st.botName, on && st.botNameOn]}>{bot.name}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <View style={{ marginTop: 10 }}>
          {TABS.map(tab => {
            const selected = tab.id === current;
            return (
              <Pressable key={tab.id} accessibilityRole="button" accessibilityLabel={tab.label} aria-selected={selected}
                onPress={() => go(tab.id)} style={({ pressed }) => [st.item, (selected || pressed) && st.soft]}>
                <Icon name={tab.icon} />
                <Text style={[st.itemText, selected && { fontWeight: '600' }]}>{tab.label}</Text>
                {tab.id === 'waiting' && waiting > 0 && <Text style={st.count}>{waiting}</Text>}
              </Pressable>
            );
          })}
        </View>
        <View style={st.rule} />
        <Pressable accessibilityRole="button" accessibilityLabel="Tous les fils" onPress={threads}
          style={({ pressed }) => [st.item, pressed && st.soft]}>
          <Icon name="threads" />
          <Text style={st.itemText}>Tous les fils</Text>
        </Pressable>
      </ScrollView>
      <View style={st.foot}>
        <Pressable accessibilityRole="button" accessibilityLabel="Réglages" onPress={settings}
          style={({ pressed }) => [st.round, pressed && st.pressed]}>
          <Icon name="settings" />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Rechercher" onPress={search}
          style={({ pressed }) => [st.search, pressed && st.pressed]}>
          <Icon name="search" size={18} color="#6b6b6b" />
          <Text style={st.searchText}>Rechercher</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Créer un bot" onPress={createBot}
          style={({ pressed }) => [st.round, pressed && st.pressed]}>
          <Icon name="plus" />
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

/**
 * The menu lies under the screen. Opening it slides the screen to the right and shrinks it a little, as in Muse;
 * a touch on the pushed screen, Échap on the web or the Android back button closes it, and the focus goes back to ☰.
 */
export function PushMenu({ open, covered, close, menu, firstRef, returnRef, children }: {
  open: boolean; covered: boolean; close(): void; menu: ReactNode;
  firstRef: FocusRef; returnRef: FocusRef; children: ReactNode;
}) {
  const { width } = useWindowDimensions();
  const motion = useMotion();
  const progress = useRef(new Animated.Value(0)).current;
  const screen = useRef<React.ComponentRef<typeof View>>(null);
  const drawer = useRef<React.ComponentRef<typeof View>>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (motion) Animated.timing(progress, { toValue: open ? 1 : 0, duration: 320, useNativeDriver: Platform.OS !== 'web' }).start();
    else progress.setValue(open ? 1 : 0);
    // On the web, the hidden side leaves the keyboard order.
    if (Platform.OS === 'web') {
      const node = (ref: FocusRef) => ref.current as unknown as HTMLElement | null;
      const screenNode = node(screen), drawerNode = node(drawer);
      if (screenNode) screenNode.inert = open || covered;
      if (drawerNode) drawerNode.inert = !open;
    }
    const target = open ? firstRef : wasOpen.current ? returnRef : null;
    wasOpen.current = open;
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      const node = target.current;
      if (!node) return;
      if (Platform.OS === 'web') (node as unknown as HTMLElement).focus?.();
      else {
        const handle = findNodeHandle(node);
        if (handle) AccessibilityInfo.setAccessibilityFocus(handle);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, covered, motion, progress, firstRef, returnRef]);
  useEffect(() => {
    if (!open) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => { close(); return true; });
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    if (Platform.OS === 'web') window.addEventListener('keydown', key);
    return () => {
      back.remove();
      if (Platform.OS === 'web') window.removeEventListener('keydown', key);
    };
  }, [open, close]);
  const shift = width * 0.8;
  return (
    <View style={st.stage}>
      <View ref={drawer} style={[st.drawer, { width: width * 0.78 }]} pointerEvents={open ? 'auto' : 'none'}
        accessibilityElementsHidden={!open} importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}>
        {menu}
      </View>
      <Animated.View accessibilityElementsHidden={open || covered} importantForAccessibility={open || covered ? 'no-hide-descendants' : 'auto'}
        style={[st.screen, {
          borderRadius: progress.interpolate({ inputRange: [0, 1], outputRange: [0, 32] }),
          transform: [
            { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [0, shift] }) },
            { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.92] }) },
          ],
        }]}>
        <View ref={screen} style={{ flex: 1 }}>{children}</View>
      </Animated.View>
      {open && (
        <Pressable accessibilityRole="button" accessibilityLabel="Fermer le menu" onPress={close}
          style={[st.veil, { left: width * 0.78 }]} />
      )}
    </View>
  );
}

const st = StyleSheet.create({
  stage: { flex: 1, backgroundColor: '#f4f4f4', overflow: 'hidden' },
  drawer: { position: 'absolute', top: 0, bottom: 0, left: 0 },
  screen: { flex: 1, backgroundColor: '#fff', overflow: 'hidden' },
  veil: { position: 'absolute', top: 0, bottom: 0, right: 0 },
  menu: { flex: 1, paddingHorizontal: 14, paddingTop: 10 },
  activeBot: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, paddingHorizontal: 8, borderRadius: 14 },
  activeName: { flexShrink: 1, fontSize: T.title2.fontSize, fontWeight: '700', letterSpacing: T.title2.letterSpacing, color: '#181818' },
  label: { marginTop: 14, marginBottom: 6, marginHorizontal: 8, fontSize: T.footnote.fontSize, fontWeight: '600', color: '#6b6b6b' },
  botRow: { gap: 4 },
  botChip: { width: 64, alignItems: 'center', gap: 2, paddingVertical: 6, borderRadius: 16 },
  botName: { maxWidth: 60, fontSize: T.caption.fontSize, color: '#6b6b6b' },
  botNameOn: { color: '#181818', fontWeight: '600' },
  item: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 44, paddingHorizontal: 12, borderRadius: 14 },
  itemText: { flex: 1, fontSize: T.body.fontSize, color: '#181818' },
  count: { minWidth: 22, paddingHorizontal: 7, borderRadius: 11, overflow: 'hidden', backgroundColor: '#181818', color: '#fff', fontSize: T.caption.fontSize, fontWeight: '700', lineHeight: 20, textAlign: 'center' },
  soft: { backgroundColor: '#e9e9e9' },
  rule: { height: 1, backgroundColor: '#e2e2e2', marginVertical: 10, marginHorizontal: 4 },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingTop: 12, paddingBottom: 10 },
  round: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff', borderWidth: 1, borderColor: '#e5e5e5', boxShadow: '0 4px 18px #00000014' },
  pressed: { backgroundColor: '#ededed' },
  search: { flex: 1, height: 46, borderRadius: 23, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, backgroundColor: '#fff', borderWidth: 1, borderColor: '#e5e5e5', boxShadow: '0 4px 18px #00000014' },
  searchText: { fontSize: T.body.fontSize, color: '#6b6b6b' },
  dock: { paddingHorizontal: 16, paddingTop: 6 },
  pill: { flexDirection: 'row', justifyContent: 'space-between', padding: 6, borderRadius: 30, backgroundColor: '#fff', borderWidth: 1, borderColor: '#e5e5e5', boxShadow: '0 4px 18px #00000014' },
  tab: { flexBasis: 62, flexShrink: 1, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  tabOn: { backgroundColor: '#ececec' },
  dot: { position: 'absolute', top: 9, left: '50%', marginLeft: 7, width: 8, height: 8, borderRadius: 4, backgroundColor: '#d13b30' },
});
