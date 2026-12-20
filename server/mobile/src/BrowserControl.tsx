import React, { useEffect, useRef, useState } from 'react';
import { AppState, Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RemoteError } from './controller';
import {
  PHONE_KEYS, browserThreads, pressPoint, sessionStatus, startControl, touchToViewport,
  type Acquire, type BrowserControlClient, type ControlView, type PhoneBrowserSession, type Size, type ThreadScope,
} from './browser-control';
import { ACCESS_KEY_FALLBACK, confirmedAcquire, type Prepared } from './access-key';
import { passkeys } from './passkey';
import type { MobileBot, PhoneBrowserGesture } from './generated/mobile-protocol';
import { Button, s } from './ui';
import { T } from './theme';

const LIST_MS = 5_000;
const SLOW_LIST_MS = 30_000;

type ThreadBrowsers =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'refused'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'sessions'; authority: 'permanent' | 'key'; sessions: PhoneBrowserSession[] };

function useThreadBrowsers(client: BrowserControlClient, { botId, threadId }: ThreadScope, enabled: boolean, keyRevision?: number): ThreadBrowsers {
  const [state, setState] = useState<ThreadBrowsers>({ kind: 'loading' });
  useEffect(() => {
    setState({ kind: 'loading' });
    if (!enabled) return;
    const scope = { botId, threadId };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: AbortController | null = null;
    const tick = async () => {
      if (stopped || AppState.currentState !== 'active') return;
      const request = new AbortController();
      abort = request;
      let wait = LIST_MS;
      try {
        const { authority, sessions } = await client.list(scope, request.signal);
        if (request.signal.aborted) return;
        if (!stopped) setState(sessions.length ? { kind: 'sessions', authority, sessions } : { kind: 'none' });
      } catch (error) {
        if (stopped || request.signal.aborted) return;
        const refused = error instanceof RemoteError && error.code === 'browser_control_refused';
        setState(refused ? { kind: 'refused', message: error.message }
          : { kind: 'error', message: error instanceof RemoteError ? error.message : 'Connexion au PC interrompue.' });
        wait = refused || error instanceof RemoteError ? SLOW_LIST_MS : LIST_MS;
      }
      if (!stopped && AppState.currentState === 'active') timer = setTimeout(() => void tick(), wait);
    };
    void tick();
    const sub = AppState.addEventListener('change', next => {
      clearTimeout(timer);
      abort?.abort();
      if (next === 'active') void tick();
    });
    return () => { stopped = true; clearTimeout(timer); abort?.abort(); sub.remove(); };
  }, [client, botId, threadId, enabled, keyRevision]);
  return state;
}

type BrowserProps = { client: BrowserControlClient; online: boolean; keyRevision?: number | undefined };

export function ThreadBrowser({ client, bot, online }: BrowserProps & { bot: MobileBot }) {
  return <ScopedBrowser online={online} client={client} scope={{ botId: bot.id, threadId: bot.id }} />;
}

export function BrowserPicker({ client, bots, online, keyRevision }: BrowserProps & { bots: MobileBot[] }) {
  const [selected, select] = useState<string | null>(null);
  const options = browserThreads(bots);
  const chosen = options.find(option => option.threadId === selected) ?? options.find(option => option.threadId === 'mino') ?? options[0];
  if (!chosen) return null;
  return (
    <View style={{ marginVertical: 12, gap: 8 }}>
      <Text style={s.title}>Navigateur du fil</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator>
        {options.map(option => (
          <Button key={option.threadId} title={option.label} solid={option === chosen} onPress={() => select(option.threadId)} />
        ))}
      </ScrollView>
      <ScopedBrowser keyRevision={keyRevision} online={online} key={chosen.threadId} client={client} scope={{ botId: chosen.botId, threadId: chosen.threadId }} showStatus />
    </View>
  );
}

type Taking = { session: PhoneBrowserSession; acquire?: Acquire };

function ScopedBrowser({ client, scope, showStatus, online, keyRevision }: BrowserProps & { scope: ThreadScope; showStatus?: boolean }) {
  const [taking, setTaking] = useState<Taking | null>(null);
  const [confirming, setConfirming] = useState<PhoneBrowserSession | null>(null);
  const browsers = useThreadBrowsers(client, scope, online && !taking && !confirming, keyRevision);
  if (taking) {
    return <BrowserControlSheet client={client} scope={scope} session={taking.session} acquire={taking.acquire} close={() => setTaking(null)} />;
  }
  if (confirming) {
    return <KeyConfirmSheet client={client} scope={scope} session={confirming} cancel={() => setConfirming(null)}
      start={acquire => { setConfirming(null); setTaking({ session: confirming, acquire }); }} />;
  }
  if (!online) return null;
  if (browsers.kind === 'sessions') {
    const keyed = browsers.authority === 'key';
    return <ThreadBrowserBar sessions={browsers.sessions} keyed={keyed} take={session => keyed ? setConfirming(session) : setTaking({ session })} />;
  }
  if (!showStatus) return null;
  const status = browsers.kind === 'loading' ? 'Connexion au PC…'
    : browsers.kind === 'none' ? 'Aucun navigateur ouvert dans ce fil.' : browsers.message;
  return <Text style={s.muted} accessibilityLiveRegion="polite">{status}</Text>;
}

