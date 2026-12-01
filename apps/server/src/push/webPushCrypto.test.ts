// @effect-diagnostics-next-line nodeBuiltinImport:off -- The receiver side of RFC 8291 needs raw ECDH, HKDF, and AES-GCM.
import * as NodeCrypto from "node:crypto";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  createVapidJwt,
  decodeBase64Url,
  encodeBase64Url,
  encryptWebPushPayload,
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  isValidVapidKeyPair,
  isValidVapidSubject,
  normalizeAppOrigin,
  parseSubscriptionKeys,
  vapidAuthorizationHeader,
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
} from "./webPushCrypto.ts";

const b64u = (text: string) => Buffer.from(text, "base64url");
const enc = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

// RFC 8291 Appendix A. The RFC prints a 145-byte body; erratum 5230 corrects it to 144.
const RFC8291 = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  as_public:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  as_private: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  ua_public:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  ua_private: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth_secret: "BTBZMqHH6r4Tts7J_aSIgg",
  ecdh_secret: "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
  PRK_key: "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k",
  key_info:
    "V2ViUHVzaDogaW5mbwAEJXGyvs3942BVGq8e0PTNNmwRzr5VX4m8t7GGpTM5FzFo7OLr4BhZe9MEebhuPI-OztV3ylkYfpJGmQ22ggCLDgT-M_SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP",
  IKM: "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
  PRK: "09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc",
  cek_info: "Q29udGVudC1FbmNvZGluZzogYWVzMTI4Z2NtAA",
  CEK: "oIhVW04MRdy2XN9CiKLxTg",
  nonce_info: "Q29udGVudC1FbmNvZGluZzogbm9uY2UA",
  NONCE: "4h_95klXJ5E_qnoN",
  header:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  padded: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24C",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

// RFC 8292 §2.4 example token and the public key from its §3.1 Authorization header.
const RFC8292_JWT =
  "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA";
const RFC8292_K =
  "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";

const hmac = (key: Uint8Array, data: Uint8Array) =>
  NodeCrypto.createHmac("sha256", key).update(data).digest();
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, info, length));

/** The user agent's side of RFC 8291 §3.4, returning every intermediate for the vectors. */
function decryptAsUserAgent(input: {
  readonly body: Uint8Array;
  readonly uaPrivateKey: Uint8Array;
  readonly auth: Uint8Array;
}) {
  const body = Buffer.from(input.body);
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const keyIdLength = body.readUInt8(20);
  const senderPublicKey = body.subarray(21, 21 + keyIdLength);
  const record = body.subarray(21 + keyIdLength);

  const ua = NodeCrypto.createECDH("prime256v1");
  ua.setPrivateKey(input.uaPrivateKey);
  const ecdhSecret = ua.computeSecret(senderPublicKey);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "latin1"),
    ua.getPublicKey(),
    senderPublicKey,
  ]);
  const ikm = hkdf(ecdhSecret, input.auth, keyInfo, 32);
  const cekInfo = Buffer.from("Content-Encoding: aes128gcm\0", "latin1");
  const nonceInfo = Buffer.from("Content-Encoding: nonce\0", "latin1");
  const cek = hkdf(ikm, salt, cekInfo, 16);
  const nonce = hkdf(ikm, salt, nonceInfo, 12);

  const decipher = NodeCrypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, record.length - 16)),
    decipher.final(),
  ]);
  const delimiter = padded.lastIndexOf(0x02);
  return {
    recordSize,
    header: body.subarray(0, 21 + keyIdLength),
    ciphertext: record,
    ecdhSecret,
    prkKey: hmac(input.auth, ecdhSecret),
    keyInfo,
    ikm,
    prk: hmac(salt, ikm),
    cekInfo,
    cek,
    nonceInfo,
    nonce,
    padded,
    plaintext: padded.subarray(0, delimiter),
  };
}

/** Verifies an ES256 JWT with a raw P-256 public key, requiring a 64-byte r||s signature. */
function verifyEs256Jwt(jwt: string, publicKey: string): boolean {
  const [header = "", claims = "", signature = ""] = jwt.split(".");
  const point = b64u(publicKey);
  const key = NodeCrypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: enc(point.subarray(1, 33)), y: enc(point.subarray(33)) },
    format: "jwk",
  });
  const rawSignature = b64u(signature);
  return (
    rawSignature.length === 64 &&
    NodeCrypto.verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key, dsaEncoding: "ieee-p1363" },
      rawSignature,
    )
  );
}

const decodeJwtPart = (jwt: string, index: 0 | 1) =>
  b64u(jwt.split(".")[index] ?? "").toString("utf8");

