import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { until } from './fixtures/channel-fakes.js';
import { ACCOUNT_A, FETCH_EMAILS, SEND_EMAIL } from './fixtures/fake-composio.js';
import {
  BOT, HTTP_ENGINES, MARK, READ, allowByRule, ask, gate, grant, grantsOf, openLab, repliesOf, revoke, settled, workState, type Lab, type ModelAnswer,
} from './fixtures/grant-lab.js';
import { UNDO_V35 } from './fixtures/undo-v35.js';

const BEFORE = 'REPONSE_AVANT_LECTURE';
const QUOTE = 'CITATION_COURRIEL';
const REWORDED = 'REFORMULATION_COURRIEL';
const AFTER = 'REPONSE_APRES_RETRAIT';
const NEXT = 'Question suivante';

type Bench = Lab & { steps: ModelAnswer[] };
async function bench(t: TestContext, options: Omit<NonNullable<Parameters<typeof openLab>[1]>, 'steps'> = {}): Promise<Bench> {
  const steps: ModelAnswer[] = [];
  return Object.assign(await openLab(t, { ...options, steps }), { steps });
}

/** One whole request of the person, answered by these model steps. Gives back what reached the model. */
async function turn(lab: Bench, text: string, steps: ModelAnswer[], asked: Parameters<typeof ask>[2] = {}) {
  const from = lab.model.requests.length;
  lab.steps.push(...steps);
  const workId = ask(lab, text, asked);
  await settled(lab);
  return { workId, sent: lab.model.requests.slice(from).join('\n') };
}

async function command(lab: Lab, body: Record<string, unknown>) {
  const response = await lab.desk.route({ method: 'POST', route: 'commands', query: new URLSearchParams(), body: { requestId: randomUUID(), ...body } });
  assert(response);
  assert(!('page' in response));
  const answer = 'outcome' in response ? response.outcome : response.body;
  return { status: response.status, body: answer as { ok: boolean; replayed?: boolean; code?: string; message?: string; result?: Record<string, unknown> } };
}
async function accepted(lab: Lab, body: Record<string, unknown>) {
  const answer = await command(lab, body);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
}
const grantOf = (lab: Lab, slug = READ, botId = BOT) => {
  const found = grantsOf(lab.store, botId).find(candidate => candidate.toolSlug === slug);
  assert(found);
  return found.id;
};
type Pending = { grantId: string; botId: string; toolSlug: string; toolkit: string; accountAlias: string; replies: number };
const pendingOf = (lab: Lab) => (lab.store.tools.view({ state: 'ready' }) as unknown as { withdrawals?: Pending[] }).withdrawals ?? [];
const decide = (lab: Lab, reuse: 'keep' | 'exclude', grantIds: string[]) => accepted(lab, { type: 'tools.replies.decide', botId: BOT, grantIds, reuse });

const PATHS = {
  'retrait individuel': (lab: Lab, reuse?: 'keep' | 'exclude') => {
    const grantId = grantOf(lab);
    return accepted(lab, { type: 'tools.revoke', botId: BOT, grantId, ...(reuse ? { priorReplies: { reuse, grantIds: [grantId] } } : {}) });
  },
  'réglage personnalisé': (lab: Lab, reuse?: 'keep' | 'exclude') => {
    const grantIds = [grantOf(lab)];
    return accepted(lab, { type: 'tools.grant', botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: [SEND_EMAIL.slug], ...(reuse ? { priorReplies: { reuse, grantIds } } : {}) });
  },
  'préréglage après une nouvelle version de l’outil': (lab: Lab, reuse?: 'keep' | 'exclude') => {
    const grantIds = [grantOf(lab)];
    lab.provider.tools = lab.provider.tools.map(tool => tool.slug === READ ? { ...FETCH_EMAILS, version: '20260303_00' } : tool);
    return accepted(lab, { type: 'tools.grant', botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: [READ], grantScope: 'read_only', ...(reuse ? { priorReplies: { reuse, grantIds } } : {}) });
  },
} as const;
const withdraw = PATHS['retrait individuel'];

