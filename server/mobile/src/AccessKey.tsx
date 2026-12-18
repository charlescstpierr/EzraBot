import React, { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { RemoteError } from './controller';
import { ACCESS_KEY_FALLBACK, registerKey, type AccessKeyClient, type Prepared } from './access-key';
import type { AccessKeyReply } from './generated/mobile-protocol';
import { passkeys } from './passkey';
import { Button, s } from './ui';

const POLL_MS = 5_000;

type KeyView =
  | { kind: 'loading' }
  | { kind: 'unsupported' }
  | { kind: 'key'; reply: Extract<AccessKeyReply, { state: 'absent' | 'pending' | 'valid' }>; message?: string }
  | { kind: 'ready'; prepared: Prepared }
  | { kind: 'working'; status: string };

const failure = (error: unknown) => error instanceof RemoteError ? error.message : 'Connexion au PC interrompue.';
const time = (iso: string) => new Date(iso).toLocaleTimeString('fr-CA', { hour: '2-digit', minute: '2-digit' });

/**
 * The access key of this phone: created here with the phone's own lock, then validated by the owner on the PC or in its
 * terminal after comparing the reference. The phone alone never validates it.
 */
export function AccessKeyCard({ client, onValidated }: { client: AccessKeyClient; onValidated(): void }) {
  const [registration, setRegistration] = useState<Extract<AccessKeyReply, { state: 'registered' }>>();
  const [view, setView] = useState<KeyView>({ kind: 'loading' });
  const load = useCallback(async (message?: string) => {
    if (!await passkeys.supported()) { setView({ kind: 'unsupported' }); return; }
    try {
      setView({ kind: 'key', reply: await client.status(onValidated), ...(message ? { message } : {}) });
    } catch (error) {
      setView({ kind: 'key', reply: { ok: true, state: 'absent' }, message: failure(error) });
    }
  }, [client, onValidated]);
  useEffect(() => { void load(); }, [load]);
  const pending = view.kind === 'key' && view.reply.state === 'pending';
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [pending, load]);

  const prepare = () => {
    setView({ kind: 'working', status: 'Préparation de la clé d’accès…' });
    client.options().then(prepared => setView({ kind: 'ready', prepared }), error => void load(failure(error)));
  };
  const create = (prepared: Prepared) => {
    const created = registerKey(client, passkeys, prepared);
    setView({ kind: 'working', status: 'Confirmez avec Face ID, Touch ID ou le code du téléphone.' });
    created.then(reply => {
      setRegistration(reply);
      setView({ kind: 'key', reply: { ok: true, state: 'pending', expiresAt: reply.expiresAt } });
    }, error => void load(failure(error)));
  };

  return (
    <View style={s.card}>
      <Text style={s.title}>Clé d’accès de ce téléphone</Text>
      {view.kind === 'loading' && <Text style={s.muted}>Lecture de la clé d’accès…</Text>}
      {view.kind === 'unsupported' && <Text style={s.text}>{ACCESS_KEY_FALLBACK}</Text>}
      {view.kind === 'working' && <Text style={s.text} accessibilityLiveRegion="polite">{view.status}</Text>}
      {view.kind === 'ready' && (
        <View>
          <Text style={s.text}>Le téléphone va demander Face ID, Touch ID ou son code. La demande vaut une minute.</Text>
          <Button title="Créer la clé d’accès" solid onPress={() => create(view.prepared)} />
        </View>
      )}
      {view.kind === 'key' && (
        <View>
          {view.message && <Text style={s.text} accessibilityRole="alert">{view.message}</Text>}
          {view.reply.state === 'absent' && (
            <View>
              <Text style={s.text}>
                Avec une clé d’accès, vous confirmez sur ce téléphone une seule prise de main du navigateur d’un fil, sans aller au PC.
                Le propriétaire la valide ensuite sur le PC ou dans le terminal du PC.
              </Text>
              <Button title="Préparer une clé d’accès" onPress={prepare} />
            </View>
          )}
          {view.reply.state === 'pending' && registration?.expiresAt !== view.reply.expiresAt && (
            <Text style={s.text} accessibilityRole="alert">
              Une demande est en attente. Ne la validez pas sans la référence affichée à la création.
              Refusez-la sur le PC ou attendez son expiration à {time(view.reply.expiresAt)} avant de recommencer.
            </Text>
          )}
          {view.reply.state === 'pending' && registration?.expiresAt === view.reply.expiresAt && (
            <View>
              <Text style={s.text}>Référence à comparer :</Text>
              <Text style={[s.heading, { letterSpacing: 2, marginVertical: 8 }]} accessibilityLabel={`Référence ${registration.reference.split('').join(' ')}`}>{registration.reference}</Text>
              <Text style={s.text}>
                Gardez cet écran ouvert. Validez la clé sur la page Téléphones ou dans le terminal du PC seulement si la même référence s’affiche.
                Demande valable jusqu’à {time(view.reply.expiresAt)}.
              </Text>
            </View>
          )}
          {view.reply.state === 'valid' && (
            <Text style={s.text}>
              Clé d’accès validée. Quand le Bot ouvre un navigateur dans un fil, « Confirmer et prendre la main » vous donne
              cette session pour 5 minutes au plus. Le PC peut retirer la clé sur sa page Téléphones.
            </Text>
          )}
        </View>
      )}
    </View>
  );
}