const freshUserAgent = () => {
  const ua = NodeCrypto.createECDH("prime256v1");
  ua.generateKeys();
  return {
    privateKey: ua.getPrivateKey(),
    p256dh: ua.getPublicKey(),
    auth: NodeCrypto.randomBytes(16),
  };
};

describe("encryptWebPushPayload", () => {
  it("reproduces the RFC 8291 Appendix A body and every intermediate", () => {
    const body = encryptWebPushPayload({
      plaintext: b64u(RFC8291.plaintext),
      p256dh: b64u(RFC8291.ua_public),
      auth: b64u(RFC8291.auth_secret),
      salt: b64u(RFC8291.salt),
      senderPrivateKey: b64u(RFC8291.as_private),
    });

    expect(enc(body)).toBe(RFC8291.body);
    expect(body.byteLength).toBe(144);

    const received = decryptAsUserAgent({
      body,
      uaPrivateKey: b64u(RFC8291.ua_private),
      auth: b64u(RFC8291.auth_secret),
    });
    expect({
      recordSize: received.recordSize,
      header: enc(received.header),
      ciphertext: enc(received.ciphertext),
      ecdh_secret: enc(received.ecdhSecret),
      PRK_key: enc(received.prkKey),
      key_info: enc(received.keyInfo),
      IKM: enc(received.ikm),
      PRK: enc(received.prk),
      cek_info: enc(received.cekInfo),
      CEK: enc(received.cek),
      nonce_info: enc(received.nonceInfo),
      NONCE: enc(received.nonce),
      padded: enc(received.padded),
      plaintext: enc(received.plaintext),
    }).toEqual({
      recordSize: 4096,
      header: RFC8291.header,
      ciphertext: RFC8291.ciphertext,
      ecdh_secret: RFC8291.ecdh_secret,
      PRK_key: RFC8291.PRK_key,
      key_info: RFC8291.key_info,
      IKM: RFC8291.IKM,
      PRK: RFC8291.PRK,
      cek_info: RFC8291.cek_info,
      CEK: RFC8291.CEK,
      nonce_info: RFC8291.nonce_info,
      NONCE: RFC8291.NONCE,
      padded: RFC8291.padded,
      plaintext: RFC8291.plaintext,
    });
  });

  it("round-trips through a fresh user agent key with a random salt and sender key", () => {
    const ua = freshUserAgent();
    const plaintext = JSON.stringify({ notification: { title: "Thread completed" } });

    const first = encryptWebPushPayload({ plaintext, p256dh: ua.p256dh, auth: ua.auth });
    const second = encryptWebPushPayload({ plaintext, p256dh: ua.p256dh, auth: ua.auth });

    expect(enc(first.subarray(0, 16))).not.toBe(enc(second.subarray(0, 16)));
    expect(enc(first.subarray(21, 86))).not.toBe(enc(second.subarray(21, 86)));
    expect(first.byteLength).toBe(86 + Buffer.byteLength(plaintext) + 1 + 16);
    expect(
      decryptAsUserAgent({
        body: first,
        uaPrivateKey: ua.privateKey,
        auth: ua.auth,
      }).plaintext.toString("utf8"),
    ).toBe(plaintext);
  });

  it("fills a 4096-byte body at the limit and rejects one byte more", () => {
    const ua = freshUserAgent();

    const atLimit = encryptWebPushPayload({
      plaintext: new Uint8Array(WEB_PUSH_MAX_PLAINTEXT_BYTES).fill(0x61),
      p256dh: ua.p256dh,
      auth: ua.auth,
    });

    expect(WEB_PUSH_MAX_PLAINTEXT_BYTES).toBe(3993);
    expect(atLimit.byteLength).toBe(4096);
    expect(() =>
      encryptWebPushPayload({
        plaintext: new Uint8Array(WEB_PUSH_MAX_PLAINTEXT_BYTES + 1),
        p256dh: ua.p256dh,
        auth: ua.auth,
      }),
    ).toThrow(RangeError);
  });

  it("refuses keys that did not come from parseSubscriptionKeys and a salt of the wrong size", () => {
    const ua = freshUserAgent();
    const offCurve = Buffer.from(ua.p256dh);
    offCurve[64] = (offCurve[64] ?? 0) ^ 0x01;
    const plaintext = "{}";

    expect(
      [
        { plaintext, p256dh: offCurve, auth: ua.auth },
        { plaintext, p256dh: ua.p256dh.subarray(0, 33), auth: ua.auth },
        { plaintext, p256dh: ua.p256dh, auth: ua.auth.subarray(0, 15) },
        { plaintext, p256dh: ua.p256dh, auth: ua.auth, salt: new Uint8Array(15) },
      ].map((input) => {
        try {
          encryptWebPushPayload(input);
          return "encrypted";
        } catch (error) {
          return error instanceof RangeError ? "RangeError" : "other";
        }
      }),
    ).toEqual(["RangeError", "RangeError", "RangeError", "RangeError"]);
  });
});

