import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DEFAULT_POLICY, withReadCapabilities } from '../../src/admission.js';
import { createBrowserSessionRegistry, type SessionDriver, type SessionPage } from '../../src/browser-session.js';
import { createBrowserSessionTools } from '../../src/browser-session-tools.js';
import { openStore, type Store } from '../../src/store.js';
import { createActionDesk, type ActionDesk } from '../../src/tool-desk.js';
import { NOT_SENT, PUBLIC_LOOKUP, bindAny } from './fake-session-driver.js';
import { mascots } from './tools-app.js';

export const CRASH_POLICY = withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true });

/**
 * A page with no container. Each gesture that leaves adds one line to `effects`, as a real page would count a click,
 * then calls `sent`. With `hang`, the gesture never answers: the process must be killed.
 */
export function countingDriver(effects: string, options: { hang?: boolean; sent?: () => void } = {}): SessionDriver {
  return {
    async start() {
      const page: SessionPage = {
        navigate: async () => ({ ok: true, value: undefined }),
        inspect: bindAny,
        gesture: async (_target, _request, go) => {
          if (!go()) return NOT_SENT;
          appendFileSync(effects, 'clic\n');
          options.sent?.();
          return options.hang ? new Promise(() => {}) : { ok: true, value: { sent: true } };
        },
        input: async () => ({ ok: true, value: undefined }),
        snapshot: async () => ({ ok: true, value: { url: 'https://example.com/', text: 'Page de test', truncated: false } }),
        targets: async () => ({ ok: true, value: { url: 'https://example.com/', targets: [], truncated: false } }),
        reveal: async () => ({ ok: true, value: { found: false, reason: 'absent' } }),
        screenshot: async () => ({ ok: false, code: 'failed', message: 'non' }),
        close: async () => true,
      };
      return { ok: true, value: page };
    },
    pause: async () => true,
    unpause: async () => true,
    sweep: async () => 'dead',
  };
}

/** The store, registry and desk of one server process over `path`, as `main.ts` wires them. */
export function crashServer(path: string, driver: SessionDriver) {
  let actions: ActionDesk | undefined;
  const store: Store = openStore({ path, mascots, serviceTools: false, readTools: () => actions?.readTools() ?? [], policy: CRASH_POLICY });
  const registry = createBrowserSessionRegistry({ driver, lookup: PUBLIC_LOOKUP });
  const bridge = createBrowserSessionTools({ registry });
  actions = createActionDesk({ store, provider: null, sessionTools: bridge.tools, port: 0, wake: () => {}, onReceipt: sessionId => registry.touch(sessionId) });
  /** Claims the next PC request, opens `sessionId` on the PC for its conversation, and returns the turn's tools. */
  const turn = async (sessionId: string) => {
    const claim = store.claimNextJob();
    if (!claim) throw new Error('no request to claim');
    const opened = await registry.open(sessionId, 'https://example.com/');
    if (!opened.ok) throw new Error(opened.message);
    const attached = registry.attach(sessionId, opened.value.instance, { spaceId: store.spaceId, botId: claim.botId, threadId: claim.chatThreadId });
    if (!attached.ok) throw new Error(attached.message);
    const tools = actions!.forClaim(claim);
    if (!tools) throw new Error('the PC request has no bridge');
    return { claim, call: (tool: string, args: unknown) => tools.call({ callId: randomUUID(), tool, arguments: args }, new AbortController().signal) };
  };
  /** Approves every card the PC shows. */
  registry.onChange(id => {
    const asked = registry.info(id)?.approval;
    if (asked) queueMicrotask(() => registry.decideApproval(id, asked.id, true));
  });
  return { store, registry, actions, turn };
}

/** Run as a process: one PC request clicks once on `s1`; the gesture leaves, writes `sent` and never answers. */
async function main(path: string, effects: string) {
  const server = crashServer(path, countingDriver(effects, { hang: true, sent: () => process.stdout.write('sent\n') }));
  server.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique sur Envoyer', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
  const { call } = await server.turn('s1');
  await call('browser_session_click', { sessionId: 's1', intent: 'envoyer le formulaire de test', selector: '#envoyer' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main(process.argv[2]!, process.argv[3]!);
