import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import type { AgentEngine } from '../src/agent-engine.js';
import { createAgentRoutes } from '../src/agent-http.js';
import type { AgentEngineStatus, AgentsView, ProjectView } from '../src/agent-protocol.js';
import type { AgentWorker } from '../src/agent-worker.js';
import type { Missions } from '../src/missions.js';

/** A registry whose view the test sets: `git` moves without a new revision, as a folder does. */
function registry() {
  const state = { rev: 1, git: false };
  const project = (): ProjectView => ({ id: 'p1', name: 'site', path: '/srv/site', git: state.git, checkCommand: null, archived: false, createdAt: '2026-12-01T00:00:00.000Z', leadBotId: null });
  const missions = {
    get rev() { return state.rev; },
    view: () => ({ rev: state.rev, projects: [project()], missions: [], queue: [] }),
    onChange: () => () => {},
    dispatch: () => ({ ok: true, id: 'p2', replayed: false }),
  } as unknown as Missions;
  return { state, missions };
}

async function serve(missions: Missions, engine: { state: AgentEngineStatus['state'] }): Promise<{ base: string; server: Server }> {
  const routes = createAgentRoutes({
    missions, worker: { sync: () => {} } as unknown as AgentWorker,
    engine: { status: () => ({ state: engine.state }), catalog: async () => ({ ok: true, models: [] }) } as unknown as AgentEngine,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    void routes.handle(req, res, url, url.pathname.startsWith('/m/') ? 'device' : 'pc');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, server };
}

const read = (url: string, tag?: string) => fetch(url, tag === undefined ? {} : { headers: { 'if-none-match': tag } });

test('a missions view read again with its tag answers 304 with no body and the same safety headers', async () => {
  const { missions } = registry();
  const { base, server } = await serve(missions, { state: 'ready' });
  try {
    for (const path of ['/api/agents/view', '/m/agents/view']) {
      const first = await read(base + path);
      assert.equal(first.status, 200);
      const tag = first.headers.get('etag');
      assert.match(tag ?? '', /^W\/"[A-Za-z0-9_-]+-\d+"$/);
      assert.equal(first.headers.get('cache-control'), 'no-store');
      assert.equal(first.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(((await first.json()) as AgentsView).engine.state, 'ready');
      for (const header of [tag!, '*', `"other", ${tag!.slice(2)}`, `W/"other",${tag}`]) {
        const again = await read(base + path, header);
        assert.equal(again.status, 304, header);
        assert.equal(await again.text(), '');
        assert.equal(again.headers.get('etag'), tag);
        assert.equal(again.headers.get('cache-control'), 'no-store');
        assert.equal(again.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(again.headers.get('referrer-policy'), 'no-referrer');
      }
      assert.equal((await read(base + path, 'W/"other"')).status, 200);
    }
  } finally {
    server.close();
  }
});

test('a new revision, a new engine state or a folder that became a repository gives a new tag and the new view', async () => {
  const { state, missions } = registry();
  const engine: { state: AgentEngineStatus['state'] } = { state: 'starting' };
  const { base, server } = await serve(missions, engine);
  const url = `${base}/api/agents/view`;
  try {
    let tag = (await read(url)).headers.get('etag')!;
    const changes: [string, () => void, (view: AgentsView) => boolean][] = [
      ['revision', () => { state.rev += 1; }, view => view.rev === state.rev],
      ['engine', () => { engine.state = 'ready'; }, view => view.engine.state === 'ready'],
      ['git', () => { state.git = true; }, view => view.projects[0]!.git],
    ];
    for (const [name, change, holds] of changes) {
      change();
      const next = await read(url, tag);
      assert.equal(next.status, 200, name);
      assert.ok(holds((await next.json()) as AgentsView), name);
      assert.notEqual(next.headers.get('etag'), tag, name);
      tag = next.headers.get('etag')!;
      assert.equal((await read(url, tag)).status, 304, name);
    }
  } finally {
    server.close();
  }
});

test('a tag from before a restart never matches, and a command answer carries no tag', async () => {
  const { missions } = registry();
  const before = await serve(missions, { state: 'ready' });
  const tag = (await read(`${before.base}/api/agents/view`)).headers.get('etag')!;
  before.server.close();
  const after = await serve(missions, { state: 'ready' });
  try {
    const fresh = await read(`${after.base}/api/agents/view`, tag);
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.headers.get('etag'), tag);
    const command = await fetch(`${after.base}/api/agents/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'project.add', requestId: 'req-etag-1', path: '/srv/site' }),
    });
    assert.equal(command.headers.get('etag'), null);
  } finally {
    after.server.close();
  }
});