describe("parseSubscriptionKeys", () => {
  it("decodes a valid browser subscription", () => {
    const parsed = parseSubscriptionKeys({
      p256dh: RFC8291.ua_public,
      auth: RFC8291.auth_secret,
    });

    expect(Result.isSuccess(parsed)).toBe(true);
    const keys = Result.getOrThrow(parsed);
    expect(enc(keys.p256dh)).toBe(RFC8291.ua_public);
    expect(keys.auth.byteLength).toBe(16);
  });

  it("names the first unusable key", () => {
    const offCurve = b64u(RFC8291.ua_public);
    offCurve[64] = (offCurve[64] ?? 0) ^ 0x01;
    const compressed = Buffer.concat([
      Buffer.from([0x02]),
      b64u(RFC8291.ua_public).subarray(1, 33),
    ]);
    const wrongPrefix = b64u(RFC8291.ua_public);
    wrongPrefix[0] = 0x05;
    const auth = RFC8291.auth_secret;

    const failures = [
      { p256dh: `${RFC8291.ua_public.slice(0, -1)}!`, auth },
      { p256dh: enc(offCurve), auth },
      { p256dh: enc(compressed), auth },
      { p256dh: enc(wrongPrefix), auth },
      { p256dh: "", auth },
      { p256dh: RFC8291.ua_public, auth: enc(NodeCrypto.randomBytes(15)) },
      { p256dh: RFC8291.ua_public, auth: `${auth.slice(0, -2)}+/` },
    ].map((keys) =>
      Result.match(parseSubscriptionKeys(keys), {
        onSuccess: () => "ok",
        onFailure: (field) => field,
      }),
    );

    expect(failures).toEqual(["p256dh", "p256dh", "p256dh", "p256dh", "p256dh", "auth", "auth"]);
  });
});

describe("base64url", () => {
  it("round-trips bytes and rejects characters outside the URL-safe alphabet", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x00, 0x01]);

    expect(encodeBase64Url(bytes)).toBe("-_-_AAE");
    expect(Array.from(decodeBase64Url("-_-_AAE") ?? [])).toEqual(Array.from(bytes));
    expect(Array.from(decodeBase64Url("-_-_AAE=") ?? [])).toEqual(Array.from(bytes));
    expect(
      ["+/+/AAE", "-_-_ AAE", "-_-_AA.E", "A", "-_-_AAE==", "-_-_AA=E"].map(decodeBase64Url),
    ).toEqual([null, null, null, null, null, null]);
  });
});