/** Before the read, the read with its quote, then a rewording without any link to the read. */
async function quotedThread(lab: Bench, asked: Parameters<typeof ask>[2] = {}) {
  if (!grantsOf(lab.store).length) {
    grant(lab.store, [READ]);
    allowByRule(lab.store);
  }
  await turn(lab, 'Question sans lecture', [{ reply: BEFORE }], asked);
  const read = await turn(lab, 'Lis mes courriels', [{ tools: [READ] }, { reply: `Voici : ${QUOTE}` }], asked);
  await turn(lab, 'Redis-le autrement', [{ reply: REWORDED }], asked);
  return read;
}
const stopReason = (lab: Lab, workId: string) => lab.store.view().works.find(work => work.id === workId)?.attempt?.error ?? '';
const carries = (sent: string) => [BEFORE, QUOTE, REWORDED].filter(mark => sent.includes(mark));

for (const [path, change] of Object.entries(PATHS)) {
  test(`${path}, écarter : seules les réponses du moment sortent des demandes, l’historique reste entier`, async (t) => {
    const lab = await bench(t);
    const { workId } = await quotedThread(lab);
    const shown = lab.store.view().messages;
    await change(lab, 'exclude');
    assert.deepEqual(lab.store.view().messages, shown, 'nothing is erased');
    assert.deepEqual(pendingOf(lab), [], 'the choice is made');
    const next = await turn(lab, NEXT, [{ reply: AFTER }]);
    assert.deepEqual(carries(next.sent), [BEFORE]);
    const later = await turn(lab, 'Encore une', [{ reply: 'fin' }]);
    assert.deepEqual([carries(later.sent), later.sent.includes(AFTER)], [[BEFORE], true], 'a later reply is not held by the old range');
    assert.ok(repliesOf(lab.store, workId).join().includes(QUOTE));
  });

  test(`${path}, garder : les anciennes réponses repartent et aucune lecture ne revient`, async (t) => {
    const lab = await bench(t);
    await quotedThread(lab);
    await change(lab, 'keep');
    const next = await turn(lab, NEXT, [{ reply: AFTER }]);
    assert.deepEqual(carries(next.sent), [BEFORE, QUOTE, REWORDED]);
    assert.deepEqual(pendingOf(lab), []);
    assert.equal(lab.provider.sent.length, 1);
  });

  test(`${path} par un ancien client, sans choix : le retrait réussit, les réponses attendent la décision du PC`, async (t) => {
    const lab = await bench(t);
    await quotedThread(lab);
    const grantId = grantOf(lab);
    await change(lab);
    assert.equal(lab.store.tools.isGrantActive(grantId), false);
    assert.deepEqual(pendingOf(lab).map(({ replies, toolSlug, grantId: held, accountAlias }) => ({ replies, toolSlug, held, accountAlias })),
      [{ replies: 2, toolSlug: READ, held: grantId, accountAlias: ACCOUNT_A.alias }]);
    assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: AFTER }])).sent), [BEFORE]);
    await decide(lab, 'keep', [grantId]);
    assert.deepEqual(pendingOf(lab), []);
    assert.deepEqual(carries((await turn(lab, 'Encore une', [{ reply: 'fin' }])).sent), [BEFORE, QUOTE, REWORDED]);
  });
}

for (const [choice, expected] of [['exclude', [BEFORE]], ['keep', [BEFORE, QUOTE, REWORDED]], [undefined, [BEFORE]]] as const) {
  test(`choix « ${choice ?? 'à faire'} » : il tient après deux redémarrages, un autre moteur et une mémoire absente`, async (t) => {
    const first = await bench(t);
    await quotedThread(first);
    await withdraw(first, choice);
    await first.close();
    for (const engine of ['anthropic', 'gemini'] as const) {
      const lab = await bench(t, { path: first.path, engine });
      lab.store.recoverInterrupted();
      assert.equal(lab.store.view().bots.length > 0, true);
      assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: AFTER }])).sent), expected);
      assert.equal(pendingOf(lab).length, choice ? 0 : 1);
      await lab.close();
    }
  });
}

test('une base d’avant cette version : un retrait fait après la mise à jour retrouve les anciennes réponses, un retrait passé ne change rien', async (t) => {
  const first = await bench(t);
  await quotedThread(first);
  await first.close();
  const raw = new DatabaseSync(first.path);
  raw.exec(`${UNDO_V35} PRAGMA user_version = 34;`);
  raw.close();
  const lab = await bench(t, { path: first.path });
  assert.deepEqual(pendingOf(lab), []);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: AFTER }])).sent), [BEFORE, QUOTE, REWORDED]);
  await withdraw(lab, 'exclude');
  assert.deepEqual(carries((await turn(lab, 'Encore une', [{ reply: 'fin' }])).sent), [BEFORE]);
});

