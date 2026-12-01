// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's crypto has no ECDH, HKDF, AES-GCM, or raw P-256 key import.
import * as NodeCrypto from "node:crypto";
import * as Result from "effect/Result";

const P256_CURVE = "prime256v1";
const P256_POINT_BYTES = 65;
const P256_SCALAR_BYTES = 32;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
const RECORD_SIZE = 4096;
const HEADER_BYTES = SALT_BYTES + 4 + 1 + P256_POINT_BYTES;
const GCM_TAG_BYTES = 16;
// Push services cap the request body at 4096 bytes: header, one 0x02 delimiter, and the tag.
export const WEB_PUSH_MAX_PLAINTEXT_BYTES = RECORD_SIZE - HEADER_BYTES - 1 - GCM_TAG_BYTES;

const KEY_INFO_PREFIX = Buffer.from("WebPush: info\0", "latin1");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "latin1");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "latin1");
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/u;

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/** Strict base64url (RFC 4648 §5, unpadded or padded); null for any character outside it. */
export function decodeBase64Url(text: string): Uint8Array | null {
  const unpadded = text.endsWith("==")
    ? text.slice(0, -2)
    : text.endsWith("=")
      ? text.slice(0, -1)
      : text;
  if (unpadded !== text && text.length % 4 !== 0) return null;
  if (!BASE64URL_PATTERN.test(unpadded) || unpadded.length % 4 === 1) return null;
  return new Uint8Array(Buffer.from(unpadded, "base64url"));
}

function p256PublicKeyJwk(point: Uint8Array) {
  return {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(point.subarray(1, 1 + P256_SCALAR_BYTES)),
    y: encodeBase64Url(point.subarray(1 + P256_SCALAR_BYTES)),
  };
}

function isP256Point(point: Uint8Array): boolean {
  if (point.byteLength !== P256_POINT_BYTES || point[0] !== 0x04) return false;
  try {
    NodeCrypto.createPublicKey({ key: p256PublicKeyJwk(point), format: "jwk" });
    return true;
  } catch {
    return false;
  }
}

export interface WebPushSubscriptionKeys {
  readonly p256dh: Uint8Array;
  readonly auth: Uint8Array;
}

/** Decodes a browser subscription's keys; fails with the first field that is not usable. */
export function parseSubscriptionKeys(keys: {
  readonly p256dh: string;
  readonly auth: string;
}): Result.Result<WebPushSubscriptionKeys, "p256dh" | "auth"> {
  const p256dh = decodeBase64Url(keys.p256dh);
  if (p256dh === null || !isP256Point(p256dh)) return Result.fail("p256dh");
  const auth = decodeBase64Url(keys.auth);
  if (auth === null || auth.byteLength !== AUTH_SECRET_BYTES) return Result.fail("auth");
  return Result.succeed({ p256dh, auth });
}

const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, info, length));

/**
 * RFC 8291 aes128gcm body: one record of size 4096 whose keyid is the sender's public key.
 * `salt` and `senderPrivateKey` exist for test vectors; production calls leave them unset.
 * Throws a RangeError for plaintext over `WEB_PUSH_MAX_PLAINTEXT_BYTES`, and when the keys
 * did not come from `parseSubscriptionKeys`.
 */