describe("VAPID", () => {
  it("accepts the RFC 8292 example token with its key", () => {
    expect(verifyEs256Jwt(RFC8292_JWT, RFC8292_K)).toBe(true);
    expect(decodeJwtPart(RFC8292_JWT, 0)).toBe('{"typ":"JWT","alg":"ES256"}');
    expect(vapidAuthorizationHeader(RFC8292_JWT, RFC8292_K)).toBe(
      `vapid t=${RFC8292_JWT}, k=${RFC8292_K}`,
    );
  });

  it("signs a JWT with a generated key pair that verifies with a 64-byte signature", () => {
    const keyPair = generateVapidKeyPair();

    const jwt = createVapidJwt({
      audience: "https://web.push.apple.com",
      subject: "mailto:t3code-web-push@example.com",
      expiresAtSeconds: 1_700_043_200,
      ...keyPair,
    });

    expect(b64u(keyPair.publicKey)).toHaveLength(65);
    expect(b64u(keyPair.publicKey)[0]).toBe(0x04);
    expect(b64u(keyPair.privateKey)).toHaveLength(32);
    expect(isValidVapidKeyPair(keyPair)).toBe(true);
    expect(decodeJwtPart(jwt, 0)).toBe('{"typ":"JWT","alg":"ES256"}');
    expect(decodeJwtPart(jwt, 1)).toBe(
      '{"aud":"https://web.push.apple.com","exp":1700043200,"sub":"mailto:t3code-web-push@example.com"}',
    );
    expect(verifyEs256Jwt(jwt, keyPair.publicKey)).toBe(true);
    expect(verifyEs256Jwt(jwt, generateVapidKeyPair().publicKey)).toBe(false);
  });

  it("accepts only a key pair whose public key is the private key's point", () => {
    const keyPair = { publicKey: RFC8291.as_public, privateKey: RFC8291.as_private };
    const other = generateVapidKeyPair();
    const signWith = (pair: { publicKey: string; privateKey: string }) => () =>
      createVapidJwt({
        audience: "https://web.push.apple.com",
        subject: "mailto:t3code-web-push@example.com",
        expiresAtSeconds: 1_700_043_200,
        ...pair,
      });

    expect(isValidVapidKeyPair(keyPair)).toBe(true);
    expect(signWith(keyPair)).not.toThrow();
    const invalid = [
      { publicKey: other.publicKey, privateKey: keyPair.privateKey },
      { publicKey: keyPair.publicKey, privateKey: enc(Buffer.alloc(32)) },
      { publicKey: keyPair.publicKey, privateKey: enc(b64u(keyPair.privateKey).subarray(1)) },
      { publicKey: enc(b64u(keyPair.publicKey).subarray(0, 33)), privateKey: keyPair.privateKey },
      { publicKey: keyPair.publicKey, privateKey: `${keyPair.privateKey.slice(0, -1)}*` },
      // Same bytes, but not the unpadded canonical text a push service expects in `k=`.
      { publicKey: `${keyPair.publicKey}=`, privateKey: keyPair.privateKey },
      { publicKey: `${keyPair.publicKey.slice(0, -1)}9`, privateKey: keyPair.privateKey },
    ];

    expect(invalid.map(isValidVapidKeyPair)).toEqual(invalid.map(() => false));
    for (const pair of invalid) {
      expect(signWith(pair)).toThrow(RangeError);
    }
  });

  it("accepts only contact subjects on public hosts", () => {
    const subjects = {
      "mailto:t3code-web-push@example.com": true,
      "https://example.com/contact": true,
      "mailto:me@localhost": false,
      "mailto:me@printer.local": false,
      "https://localhost:3773": false,
      "https://box.local/": false,
      "mailto: me@example.com": false,
      "mailto:<me@example.com>": false,
      "mailto:@example.com": false,
      "mailto:example.com": false,
      "me@example.com": false,
      "http://example.com": false,
    };

    expect(
      Object.fromEntries(Object.keys(subjects).map((s) => [s, isValidVapidSubject(s)])),
    ).toEqual(subjects);
  });
});

describe("isAllowedPushEndpoint", () => {
  it("allows only HTTPS endpoints on known push services", () => {
    const endpoints = {
      "https://web.push.apple.com/QGuQyavXutnMHXSMiOfkF6yJ": true,
      "https://web.push.apple.com:443/abc": true,
      "https://api.push.apple.com/abc": true,
      "https://fcm.googleapis.com/fcm/send/abc:def": true,
      "https://updates.push.services.mozilla.com/wpush/v2/abc": true,
      "https://eu.push.services.mozilla.com/wpush/v2/abc": true,
      "https://wns2-by3p.notify.windows.com/w/?token=abc": true,
      "http://web.push.apple.com/abc": false,
      "https://user:pass@web.push.apple.com/abc": false,
      "https://web.push.apple.com:8443/abc": false,
      "https://evilpush.apple.com/abc": false,
      "https://web.push.apple.com.attacker.example/abc": false,
      "https://web.push.apple.com./abc": false,
      "https://fcm.googleapis.com.attacker.example/abc": false,
      "https://notify.windows.com/abc": false,
      "https://127.0.0.1/abc": false,
      "https://localhost/abc": false,
      "not a url": false,
    };

    expect(
      Object.fromEntries(Object.keys(endpoints).map((e) => [e, isAllowedPushEndpoint(e)])),
    ).toEqual(endpoints);
  });
});

describe("normalizeAppOrigin", () => {
  it("returns bare HTTPS origins and local-dev HTTP origins, else null", () => {
    const origins = {
      "https://box.tail1234.ts.net": "https://box.tail1234.ts.net",
      "https://box.tail1234.ts.net:8443": "https://box.tail1234.ts.net:8443",
      "http://localhost:5733": "http://localhost:5733",
      "http://127.0.0.1:3773": "http://127.0.0.1:3773",
      "https://box.tail1234.ts.net/": null,
      "https://box.tail1234.ts.net/settings": null,
      "https://box.tail1234.ts.net?x=1": null,
      "https://user@box.tail1234.ts.net": null,
      "HTTPS://Box.tail1234.ts.net": null,
      "https://box.tail1234.ts.net:443": null,
      "http://box.tail1234.ts.net": null,
      "javascript:alert(1)": null,
      "": null,
    };

    expect(Object.fromEntries(Object.keys(origins).map((o) => [o, normalizeAppOrigin(o)]))).toEqual(
      origins,
    );
  });
});