test('un autre fil du même Bot et un autre Bot gardent leurs réponses', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const created = lab.store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId: BOT });
  assert(created.ok && created.result.kind === 'thread');
  const elsewhere = { threadId: created.result.threadId };
  await turn(lab, 'Autre sujet', [{ reply: 'REPONSE_AUTRE_FIL' }], elsewhere);
  await turn(lab, 'Autre Bot', [{ reply: 'REPONSE_AUTRE_BOT' }], { botId: 'mino' });
  await withdraw(lab, 'exclude');
  assert.ok((await turn(lab, NEXT, [{ reply: 'fin' }], elsewhere)).sent.includes('REPONSE_AUTRE_FIL'));
  assert.ok((await turn(lab, NEXT, [{ reply: 'fin' }], { botId: 'mino' })).sent.includes('REPONSE_AUTRE_BOT'));
});

test('une proposition sans retour ne retient aucune réponse, même quand le texte ressemble à une citation', async (t) => {
  const lab = await bench(t);
  grant(lab.store, [READ]);
  await turn(lab, 'Lis mes courriels', [{ tools: [READ] }, { reply: `Je propose de lire ${QUOTE}` }]);
  await withdraw(lab);
  assert.deepEqual(pendingOf(lab), []);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [QUOTE]);
});

/** A read approved by hand, whose report quotes the result. */
async function reportedRead(lab: Bench, editDocument = false) {
  grant(lab.store, [READ, SEND_EMAIL.slug]);
  const deliverable = { title: 'Note', body: 'Texte initial' };
  const { workId } = await turn(lab, 'Lis mes courriels', [{ tools: [READ] }, { reply: BEFORE, ...(editDocument ? { deliverable } : {}) }]);
  if (editDocument) {
    const version = lab.store.view().works.find(work => work.id === workId)?.versions.at(-1);
    assert(version);
    assert(lab.store.dispatch({
      type: 'version.edit', requestId: randomUUID(), workId, baseVersionId: version.id, title: 'Note', body: 'Texte retouché',
    }).ok);
  }
  const proposal = lab.store.tools.view({ state: 'ready' }).proposals.find(candidate => candidate.workId === workId);
  assert(proposal);
  lab.steps.push({ reply: `Compte rendu : ${QUOTE}` });
  await accepted(lab, { type: 'tools.approve', proposalId: proposal.id, fingerprint: proposal.fingerprint });
  await settled(lab);
  assert.equal(repliesOf(lab.store, workId).length, 2);
  return workId;
}

for (const choice of ['exclude', undefined] as const) {
  test(`un document retouché avant le compte rendu ne bloque pas le fil après retrait (${choice ?? 'en attente'})`, async t => {
    const lab = await bench(t);
    await reportedRead(lab, true);
    await withdraw(lab, choice);
    const { workId, sent } = await turn(lab, NEXT, [{ reply: AFTER }]);
    assert.equal(workState(lab.store, workId), 'done');
    assert.match(sent, /Texte retouché/);
    assert.deepEqual(carries(sent), [BEFORE]);
  });
}

test('lecture approuvée à la main : le compte rendu est écarté, la réponse qui proposait la lecture reste', async (t) => {
  const lab = await bench(t);
  await reportedRead(lab);
  await withdraw(lab, 'exclude');
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [BEFORE]);
});

test('le reçu d’un autre droit part sans la réponse ni les arguments écrits par un tour écarté', async (t) => {
  const lab = await bench(t);
  grant(lab.store, [READ, SEND_EMAIL.slug]);
  allowByRule(lab.store);
  lab.provider.outcome = pin => ({ kind: 'completed', data: { extrait: pin.toolSlug === READ ? MARK : 'ENVOI_FAIT' }, error: null, logId: 'log' });
  lab.provider.tools = lab.provider.tools.map(tool => tool.slug === SEND_EMAIL.slug ? { ...tool, inputSchema: FETCH_EMAILS.inputSchema } : tool);
  await accepted(lab, { type: 'tools.grant', botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: [READ, SEND_EMAIL.slug] });
  await turn(lab, 'Lis mes courriels', [{ tools: [READ] }, { reply: `Voici : ${QUOTE}` }]);
  const { workId } = await turn(lab, 'Envoie-le', [{ tools: [SEND_EMAIL.slug], query: `${QUOTE}_ARGUMENT` }, { reply: `Je propose : ${QUOTE}` }]);
  await withdraw(lab, 'exclude');
  const proposal = lab.store.tools.view({ state: 'ready' }).proposals.find(candidate => candidate.workId === workId && candidate.toolSlug === SEND_EMAIL.slug);
  assert(proposal);
  const from = lab.model.requests.length;
  await accepted(lab, { type: 'tools.approve', proposalId: proposal.id, fingerprint: proposal.fingerprint });
  await settled(lab);
  const sent = lab.model.requests.slice(from).join();
  assert.deepEqual([sent.includes('ENVOI_FAIT'), carries(sent)], [true, []]);
});