export function encryptWebPushPayload(input: {
  readonly plaintext: Uint8Array | string;
  readonly p256dh: Uint8Array;
  readonly auth: Uint8Array;
  readonly salt?: Uint8Array;
  readonly senderPrivateKey?: Uint8Array;
}): Uint8Array {
  const plaintext =
    typeof input.plaintext === "string" ? Buffer.from(input.plaintext, "utf8") : input.plaintext;
  if (plaintext.byteLength > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new RangeError(
      `Web Push plaintext is ${plaintext.byteLength} bytes; the limit is ${WEB_PUSH_MAX_PLAINTEXT_BYTES}.`,
    );
  }
  if (!isP256Point(input.p256dh) || input.auth.byteLength !== AUTH_SECRET_BYTES) {
    throw new RangeError("Web Push subscription keys are invalid.");
  }
  const salt = input.salt ?? NodeCrypto.randomBytes(SALT_BYTES);
  if (salt.byteLength !== SALT_BYTES) {
    throw new RangeError(`Web Push salt must be ${SALT_BYTES} bytes.`);
  }

  const sender = NodeCrypto.createECDH(P256_CURVE);
  if (input.senderPrivateKey === undefined) {
    sender.generateKeys();
  } else {
    sender.setPrivateKey(input.senderPrivateKey);
  }
  const senderPublicKey = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(input.p256dh);

  const keyInfo = Buffer.concat([KEY_INFO_PREFIX, input.p256dh, senderPublicKey]);
  const ikm = hkdf(ecdhSecret, input.auth, keyInfo, 32);
  const contentEncryptionKey = hkdf(ikm, salt, CEK_INFO, 16);
  const nonce = hkdf(ikm, salt, NONCE_INFO, 12);

  const header = Buffer.alloc(HEADER_BYTES);
  header.set(salt, 0);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(P256_POINT_BYTES, SALT_BYTES + 4);
  header.set(senderPublicKey, SALT_BYTES + 5);

  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", contentEncryptionKey, nonce);
  return Buffer.concat([
    header,
    cipher.update(plaintext),
    cipher.update(Buffer.from([0x02])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

export interface VapidKeyPair {
  /** Uncompressed P-256 point (65 bytes), base64url. */
  readonly publicKey: string;
  /** P-256 private scalar `d` (32 bytes), base64url. */
  readonly privateKey: string;
}

export function generateVapidKeyPair(): VapidKeyPair {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: P256_CURVE,
  });
  const publicJwk = publicKey.export({ format: "jwk" });
  const privateJwk = privateKey.export({ format: "jwk" });
  const x = decodeBase64Url(publicJwk.x ?? "");
  const y = decodeBase64Url(publicJwk.y ?? "");
  if (x === null || y === null || privateJwk.d === undefined) {
    throw new Error("Generated VAPID key pair did not export as a P-256 JWK.");
  }
  return {
    publicKey: encodeBase64Url(Buffer.concat([Buffer.from([0x04]), x, y])),
    privateKey: privateJwk.d,
  };
}

/**
 * True when both keys are unpadded base64url of the right sizes and the public key is the
 * private key's point. The public key is sent verbatim as `k=` and `applicationServerKey`.
 */
export function isValidVapidKeyPair(keyPair: VapidKeyPair): boolean {
  const publicKey = decodeBase64Url(keyPair.publicKey);
  const privateKey = decodeBase64Url(keyPair.privateKey);
  if (publicKey === null || privateKey === null) return false;
  if (publicKey.byteLength !== P256_POINT_BYTES || privateKey.byteLength !== P256_SCALAR_BYTES) {
    return false;
  }
  if (
    encodeBase64Url(publicKey) !== keyPair.publicKey ||
    encodeBase64Url(privateKey) !== keyPair.privateKey
  ) {
    return false;
  }
  try {
    const ecdh = NodeCrypto.createECDH(P256_CURVE);
    ecdh.setPrivateKey(privateKey);
    return ecdh.getPublicKey().equals(publicKey);
  } catch {
    return false;
  }
}

const encodeJson = (value: unknown) => encodeBase64Url(Buffer.from(JSON.stringify(value), "utf8"));

/**
 * RFC 8292 ES256 JWT. The signature must be raw r||s (64 bytes): Apple answers a DER
 * signature with 403 BadJwtToken. Throws a RangeError when `isValidVapidKeyPair` fails.
 */
export function createVapidJwt(input: {
  readonly audience: string;
  readonly subject: string;
  readonly expiresAtSeconds: number;
  readonly publicKey: string;
  readonly privateKey: string;
}): string {
  // Node imports a JWK whose `d` does not match `x`/`y`; the push service then rejects the JWT.
  const publicKey = isValidVapidKeyPair(input) ? decodeBase64Url(input.publicKey) : null;
  if (publicKey === null) {
    throw new RangeError("VAPID keys are not a matching P-256 key pair.");
  }
  const key = NodeCrypto.createPrivateKey({
    key: { ...p256PublicKeyJwk(publicKey), d: input.privateKey },
    format: "jwk",
  });
  const header = encodeJson({ typ: "JWT", alg: "ES256" });
  const claims = encodeJson({
    aud: input.audience,
    exp: input.expiresAtSeconds,
    sub: input.subject,
  });
  const signingInput = `${header}.${claims}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${encodeBase64Url(signature)}`;
}

export function vapidAuthorizationHeader(jwt: string, publicKey: string): string {
  return `vapid t=${jwt}, k=${publicKey}`;
}

/** SSRF guard: only the public push services of Apple, Google, Mozilla, and Microsoft. */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  if (url === null || url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname;
  return (
    host === "web.push.apple.com" ||
    host.endsWith(".push.apple.com") ||
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    host.endsWith(".push.services.mozilla.com") ||
    host.endsWith(".notify.windows.com")
  );
}

const isLocalDevHost = (host: string) => host === "localhost" || host === "127.0.0.1";

/** The value itself when it is a bare HTTPS origin (or a local-dev HTTP one), else null. */
export function normalizeAppOrigin(value: string): string | null {
  const url = URL.parse(value);
  if (url === null || url.origin !== value) return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLocalDevHost(url.hostname)) return url.origin;
  return null;
}

const isPublicSubjectHost = (host: string) => {
  const normalized = host.toLowerCase();
  return normalized !== "" && normalized !== "localhost" && !normalized.endsWith(".local");
};

/** Push services reject a JWT whose `sub` is not a contact URI on a public host. */
export function isValidVapidSubject(value: string): boolean {
  if (/[\s<>]/u.test(value)) return false;
  if (value.startsWith("mailto:")) {
    const address = value.slice("mailto:".length);
    const at = address.lastIndexOf("@");
    return at > 0 && isPublicSubjectHost(address.slice(at + 1));
  }
  if (value.startsWith("https:")) {
    const url = URL.parse(value);
    return url !== null && url.protocol === "https:" && isPublicSubjectHost(url.hostname);
  }
  return false;
}
