import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

type Cbor = number | string | Buffer | Map<number | string, Cbor>;

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65_536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const out = Buffer.alloc(5); out[0] = (major << 5) | 26; out.writeUInt32BE(n, 1); return out;
}

/** The few CBOR items a WebAuthn attestation needs: integers, text, bytes and maps. */
function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([head(3, bytes.length), bytes]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

export type Ceremony = {
  origin?: string; rpId?: string; type?: string; crossOrigin?: boolean; topOrigin?: string; userVerified?: boolean; challenge?: string;
  attachment?: 'platform' | 'cross-platform';
};

/**
 * A software authenticator for tests: a P-256 key made here, the attestation `none`, and a counter that grows with each
 * signature. Each option bends one field to test a refusal.
 */
export function softPasskey(rpId: string, origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const rawId = randomBytes(16);
  const id = rawId.toString('base64url');
  let counter = 0;
  const clientData = (type: string, challenge: string, c: Ceremony) => Buffer.from(JSON.stringify({
    type: c.type ?? type, challenge: c.challenge ?? challenge, origin: c.origin ?? origin,
    ...(c.crossOrigin === undefined ? { crossOrigin: false } : { crossOrigin: c.crossOrigin }), ...(c.topOrigin ? { topOrigin: c.topOrigin } : {}),
  }));
  const flags = (c: Ceremony) => UP | (c.userVerified === false ? 0 : UV);
  const count = () => { const out = Buffer.alloc(4); out.writeUInt32BE(++counter); return out; };
  return {
    id,
    get counter() { return counter; },
    register(options: { challenge: string }, c: Ceremony = {}) {
      const cose = cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
      const idLength = Buffer.alloc(2); idLength.writeUInt16BE(rawId.length);
      const authData = Buffer.concat([sha256(c.rpId ?? rpId), Buffer.from([flags(c) | AT]), Buffer.alloc(4), Buffer.alloc(16), idLength, rawId, cose]);
      return {
        id, rawId: id, type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: c.attachment ?? 'platform',
        response: {
          clientDataJSON: clientData('webauthn.create', options.challenge, c).toString('base64url'),
          attestationObject: cbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])).toString('base64url'),
          transports: ['internal'],
        },
      };
    },
    assert(options: { challenge: string }, c: Ceremony = {}) {
      const json = clientData('webauthn.get', options.challenge, c);
      const authData = Buffer.concat([sha256(c.rpId ?? rpId), Buffer.from([flags(c)]), count()]);
      return {
        id, rawId: id, type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: c.attachment ?? 'platform',
        response: {
          clientDataJSON: json.toString('base64url'), authenticatorData: authData.toString('base64url'),
          signature: sign('sha256', Buffer.concat([authData, sha256(json)]), privateKey).toString('base64url'),
        },
      };
    },
  };
}