for (const engine of HTTP_ENGINES) {
  for (const [choice, resent] of [['exclude', false], [undefined, false], ['keep', true]] as const) {
    test(`${engine}, même tour, choix « ${choice ?? 'à faire'} » : le texte et les arguments écrits après la lecture ${resent ? 'repartent' : 'ne repartent pas'}`, async (t) => {
      const lab = await bench(t, { engine });
      grant(lab.store, [READ]);
      allowByRule(lab.store);
      const { wait, open } = gate();
      lab.hold.search = wait;
      lab.steps.push({ tools: [READ] }, { tools: ['web_search'], query: `${QUOTE}_ARGUMENT`, text: REWORDED }, { reply: AFTER });
      const workId = ask(lab, 'Lis puis cherche');
      await until(() => lab.seen.searches === 1, 'recherche en cours');
      await withdraw(lab, choice).finally(open);
      await settled(lab);
      assert.equal(lab.model.requests.length, 3);
      const last = lab.model.requests[2] ?? '';
      assert.deepEqual(carries(last), resent ? [QUOTE, REWORDED] : []);
      assert.ok(!last.includes(MARK));
      assert.equal(last.includes('résultat public'), resent, 'a later search can include the withheld argument');
      assert.deepEqual([workState(lab.store, workId), repliesOf(lab.store, workId)], ['done', [AFTER]]);
      assert.equal(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent).length, 0);
    });
  }
}

for (const [choice, stopped] of [['exclude', true], [undefined, true], ['keep', false]] as const) {
  test(`tour déjà composé avec une ancienne réponse, choix « ${choice ?? 'à faire'} » : sa requête suivante ${stopped ? 'ne part pas' : 'part'}`, async (t) => {
    const lab = await bench(t);
    await quotedThread(lab);
    const { wait, open } = gate();
    lab.hold.search = wait;
    const from = lab.model.requests.length;
    lab.steps.push({ tools: ['web_search'] }, { reply: AFTER });
    const workId = ask(lab, 'Cherche');
    await until(() => lab.seen.searches === 1, 'recherche en cours');
    await withdraw(lab, choice).finally(open);
    await settled(lab);
    assert.equal(lab.model.requests.length - from, stopped ? 1 : 2);
    assert.equal(workState(lab.store, workId), stopped ? 'failed' : 'done');
    if (!stopped) return;
    lab.steps.length = 0;
    assert.match(stopReason(lab, workId), /anciennes réponses/);
    const retried = lab.model.requests.length;
    lab.steps.push({ reply: 'REPRISE' });
    assert.equal(lab.store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId }).ok, true);
    lab.worker.kick();
    await settled(lab);
    assert.deepEqual([workState(lab.store, workId), carries(lab.model.requests.slice(retried).join())], ['done', [BEFORE]], 'the same request runs again without the old replies');
  });
}

test('tour en attente de sa clé, déjà composé : rien ne part après l’exclusion', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const { wait, open } = gate();
  lab.hold.key = wait;
  const from = lab.model.requests.length;
  ask(lab, NEXT);
  await until(() => lab.seen.keys === 1, 'clé en renouvellement');
  await withdraw(lab, 'exclude').finally(open);
  await settled(lab);
  assert.equal(lab.model.requests.length, from);
});

test('la réponse à une requête déjà partie est publiée, puis écartée comme les autres', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const { wait, open } = gate();
  lab.model.hold.answer = wait;
  const from = lab.model.requests.length;
  lab.steps.push({ reply: 'REPONSE_EN_ROUTE' });
  const workId = ask(lab, NEXT);
  await until(() => lab.model.requests.length === from + 1, 'requête partie');
  await withdraw(lab, 'exclude').finally(open);
  await settled(lab);
  assert.deepEqual(repliesOf(lab.store, workId), ['REPONSE_EN_ROUTE']);
  assert.ok(!(await turn(lab, 'Encore une', [{ reply: 'fin' }])).sent.includes('REPONSE_EN_ROUTE'));
});