function ThreadBrowserBar({ sessions, keyed, take }: { sessions: PhoneBrowserSession[]; keyed: boolean; take(session: PhoneBrowserSession): void }) {
  return (
    <View style={styles.bar}>
      {sessions.map(session => (
        <View key={`${session.sessionId}:${session.instance}`} style={[styles.barRow, keyed && styles.keyRow]}>
          <View style={keyed ? undefined : { flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={styles.barTitle}>Navigateur du fil{session.host ? ` · ${session.host}` : ''}</Text>
            <Text style={s.muted}>{sessionStatus(session)}</Text>
          </View>
          <Button
            title={session.mine ? 'Reprendre l’écran' : keyed ? 'Confirmer et prendre la main' : 'Prendre la main'}
            label={`${keyed && !session.mine ? 'Confirmer avec la clé d’accès et prendre' : 'Prendre'} la main sur le navigateur du fil${session.host ? `, ${session.host}` : ''}`}
            disabled={session.mode === 'control' && !session.mine || session.mode === 'pausing_agent'}
            onPress={() => take(session)}
          />
        </View>
      ))}
    </View>
  );
}

type Confirming = { kind: 'checking' } | { kind: 'ready'; prepared: Prepared } | { kind: 'refused'; message: string };

function KeyConfirmSheet({ client, scope, session, cancel, start }: {
  client: BrowserControlClient; scope: ThreadScope; session: PhoneBrowserSession; cancel(): void; start(acquire: Acquire): void;
}) {
  const insets = useSafeAreaInsets();
  const [state, setState] = useState<Confirming>({ kind: 'checking' });
  const { botId, threadId } = scope;
  const { sessionId, instance } = session;
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      if (!await passkeys.supported()) { setState({ kind: 'refused', message: ACCESS_KEY_FALLBACK }); return; }
      try {
        const prepared = await client.confirmOptions({ botId, threadId }, { sessionId, instance }, abort.signal);
        if (!abort.signal.aborted) setState({ kind: 'ready', prepared });
      } catch (error) {
        if (!abort.signal.aborted) setState({ kind: 'refused', message: error instanceof RemoteError ? error.message : 'Connexion au PC interrompue.' });
      }
    })();
    return () => abort.abort();
  }, [client, botId, threadId, sessionId, instance]);
  return (
    <Modal visible animationType="none" onRequestClose={cancel}>
      <View style={[styles.page, { paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8, gap: 12 }]}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={[s.heading, { flex: 1 }]}>Confirmer la prise de main</Text>
          <Button title="Annuler" label="Annuler et laisser la main au Bot" onPress={cancel} />
        </View>
        {state.kind === 'checking' && <Text style={s.text} accessibilityLiveRegion="polite">Le PC prépare la confirmation…</Text>}
        {state.kind === 'refused' && <Text style={s.text} accessibilityRole="alert">{state.message}</Text>}
        {state.kind === 'ready' && (
          <View style={{ gap: 12 }}>
            <Text style={s.text}>
              Navigateur du fil{session.host ? ` · ${session.host}` : ''}. Votre clé d’accès confirme cette seule session, pour 5 minutes au plus.
              Le téléphone demande Face ID, Touch ID ou son code. Cette demande vaut une minute.
            </Text>
            <Button title="Confirmer avec la clé d’accès" label="Confirmer avec la clé d’accès et prendre la main" solid
              onPress={() => start(confirmedAcquire(client, passkeys, state.prepared))} />
          </View>
        )}
      </View>
    </Modal>
  );
}

