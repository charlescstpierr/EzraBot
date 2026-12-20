import { deflateSync } from 'node:zlib';
import type { Lookup } from '../../src/browser-sandbox.js';
import type {
  ApprovalToken, BrowserSessionRegistry, GestureRequest, PageTarget, Scrolled, SessionDriver, SessionPage, SessionResult,
} from '../../src/browser-session.js';
import type { DecisionHost } from '../../src/decision-model.js';
import type { TargetFacts } from '../../src/page-signals.js';

/** What a plain button shows: its own name, no label of its own, nothing around it. */
export const plainFacts = (name: string): TargetFacts => ({ visibleText: name, accessibleName: name, ariaLabel: '', role: 'button', href: '', pageHost: 'example.com', nearby: [] });

export const bindAny: SessionPage['inspect'] = async request => ({
  ok: true,
  value: {
    found: true, target: { role: 'button', name: 'Valider', context: 'Commande 42', box: { x: 10, y: 20, width: 100, height: 40 }, ref: request.action === 'scroll' ? request.direction : request.hint },
    facts: request.action === 'scroll' ? null : plainFacts('Valider'),
  },
});

export const gestureLabel = (target: PageTarget, request: GestureRequest) => request.action === 'type' ? `type ${request.text}` : `${request.action} ${JSON.stringify(target.ref)}`;

export const NOT_SENT = { ok: true, value: { sent: false, reason: 'n’est plus autorisée' } } as const;

/** A decision model that is set, so every bridge tool is on, and that abstains. `onCall` counts each request that would leave. */
export const abstainingDecision = (onCall: () => void = () => {}): DecisionHost => ({
  current: () => ({
    screenshots: false,
    choose: async () => { onCall(); return { kind: 'abstained', model: null, ms: 0 }; },
    judge: async () => { onCall(); return { kind: 'abstained', model: null, ms: 0 }; },
  }),
});

/** A page with no button or link. */
export const noTargets: SessionPage['targets'] = async () => ({ ok: true, value: { url: 'about:blank', targets: [], truncated: false } });

/** A page where no listed target is found again. */
export const noReveal: SessionPage['reveal'] = async () => ({ ok: true, value: { found: false, reason: 'L’élément a changé pendant le choix de la cible.' } });

export async function askClick(
  registry: BrowserSessionRegistry, sessionId: string, selector = '#ok', signal?: AbortSignal, timeoutMs?: number,
): Promise<SessionResult<ApprovalToken>> {
  const proposal = await registry.inspect(sessionId, { action: 'click', intent: 'tester le geste', hint: { selector } }, signal);
  return proposal.ok ? registry.askApproval(sessionId, proposal.value, signal, timeoutMs) : proposal;
}

/** Every host resolves to one public address, so a session opens with no network and no DNS. */
export const PUBLIC_LOOKUP: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Buffer) => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
};

/** A real, decodable RGB PNG of a synthetic page: a header bar and a button whose colour moves with each human input. */
export function syntheticPage(width: number, height: number, inputs: number): Buffer {
  const button = [[37, 99, 235], [22, 163, 74], [234, 88, 12]][inputs % 3]!;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1);
    rows[at] = 0;
    for (let x = 0; x < width; x++) {
      const inButton = x >= width * 0.35 && x < width * 0.65 && y >= height * 0.45 && y < height * 0.6;
      const [r, g, b] = y < height * 0.12 ? [30, 41, 59] : inButton ? button : [248, 250, 252];
      rows.set([r!, g!, b!], at + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A session driver with no container: each session is a live entry in `containers` until its page closes.
 * It sends a frame at start and after each human input, so a viewer sees pixels change.
 */
export function fakeSessionDriver() {
  const calls: string[] = [];
  const containers = new Set<string>();
  const driver: SessionDriver = {
    async start({ containerName, onFrame }) {
      calls.push(`start ${containerName}`);
      containers.add(containerName);
      let inputs = 0;
      const frame = () => onFrame(syntheticPage(640, 400, inputs));
      const done = async (label: string) => { calls.push(label); return { ok: true as const, value: undefined }; };
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); frame(); return { ok: true, value: undefined }; },
        inspect: bindAny,
        targets: noTargets,
        reveal: noReveal,
        gesture: async (target, request, go) => (go() ? done(request.action).then(() => ({ ok: true as const, value: { sent: true as const } })) : NOT_SENT),
        input: async input => {
          calls.push(`input ${input.kind}`);
          inputs += 1;
          frame();
          return { ok: true, value: undefined };
        },
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: `saisies=${inputs}`, truncated: false } }; },
        screenshot: async () => ({ ok: true, value: { png: syntheticPage(64, 40, inputs), width: 64, height: 40 } }),
        close: async () => { calls.push(`close ${containerName}`); containers.delete(containerName); return true; },
      };
      return { ok: true, value: page };
    },
    pause: async name => { calls.push(`pause ${name}`); return true; },
    unpause: async name => { calls.push(`unpause ${name}`); return true; },
    sweep: async () => { calls.push('sweep'); return 'dead'; },
  };
  return { driver, calls, containers };
}

export async function approvedGesture(registry: BrowserSessionRegistry, id: string, request: GestureRequest, signal?: AbortSignal): Promise<SessionResult<Scrolled | null>> {
  const proposal = await registry.inspect(id, request, signal);
  if (!proposal.ok) return proposal;
  const answer = registry.askApproval(id, proposal.value, signal);
  const shown = registry.info(id)?.approval;
  if (shown) registry.decideApproval(id, shown.id, true);
  const token = await answer;
  return token.ok ? registry.perform(id, token.value, () => true, signal) : token;
}