for (const [choice, state] of [['exclude', 'failed'], [undefined, 'failed'], ['keep', 'running']] as const) {
  test(`Codex a déjà reçu la lecture, choix « ${choice ?? 'à faire'} » : le tour ${state === 'failed' ? 's’arrête avec sa raison' : 'continue'}`, async (t) => {
    const lab = await bench(t, { engine: 'codex' });
    grant(lab.store, [READ]);
    allowByRule(lab.store);
    const workId = ask(lab, `Lis puis attends appels : ${READ}`);
    await until(() => lab.store.tools.view({ state: 'ready' }).proposals.some(proposal => proposal.execution?.state === 'completed'), 'reçu inscrit');
    await withdraw(lab, choice);
    if (state === 'running') return void assert.equal(workState(lab.store, workId), 'running');
    await until(() => workState(lab.store, workId) === 'failed', 'tour arrêté');
    assert.match(stopReason(lab, workId), /anciennes réponses/);
  });
}

/** A document that quotes the read, saved by the turn that read it. */
async function quotedDocument(lab: Bench) {
  grant(lab.store, [READ, SEND_EMAIL.slug]);
  allowByRule(lab.store);
  const { workId } = await turn(lab, 'Lis et rédige', [{ tools: [READ] }, { reply: 'Voici la note.', deliverable: { title: 'Note', body: `Corps ${QUOTE}` } }]);
  const version = lab.store.view().works.find(work => work.id === workId)?.versions.at(-1);
  assert(version);
  return { workId, versionId: version.id };
}

test('un document écarté suit sa citation dans un autre fil, et ce fil garde ses réponses d’avant', async (t) => {
  const lab = await bench(t);
  const source = await quotedDocument(lab);
  const created = lab.store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId: BOT });
  assert(created.ok && created.result.kind === 'thread');
  const elsewhere = { threadId: created.result.threadId };
  await turn(lab, 'Premier sujet', [{ reply: BEFORE }], elsewhere);
  await turn(lab, 'Reprends ce document', [{ reply: REWORDED }], { ...elsewhere, source });
  await withdraw(lab, 'exclude');
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }], elsewhere)).sent), [BEFORE]);
});

test('citer un document écarté dans une nouvelle demande : rien ne part et la raison est dite, la suite avance', async (t) => {
  const lab = await bench(t);
  const source = await quotedDocument(lab);
  await withdraw(lab, 'exclude');
  const cited = await turn(lab, 'Reprends ce document', [], { source });
  assert.equal(cited.sent, '');
  assert.match(stopReason(lab, cited.workId), /anciennes réponses/);
  const next = await turn(lab, NEXT, [{ reply: 'fin' }]);
  assert.deepEqual([workState(lab.store, next.workId), carries(next.sent)], ['done', []]);
});

test('une version écrite à la main après le document écarté reste écartée, et visible', async (t) => {
  const lab = await bench(t);
  const source = await quotedDocument(lab);
  const edited = lab.store.dispatch({ type: 'version.edit', requestId: randomUUID(), workId: source.workId, baseVersionId: source.versionId, title: 'Note', body: `Retouche ${QUOTE}` });
  assert(edited.ok);
  await withdraw(lab, 'exclude');
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), []);
  assert.ok(JSON.stringify(lab.store.view().works).includes(`Retouche ${QUOTE}`));
});

test('une tâche de document partie d’un fil écarté ne repart pas avec son texte', async (t) => {
  const lab = await bench(t);
  const configured = lab.store.dispatch({ type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
  assert(configured.ok);
  await quotedThread(lab);
  lab.steps.push({ reply: 'Document prêt.', deliverable: { title: 'Rapport', body: REWORDED } });
  const sent = lab.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text: 'Rédige un rapport', attachments: [], document: { reviewerBotId: null } });
  assert(sent.ok && sent.result.kind === 'message');
  lab.worker.kick();
  await settled(lab);
  const task = lab.store.view().tasks[0];
  assert(task);
  await withdraw(lab, 'exclude');
  const from = lab.model.requests.length;
  lab.store.dispatch({ type: 'task.intent', requestId: randomUUID(), taskId: task.id, intent: { kind: 'add_info', text: 'Ajoute une date' } });
  lab.store.dispatch({ type: 'task.continue', requestId: randomUUID(), taskId: task.id });
  lab.worker.kick();
  await settled(lab);
  assert.deepEqual(carries(lab.model.requests.slice(from).join()), []);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [BEFORE]);
});