function BrowserControlSheet({ client, scope, session, acquire, close }: {
  client: BrowserControlClient; scope: ThreadScope; session: PhoneBrowserSession; acquire?: Acquire | undefined; close(): void;
}) {
  const insets = useSafeAreaInsets();
  const [view, setView] = useState<ControlView>({ kind: 'acquiring', status: 'Le Bot termine son action. La main vous revient dans un instant.' });
  const [box, setBox] = useState<Size>({ width: 0, height: 0 });
  const [text, setText] = useState('');
  const hold = useRef<ReturnType<typeof startControl> | null>(null);
  const { botId, threadId } = scope;
  const { sessionId, instance } = session;
  useEffect(() => {
    const control = startControl({ client, scope: { botId, threadId }, session: { sessionId, instance }, onChange: setView, ...(acquire ? { acquire } : {}) });
    hold.current = control;
    const sub = AppState.addEventListener('change', next => {
      if (next !== 'active') control.end('Contrôle interrompu en arrière-plan.');
    });
    return () => { sub.remove(); control.stop(); hold.current = null; };
  }, [client, botId, threadId, sessionId, instance, acquire]);

  const control = view.kind === 'control' ? view : null;
  const frame = control?.frame;
  const send = (gesture: PhoneBrowserGesture, done: string) => hold.current?.send(gesture, done) ?? Promise.resolve(false);
  const tap = (event: GestureResponderEvent) => {
    if (!control?.frame) return;
    const pressed = pressPoint(event.nativeEvent);
    const point = pressed && touchToViewport(pressed, box, control.frame, control.viewport);
    if (!point) return;
    void send({ kind: 'tap', x: point.x, y: point.y }, `Toucher envoyé (${Math.round(point.x)}, ${Math.round(point.y)}).`);
  };
  const typeText = () => {
    const value = text;
    if (value) void send({ kind: 'text', text: value }, 'Texte envoyé.').then(sent => { if (sent) setText(current => current === value ? '' : current); });
  };
  const leave = () => {
    hold.current?.end('Vous avez rendu la main au Bot.');
    close();
  };
  return (
    <Modal visible animationType="none" onRequestClose={leave}>
      <View style={[styles.page, { paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8 }]}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={[s.heading, { flex: 1 }]} numberOfLines={1}>Navigateur du fil</Text>
          <Button title={control ? 'Rendre la main' : 'Fermer'} label={control ? 'Rendre la main au Bot et fermer' : 'Fermer'} solid={!!control} onPress={leave} />
        </View>
        <Text accessibilityLiveRegion="polite" accessibilityRole={view.kind === 'ended' ? 'alert' : 'text'} style={[s.text, styles.status]}>
          {session.host ? `${session.host} · ` : ''}{view.status}
        </Text>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
          {view.kind !== 'ended' && <View style={styles.frame} onLayout={(event: LayoutChangeEvent) => setBox({ width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height })}>
            {frame
              ? <Image accessibilityIgnoresInvertColors source={{ uri: `data:image/png;base64,${frame.png}` }} resizeMode="contain" style={StyleSheet.absoluteFill} />
              : <Text style={[s.muted, { textAlign: 'center', color: '#d4d4d4' }]}>{view.kind === 'acquiring' ? 'Connexion au navigateur…' : 'Aucune image.'}</Text>}
            {control?.frame && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Page du navigateur. Touchez un endroit pour y cliquer."
                accessibilityHint="Le toucher part vers le navigateur isolé du PC."
                disabled={control.gestureInFlight}
                onPress={tap}
                style={StyleSheet.absoluteFill}
              />
            )}
          </View>}
          {control && (
            <View>
              <View style={styles.keys}>
                {PHONE_KEYS.map(item => (
                  <Pressable key={item.key} accessibilityRole="button" accessibilityLabel={item.spoken} disabled={control.gestureInFlight}
                    onPress={() => void send({ kind: 'key', key: item.key }, `${item.spoken} : envoyé.`)}
                    style={[styles.key, control.gestureInFlight && { opacity: 0.4 }]}>
                    <Text style={styles.keyText}>{item.label}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={[s.row, { marginTop: 8 }]}>
                <TextInput
                  accessibilityLabel="Texte à saisir dans la page"
                  placeholder="Texte pour le champ actif"
                  value={text}
                  onChangeText={setText}
                  onSubmitEditing={typeText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={2000}
                  style={[styles.input, { flex: 1 }]}
                />
                <Button title="Saisir" label="Saisir ce texte dans la page" disabled={control.gestureInFlight || !text} onPress={typeText} />
              </View>
              <Text style={[s.muted, { marginTop: 8 }]}>
                Touchez d’abord un champ de la page, puis saisissez le texte. Le Bot reprend la main quand vous la rendez.
              </Text>
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  bar: { paddingHorizontal: 16, paddingTop: 6, gap: 6 },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, borderColor: '#e5e5e5', borderRadius: 18, paddingVertical: 8, paddingHorizontal: 12, backgroundColor: '#fafafa' },
  keyRow: { flexDirection: 'column', alignItems: 'stretch' },
  barTitle: { fontSize: T.subhead.fontSize, fontWeight: '600', color: '#111' },
  page: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 12, width: '100%', maxWidth: 900, alignSelf: 'center' },
  status: { marginVertical: 8 },
  frame: { width: '100%', aspectRatio: 1280 / 800, backgroundColor: '#111', borderRadius: 12, overflow: 'hidden', justifyContent: 'center' },
  keys: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  key: { minWidth: 56, minHeight: 44, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, borderColor: '#d4d4d4', alignItems: 'center', justifyContent: 'center' },
  keyText: { fontSize: T.body.fontSize, color: '#111' },
  input: { minHeight: 44, borderWidth: 1, borderColor: '#d4d4d4', borderRadius: 12, paddingHorizontal: 12, fontSize: T.body.fontSize, color: '#111' },
});
