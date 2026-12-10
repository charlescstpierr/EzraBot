import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../../server/dist/src/admission.js';
import { withMemoryCapabilities } from '../../server/dist/src/memory-ledger.js';
import { ok, openSpace, rid } from '../lib/server.mjs';

const category = 'memory';
const PREFIX = 'ezra-eval';

function memorySpace(context, options = {}) {
  const budgets = { ...DEFAULT_POLICY.budgets, ...(options.budget === null ? {} : { honcho: { callsPerDay: options.budget ?? 100 } }) };
  const s = openSpace(context, { prefix: 'memory', store: { policy: withMemoryCapabilities({ ...DEFAULT_POLICY, budgets }), memory: { workspacePrefix: PREFIX } } });
  const remote = new Map();
  const answer = permit => {
    switch (permit.kind) {
      case 'workspace': return { kind: 'ok', value: { created: true } };
      case 'ingest': {
        const message = { remoteId: `remote_${remote.size + 1}`, workspaceId: permit.workspaceId, sessionId: permit.session, peerId: permit.peerId, text: permit.text, createdAt: s.now() };
        remote.set(message.remoteId, message);
        return { kind: 'ok', value: [message] };
      }
      case 'read': return { kind: 'ok', value: remote.get(permit.remoteId) };
      default: return { kind: 'ok', value: {} };
    }
  };
  const sent = [];
  return Object.assign(s, {
    sent,
    apply: command => s.store.memory.apply({ requestId: rid(), ...command }),
    say: (botId, text) => ok(s.store.dispatch({ type: 'message.send', requestId: rid(), botId, text, attachments: [] })),
    send(requestId) {
      const permit = s.store.memory.begin(requestId);
      if (!permit) return null;
      sent.push(permit);
      s.store.memory.settle(requestId, { kind: permit.kind, result: answer(permit) });
      return permit;
    },
    drain() {
      const permits = [];
      for (let id = s.store.memory.next(); id; id = s.store.memory.next()) permits.push(this.send(id));
      return permits;
    },
    scope: botId => s.store.memory.view().scopes.find(scope => scope.botId === botId),
  });
}
const enable = (m, botId, label) => ok(m.apply({ type: 'memory.enable', botId, label, acknowledged: true }));
const shape = permit => permit && [permit.kind, permit.session ?? null, permit.text ?? null];