async function minoReads(lab: Bench, reply: string) {
  grant(lab.store, [READ], 'mino');
  allowByRule(lab.store, 'mino');
  return (await turn(lab, 'Lis mes courriels', [{ tools: [READ] }, { reply }], { botId: 'mino' })).workId;
}
function excludeMino(lab: Lab) {
  const grantId = grantOf(lab, READ, 'mino');
  return accepted(lab, { type: 'tools.revoke', botId: 'mino', grantId, priorReplies: { reuse: 'exclude', grantIds: [grantId] } });
}

test('un bilan écrit après la lecture suit la même plage, et le bilan suivant part encore', async (t) => {
  const clock = { at: Date.parse('2026-11-16T12:00:00.000Z') };
  const minutes = (n: number) => { clock.at += n * 60_000; };
  const lab = await bench(t, { now: () => new Date(clock.at).toISOString() });
  const checkIn = async (reply: string) => {
    minutes(31);
    const from = lab.model.requests.length;
    lab.steps.push({ reply });
    assert.equal(lab.store.tickCheckins(), true);
    lab.worker.kick();
    await settled(lab);
    assert.equal(lab.model.requests.length, from + 1);
  };
  const { checkin } = lab.store.view();
  assert(lab.store.dispatch({ type: 'checkin.activate', requestId: randomUUID(), expectedRevision: checkin.revision }).ok);
  await minoReads(lab, `Voici : ${QUOTE}`);
  await checkIn(`Bilan : ${REWORDED} [f1]`);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: AFTER }], { botId: 'mino' })).sent), [QUOTE, REWORDED]);
  await excludeMino(lab);
  assert.deepEqual(carries((await turn(lab, 'Encore une', [{ reply: 'fin' }], { botId: 'mino' })).sent), []);
  await checkIn('Du nouveau : [f1].');
});

test('une mission née d’une réponse écartée n’est plus décrite au modèle, les autres le restent', async (t) => {
  const mission = (originMessageId: string | null, goal: string) => ({
    id: `mission_${goal}`, originMessageId, project: null, title: goal, status: 'done', goalRevision: 1, goal, updatedAt: '2026-12-21T00:00:00.000Z',
    waiting: null, budget: { used: 1, max: 2 }, acceptBlocked: null, steps: [], lastAttempt: null, allowed: [],
  });
  const missions: ReturnType<typeof mission>[] = [];
  const lab = await bench(t, {
    missions: () => ({ state: 'available', observedAt: '2026-12-21T00:00:00.000Z', projects: [], projectsOmitted: 0, omitted: 0, missions }) as never,
  });
  const workId = await minoReads(lab, 'Je propose une mission.');
  const origin = lab.store.view().messages.find(message => message.role === 'assistant' && message.workId === workId);
  assert(origin);
  missions.push(mission(origin.id, QUOTE), mission(null, BEFORE));
  await excludeMino(lab);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }], { botId: 'mino' })).sent), [BEFORE]);
});

test('un droit donné de nouveau rend les lectures, pas les réponses écartées ; une seconde exclusion garde la première', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  await withdraw(lab, 'exclude');
  grant(lab.store, [READ]);
  const again = await turn(lab, 'Lis encore', [{ tools: [READ] }, { reply: 'SECONDE_LECTURE' }]);
  assert.equal(lab.provider.sent.length, 2);
  assert.deepEqual(carries(again.sent), [BEFORE]);
  await withdraw(lab, 'keep');
  const next = await turn(lab, NEXT, [{ reply: 'fin' }]);
  assert.deepEqual([carries(next.sent), next.sent.includes('SECONDE_LECTURE')], [[BEFORE], true], 'keeping the second range frees nothing of the first');
});

test('un choix ne vaut que pour les droits nommés : un droit retiré en plus attend sa propre décision', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const grantId = grantOf(lab);
  await accepted(lab, { type: 'tools.grant', botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: [SEND_EMAIL.slug], priorReplies: { reuse: 'keep', grantIds: ['tg_autre'] } });
  assert.deepEqual(pendingOf(lab).map(held => held.grantId), [grantId]);
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [BEFORE]);
});

