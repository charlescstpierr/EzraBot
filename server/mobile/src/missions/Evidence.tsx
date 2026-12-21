import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { AttemptView } from '../generated/agent-protocol';
import { s } from '../ui';
import { plain } from './present';
import { T } from '../theme';

/** What Mino observed in the folder after an attempt, with its check: never more than the registry recorded. */
export function Evidence({ attempt, compact = false }: { attempt: AttemptView; compact?: boolean }) {
  const observed = attempt.observed;
  return (
    <View style={st.card}>
      {attempt.errorMessage ? <Text style={[s.text, { fontWeight: '600' }]}>{attempt.errorMessage}</Text> : null}
      {!compact && attempt.finalText ? <>
        <Text style={s.label}>Rapport de l’exécutant</Text>
        <Text style={s.text} selectable>{plain(attempt.finalText)}</Text>
      </> : null}
      <Text style={[s.label, { marginTop: 12 }]}>Constaté par Mino dans le dossier</Text>
      {!observed ? <Text style={s.muted}>Vérification en cours…</Text>
        : observed.error ? <Text style={s.muted}>{observed.error}</Text>
          : observed.status.length === 0 ? <Text style={s.muted}>Aucun fichier modifié depuis le dernier commit.</Text>
            : <View style={{ gap: 2 }}>
              {observed.status.slice(0, 12).map(line => <Text key={line} style={st.mono}>{line.slice(0, 2).trim() === '??' ? '+ ' : '✎ '}{line.slice(3)}</Text>)}
              {observed.status.length > 12 && <Text style={s.muted}>et {observed.status.length - 12} autres</Text>}
              {observed.changedDuringAttempt.length > 0 && <Text style={s.muted}>{observed.changedDuringAttempt.length} changement{observed.changedDuringAttempt.length > 1 ? 's' : ''} apparu{observed.changedDuringAttempt.length > 1 ? 's' : ''} pendant cet essai.</Text>}
            </View>}
      {attempt.check && (
        <>
          <Text style={[s.label, { marginTop: 12 }]}>Contrôle</Text>
          <Text style={s.text}>{attempt.check.error ?? (attempt.check.exitCode === 0 ? `✓ « ${attempt.check.command.join(' ')} » réussit` : `✗ « ${attempt.check.command.join(' ')} » échoue (code ${attempt.check.exitCode})`)}</Text>
        </>
      )}
    </View>
  );
}

const st = StyleSheet.create({
  card: { borderWidth: 1, borderColor: '#e5e5e5', borderRadius: 20, padding: 16, marginTop: 16, gap: 6 },
  mono: { fontFamily: 'monospace', fontSize: T.caption.fontSize, lineHeight: T.caption.lineHeight, color: '#000' },
});