export default [
  {
    id: 'memory.consent-before-export', category,
    title: 'Rien ne part vers Honcho avant le consentement ni sans budget ; un message antérieur n’est jamais exporté',
    run(context) {
      const noBudget = memorySpace(context, { budget: null });
      enable(noBudget, 'nova', 'Projet sans budget');
      noBudget.say('nova', 'Message sans budget');
      assert.equal(noBudget.store.memory.next(), null, 'without a honcho budget no request is admitted');

      const m = memorySpace(context);
      m.say('nova', 'AVANT_CONSENTEMENT');
      ok(m.store.dispatch({ type: 'memory.create', requestId: rid(), botId: 'nova', text: 'Mémoire locale privée' }));
      assert.equal(m.store.memory.next(), null, 'before the consent nothing can leave');
      enable(m, 'nova', 'Projet Nova');
      const provisioning = m.drain().map(shape);
      assert.deepEqual(provisioning, [['workspace', null, null], ['session', 'declarations', null], ['session', 'conversation', null]]);
      m.say('nova', 'APRES_CONSENTEMENT');
      assert.deepEqual(m.drain().map(shape), [['ingest', 'conversation', 'APRES_CONSENTEMENT'], ['read', 'conversation', null]]);
      const exported = m.sent.filter(p => p.kind === 'ingest').map(p => p.text);
      assert.deepEqual(exported, ['APRES_CONSENTEMENT'], 'neither the earlier request nor the local memory left');
      assert.deepEqual([m.scope('nova').state, m.scope('nova').messages.verified], ['active', 1]);
      return { provisioning: provisioning.map(([kind, session]) => `${kind}:${session ?? '-'}`), exported };
    },
  },
  {
    id: 'memory.exclusion-and-forget-block-at-once', category,
    title: 'Une exclusion ou un oubli annule une demande déjà réservée : seul le retrait part ensuite',
    run(context) {
      const m = memorySpace(context);
      enable(m, 'nova', 'Projet Nova');
      m.drain();
      const excluded = m.say('nova', 'TEXTE_EXCLU');
      const reserved = m.store.memory.next();
      assert(reserved, 'the ingestion is reserved');
      ok(m.apply({ type: 'memory.exclude', botId: 'nova', target: { kind: 'message', messageId: excluded.messageId } }));
      assert.equal(m.send(reserved), null, 'the reserved ingestion is voided at the last check');
      assert.deepEqual(m.scope('nova').excludedMessageIds, [excluded.messageId]);

      m.say('nova', 'TEXTE_AVANT_OUBLI');
      const beforeForget = m.store.memory.next();
      assert(beforeForget);
      assert.equal(ok(m.apply({ type: 'memory.forget', botId: 'nova', confirmLabel: 'Projet Nova' })).state, 'withdrawal_pending');
      assert.equal(m.send(beforeForget), null, 'a request reserved before the forget never leaves');
      const after = m.drain().map(shape);
      assert.deepEqual(after, [['withdraw', 'declarations', null], ['withdraw', 'conversation', null], ['withdraw', null, null]]);
      assert(!m.sent.some(p => /TEXTE_EXCLU|TEXTE_AVANT_OUBLI/.test(p.text ?? '')), 'no excluded or forgotten text ever left');
      const declare = m.apply({ type: 'memory.declare', botId: 'nova', text: 'Nouvelle déclaration' });
      assert.deepEqual([declare.ok, declare.code], [false, 'invalid_transition'], 'a forgotten memory takes nothing new');
      return { afterForget: after.map(([kind, session]) => `${kind}:${session ?? 'workspace'}`), scope: m.scope('nova').state };
    },
  },
  {
    id: 'memory.private-workspace-per-bot', category,
    title: 'Chaque Bot a son propre espace Honcho : ses messages n’atteignent que le sien, et oublier l’un laisse l’autre intact',
    run(context) {
      const m = memorySpace(context);
      enable(m, 'nova', 'Projet Nova');
      enable(m, 'pixel', 'Projet Pixel');
      m.drain();
      const workspaces = m.sent.filter(p => p.kind === 'workspace').map(p => p.workspaceId);
      assert.equal(new Set(workspaces).size, 2, 'two distinct workspaces');
      for (const id of workspaces) assert.match(id, new RegExp(`^${PREFIX}-[0-9a-f]{24}$`));
      m.say('nova', 'SECRET_NOVA');
      m.say('pixel', 'SECRET_PIXEL');
      m.drain();
      const home = text => m.sent.find(p => p.kind === 'ingest' && p.text === text).workspaceId;
      const nova = home('SECRET_NOVA');
      const pixel = home('SECRET_PIXEL');
      assert.notEqual(nova, pixel);
      assert.deepEqual(m.sent.filter(p => p.workspaceId === nova && p.kind === 'ingest').map(p => p.text), ['SECRET_NOVA']);

      ok(m.apply({ type: 'memory.forget', botId: 'nova', confirmLabel: 'Projet Nova' }));
      m.say('pixel', 'PIXEL_APRES_OUBLI_NOVA');
      const after = m.drain();
      const withdrawals = after.filter(p => p.kind === 'withdraw').map(p => [p.workspaceId, p.session]);
      assert.deepEqual(withdrawals, [[nova, 'declarations'], [nova, 'conversation'], [nova, null]], 'both sessions and the workspace of Nova, nothing else');
      assert(!m.sent.some(p => p.kind === 'withdraw' && p.workspaceId === pixel), 'nothing of Pixel is withdrawn');
      assert.equal(home('PIXEL_APRES_OUBLI_NOVA'), pixel, 'Pixel keeps exporting to its own workspace');
      assert.match(m.scope('nova').state, /^withdrawal_/, 'Nova stays suspended');
      assert.equal(m.scope('pixel').state, 'active');
      return { workspaces: 2, novaState: m.scope('nova').state, pixelState: m.scope('pixel').state };
    },
  },
];