test('un réglage concurrent a déjà retiré le droit : le choix de la personne est inscrit, pas perdu', async (t) => {
  for (const type of ['tools.revoke', 'tools.grant'] as const) {
    const lab = await bench(t);
    await quotedThread(lab);
    const grantId = grantOf(lab);
    revoke(lab.store);
    await accepted(lab, { type, botId: BOT, ...(type === 'tools.revoke' ? { grantId } : { accountId: ACCOUNT_A.id, toolSlugs: [SEND_EMAIL.slug] }), priorReplies: { reuse: 'keep', grantIds: [grantId] } });
    assert.deepEqual(pendingOf(lab), []);
    assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [BEFORE, QUOTE, REWORDED]);
  }
});

test('deux choix opposés : l’exclusion gagne dans les deux ordres, et couvre ce qui a été repris entre-temps', async (t) => {
  const kept = await bench(t);
  await quotedThread(kept);
  const grantId = grantOf(kept);
  await withdraw(kept, 'keep');
  await turn(kept, 'Reprends', [{ reply: 'REPRISE_ENTRE_DEUX' }]);
  await decide(kept, 'exclude', [grantId]);
  const next = await turn(kept, NEXT, [{ reply: 'fin' }]);
  assert.deepEqual([carries(next.sent), next.sent.includes('REPRISE_ENTRE_DEUX')], [[BEFORE], false]);

  const excluded = await bench(t);
  await quotedThread(excluded);
  const other = grantOf(excluded);
  await withdraw(excluded, 'exclude');
  const refused = await command(excluded, { type: 'tools.replies.decide', botId: BOT, grantIds: [other], reuse: 'keep' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'invalid_transition']);
  assert.deepEqual(carries((await turn(excluded, NEXT, [{ reply: 'fin' }])).sent), [BEFORE]);
});

test('une commande rejouée ne change rien, et la même identité avec un autre choix est refusée', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const grantId = grantOf(lab);
  const sent = { type: 'tools.revoke', botId: BOT, requestId: 'demande_rejouee', grantId, priorReplies: { reuse: 'exclude', grantIds: [grantId] } };
  await accepted(lab, sent);
  assert.equal((await accepted(lab, sent)).replayed, true);
  const other = await command(lab, { ...sent, priorReplies: { reuse: 'keep', grantIds: [grantId] } });
  assert.equal(other.body.code, 'request_conflict');
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }])).sent), [BEFORE]);
});

test('décider plus tard : le droit doit être retiré et appartenir au Bot', async (t) => {
  const lab = await bench(t);
  await quotedThread(lab);
  const grantId = grantOf(lab);
  const active = await command(lab, { type: 'tools.replies.decide', botId: BOT, grantIds: [grantId], reuse: 'exclude' });
  assert.equal(active.body.code, 'invalid_transition');
  await withdraw(lab);
  const foreign = await command(lab, { type: 'tools.replies.decide', botId: 'mino', grantIds: [grantId], reuse: 'keep' });
  assert.equal(foreign.body.code, 'not_found');
  assert.equal(pendingOf(lab).length, 1);
});

test('la suppression du Bot qui a lu n’annule pas l’exclusion dans le fil d’un autre Bot', async (t) => {
  const lab = await bench(t);
  grant(lab.store, [READ]);
  allowByRule(lab.store);
  lab.steps.push({ tools: [READ] }, { reply: `Nova : ${QUOTE}` });
  const text = '@Nova lis mes courriels';
  const nova = lab.store.view().bots.find(bot => bot.id === BOT);
  assert(nova);
  const sent = lab.store.dispatch({
    type: 'message.send', requestId: randomUUID(), botId: 'mino', text: text.replace('Nova', nova.name), attachments: [], mentions: [{ botId: BOT, start: 0, end: nova.name.length + 1 }],
  });
  assert(sent.ok, JSON.stringify(sent));
  lab.worker.kick();
  await settled(lab);
  await turn(lab, 'Mino, résume', [{ reply: REWORDED }], { botId: 'mino' });
  await withdraw(lab, 'exclude');
  const counts = lab.store.view().bots.find(bot => bot.id === BOT)?.deletion;
  const erased = lab.store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: BOT, confirmName: nova.name, expected: counts as never });
  assert(erased.ok, JSON.stringify(erased));
  assert.deepEqual(carries((await turn(lab, NEXT, [{ reply: 'fin' }], { botId: 'mino' })).sent), []);
});
