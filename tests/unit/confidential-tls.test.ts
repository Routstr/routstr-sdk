/**
 * Vendored TLS fork (client/confidential/tls-fork): certificate path
 * validation and handshake checks (TLS-01, TLS-02, TLS-04,
 * TLS-05, TLS-06, TLS-07, TLS-10).
 *
 * Every certificate is generated at test time with WebCrypto; no key
 * material is stored in the repository.
 */

import { beforeAll, describe, expect, it } from "vitest";
import * as x509 from "@peculiar/x509";
import { AsnConvert } from "@peculiar/asn1-schema";
import {
  GeneralName,
  GeneralSubtree,
  GeneralSubtrees,
  NameConstraints,
} from "@peculiar/asn1-x509";

import { makeTLSClient } from "../../client/confidential/tls-fork/lib/index.js";
import { setCryptoImplementation } from "../../client/confidential/tls-fork/lib/crypto/index.js";
import { webcryptoCrypto } from "../../client/confidential/tls-fork/lib/crypto/webcrypto.js";
import { verifyCertificateChain } from "../../client/confidential/tls-fork/lib/utils/parse-certificate.js";
import { loadX509FromDer } from "../../client/confidential/tls-fork/lib/utils/x509.js";
import {
  areUint8ArraysEqualConstantTime,
  concatenateUint8Arrays,
  generateIV,
} from "../../client/confidential/tls-fork/lib/utils/generics.js";
import { deriveTrafficKeysForSide } from "../../client/confidential/tls-fork/lib/utils/decryption-utils.js";
import { encryptWrappedRecord } from "../../client/confidential/tls-fork/lib/utils/wrapped-record.js";
import { packFinishMessagePacket } from "../../client/confidential/tls-fork/lib/utils/finish-messages.js";
import { getSignatureDataTls13 } from "../../client/confidential/tls-fork/lib/utils/parse-certificate.js";
import { CuProverBackend } from "../../client/confidential/prover";
import { ConfidentialConnection } from "../../client/confidential/connection";
import { chatSuffixKeys } from "../../client/confidential/suffix";
import { VENICE_CHAT } from "./fixtures/chat";

setCryptoImplementation(webcryptoCrypto);
x509.cryptoProvider.set(globalThis.crypto);

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const HOST = "api.venice.ai";
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

type Issued = { cert: x509.X509Certificate; keys: CryptoKeyPair };
let serial = 1;

async function issue(opts: {
  subject: string;
  issuer?: Issued;
  ca?: boolean;
  pathLength?: number;
  keyUsage?: number;
  eku?: string[];
  san?: string[];
  extra?: x509.Extension[];
  /** The subject's key (default P-256) and the issuer's signing algorithm. */
  keyAlg?: object;
  signAlg?: object;
  /** The subject's key pair, when it is given rather than generated. */
  keys?: CryptoKeyPair;
}): Promise<Issued> {
  const keys =
    opts.keys ??
    ((await crypto.subtle.generateKey((opts.keyAlg ?? ALG) as never, true, ["sign", "verify"])) as CryptoKeyPair);
  const extensions: x509.Extension[] = [];
  if (opts.ca !== undefined) {
    extensions.push(new x509.BasicConstraintsExtension(opts.ca, opts.pathLength, true));
  }
  if (opts.keyUsage !== undefined) {
    extensions.push(new x509.KeyUsagesExtension(opts.keyUsage, true));
  }
  if (opts.eku) {
    extensions.push(new x509.ExtendedKeyUsageExtension(opts.eku));
  }
  if (opts.san) {
    extensions.push(
      new x509.SubjectAlternativeNameExtension(opts.san.map((value) => ({ type: "dns" as const, value }))),
    );
  }
  extensions.push(await x509.SubjectKeyIdentifierExtension.create(keys.publicKey));
  if (opts.issuer) {
    extensions.push(await x509.AuthorityKeyIdentifierExtension.create(opts.issuer.keys.publicKey));
  }
  extensions.push(...(opts.extra ?? []));
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: (serial++).toString(16).padStart(2, "0"),
    subject: opts.subject,
    issuer: opts.issuer ? opts.issuer.cert.subject : opts.subject,
    notBefore: new Date(now - 3600_000),
    notAfter: new Date(now + 86400_000),
    publicKey: keys.publicKey,
    signingKey: opts.issuer ? opts.issuer.keys.privateKey : keys.privateKey,
    signingAlgorithm: opts.signAlg ?? (opts.issuer ? ALG : (opts.keyAlg ?? ALG)),
    extensions,
  });
  return { cert, keys };
}

const load = (i: Issued) => loadX509FromDer(new Uint8Array(i.cert.rawData));

async function verify(chain: Issued[], root: Issued, host = HOST) {
  return verifyCertificateChain(chain.map(load), host, quiet as never, undefined, [load(root)]);
}

const { keyCertSign, cRLSign, digitalSignature } = x509.KeyUsageFlags;

function nameConstraintsExt(permittedDns: string[]): x509.Extension {
  const nc = new NameConstraints({
    permittedSubtrees: new GeneralSubtrees(
      permittedDns.map((d) => new GeneralSubtree({ base: new GeneralName({ dNSName: d }) })),
    ),
  });
  return new x509.Extension("2.5.29.30", true, AsnConvert.serialize(nc));
}

describe("tls-fork distrusted CA keys (TLS-24)", () => {
  /** `like` with another subject key, signed by `issuer`. */
  async function withKey(like: Issued, spki: string, issuer: Issued): Promise<Issued> {
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: "7f",
      subject: like.cert.subject,
      issuer: issuer.cert.subject,
      notBefore: like.cert.notBefore,
      notAfter: like.cert.notAfter,
      publicKey: new x509.PublicKey(Uint8Array.from(Buffer.from(spki, "hex"))),
      signingKey: issuer.keys.privateKey,
      signingAlgorithm: ALG,
      extensions: like.cert.extensions,
    });
    return { cert, keys: like.keys };
  }

  it("refuses each of them as an intermediate and as a leaf, whatever root it is under", async () => {
    const { DISTRUSTED_SPKIS } = await import("../../client/confidential/tls-fork/lib/utils/distrusted-spkis.js");
    expect(DISTRUSTED_SPKIS.size).toBeGreaterThanOrEqual(8);
    const root = await issue({ subject: "CN=Test Root", ca: true });
    const inter = await issue({ subject: "CN=Test Intermediate", issuer: root, ca: true });
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: inter, san: [HOST] });
    await verify([leaf, inter], root);
    for (const spki of DISTRUSTED_SPKIS as Set<string>) {
      const badInter = await withKey(inter, spki, root);
      await expect(verify([leaf, badInter], root)).rejects.toThrow(/distrusted public key/);
      const badLeaf = await withKey(leaf, spki, inter);
      await expect(verify([badLeaf, inter], root)).rejects.toThrow(/distrusted public key/);
    }
  });

  it("has no root above them", async () => {
    const { MOZILLA_ROOT_CA_LIST } = await import("../../client/confidential/tls-fork/lib/utils/mozilla-root-cas.js");
    const names = (MOZILLA_ROOT_CA_LIST as string[]).map((pem) => new x509.X509Certificate(pem).subject);
    expect(names.length).toBeGreaterThan(100);
    expect(names.filter((n) => /emSign ECC Root CA - G3/.test(n))).toEqual([]);
    expect(names.some((n) => /GTS Root R4/.test(n))).toBe(true);
  });
});

describe("tls-fork certificate path validation (TLS-02)", () => {
  let root: Issued;
  let inter: Issued;

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
    inter = await issue({
      subject: "CN=Test Intermediate",
      issuer: root,
      ca: true,
      pathLength: 0,
      keyUsage: keyCertSign | cRLSign,
    });
  });

  it("accepts root -> CA intermediate -> leaf (positive control)", async () => {
    const leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: inter,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: [HOST],
    });
    await expect(verify([leaf, inter], root)).resolves.toBeUndefined();
    // and the hostname still binds
    await expect(verify([leaf, inter], root, "example.com")).rejects.toThrow(/not for host/);
  });

  it("rejects a leaf signed by a non-CA end-entity certificate", async () => {
    const endEntity = await issue({
      subject: "CN=node.attacker.example",
      issuer: root,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: ["node.attacker.example"],
    });
    const forged = await issue({ subject: `CN=${HOST}`, issuer: endEntity, san: [HOST] });
    await expect(verify([forged, endEntity], root)).rejects.toThrow(/not a CA/);
  });

  it("rejects an issuer without keyCertSign", async () => {
    const noSign = await issue({
      subject: "CN=CA without keyCertSign",
      issuer: root,
      ca: true,
      keyUsage: digitalSignature,
    });
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: noSign, san: [HOST] });
    await expect(verify([leaf, noSign], root)).rejects.toThrow(/keyCertSign/);
  });

  it("rejects a leaf outside the issuer's nameConstraints", async () => {
    const constrained = await issue({
      subject: "CN=Constrained CA",
      issuer: root,
      ca: true,
      keyUsage: keyCertSign,
      extra: [nameConstraintsExt([".attacker.example"])],
    });
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: constrained, san: [HOST] });
    await expect(verify([leaf, constrained], root)).rejects.toThrow(/permitted dNSName/);
    // a name inside the subtree is accepted
    const inside = await issue({
      subject: "CN=www.attacker.example",
      issuer: constrained,
      san: ["www.attacker.example"],
    });
    await expect(verify([inside, constrained], root, "www.attacker.example")).resolves.toBeUndefined();
  });

  it("rejects a leaf carrying an unknown critical extension", async () => {
    const leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: inter,
      san: [HOST],
      extra: [new x509.Extension("1.3.6.1.4.1.55555.1", true, new Uint8Array([0x05, 0x00]))],
    });
    await expect(verify([leaf, inter], root)).rejects.toThrow(/unhandled critical/);
  });

  it("enforces pathLenConstraint", async () => {
    // inter has pathLength 0, so it may not issue another CA that issues the leaf
    const sub = await issue({ subject: "CN=Sub CA", issuer: inter, ca: true, keyUsage: keyCertSign });
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: sub, san: [HOST] });
    await expect(verify([leaf, sub, inter], root)).rejects.toThrow(/pathLenConstraint/);
  });

  it("rejects a leaf whose EKU lacks serverAuth", async () => {
    const leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: inter,
      san: [HOST],
      eku: ["1.3.6.1.5.5.7.3.2"],
    });
    await expect(verify([leaf, inter], root)).rejects.toThrow(/serverAuth/);
  });

  it("rejects a leaf whose keyUsage lacks digitalSignature (TLS-14)", async () => {
    const leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: inter,
      san: [HOST],
      keyUsage: keyCertSign,
      eku: [SERVER_AUTH],
    });
    await expect(verify([leaf, inter], root)).rejects.toThrow(/digitalSignature/);
    // without a keyUsage extension at all the leaf is accepted
    const noKu = await issue({ subject: `CN=${HOST}`, issuer: inter, san: [HOST], eku: [SERVER_AUTH] });
    await expect(verify([noKu, inter], root)).resolves.toBeUndefined();
  });

  it("tries other issuer candidates when one fails", async () => {
    // two intermediates with the same name and key id; the first is not a CA
    const keys = (await crypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
    const mk = async (ca: boolean) => {
      const now = Date.now();
      const cert = await x509.X509CertificateGenerator.create({
        serialNumber: (serial++).toString(16).padStart(2, "0"),
        subject: "CN=Twin CA",
        issuer: root.cert.subject,
        notBefore: new Date(now - 3600_000),
        notAfter: new Date(now + 86400_000),
        publicKey: keys.publicKey,
        signingKey: root.keys.privateKey,
        signingAlgorithm: ALG,
        extensions: [
          new x509.BasicConstraintsExtension(ca, undefined, true),
          await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
        ],
      });
      return { cert, keys };
    };
    const bad = await mk(false);
    const good = await mk(true);
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: good, san: [HOST] });
    await expect(verify([leaf, bad, good], root)).resolves.toBeUndefined();
  });

  it("does not trust a non-CA certificate supplied as a root", async () => {
    const fakeRoot = await issue({ subject: "CN=Not a CA", ca: false, keyUsage: digitalSignature });
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: fakeRoot, san: [HOST] });
    await expect(verify([leaf], fakeRoot)).rejects.toThrow(/Missing issuer/);
  });
});

describe("tls-fork hostname matching (TLS-04)", () => {
  let root: Issued;
  beforeAll(async () => {
    root = await issue({ subject: "CN=Host Test Root", ca: true, keyUsage: keyCertSign });
  });

  it("wildcard matches one leftmost label only, never the base domain", async () => {
    const leaf = await issue({ subject: "CN=wild", issuer: root, san: ["*.venice.ai"] });
    await expect(verify([leaf], root, "api.venice.ai")).resolves.toBeUndefined();
    await expect(verify([leaf], root, "API.Venice.AI.")).resolves.toBeUndefined();
    await expect(verify([leaf], root, "venice.ai")).rejects.toThrow(/not for host/);
    await expect(verify([leaf], root, "a.api.venice.ai")).rejects.toThrow(/not for host/);
  });

  it("rejects wildcards outside the leftmost label and bare '*.tld'", async () => {
    const mid = await issue({ subject: "CN=mid", issuer: root, san: ["api.*.ai"] });
    await expect(verify([mid], root, "api.venice.ai")).rejects.toThrow(/not for host/);
    const tld = await issue({ subject: "CN=tld", issuer: root, san: ["*.ai"] });
    await expect(verify([tld], root, "venice.ai")).rejects.toThrow(/not for host/);
  });

  it("ignores CN when SAN dNSNames are present", async () => {
    const leaf = await issue({ subject: `CN=${HOST}`, issuer: root, san: ["other.example"] });
    await expect(verify([leaf], root, HOST)).rejects.toThrow(/not for host/);
    const cnOnly = await issue({ subject: `CN=${HOST}`, issuer: root });
    await expect(verify([cnOnly], root, HOST)).resolves.toBeUndefined();
  });
});

describe("tls-fork record helpers (TLS-05, TLS-06)", () => {
  it("XORs the full 64-bit sequence number into the IV", () => {
    const iv = new Uint8Array(12);
    const hi = generateIV(iv, 2 ** 32);
    expect(Array.from(hi)).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
    expect(Array.from(generateIV(iv, 0))).not.toEqual(Array.from(hi));
    expect(() => generateIV(iv, 2 ** 48 + 1)).toThrow(/out of range/);
    expect(() => generateIV(iv, -1)).toThrow(/out of range/);
  });

  it("constant-time compare", () => {
    expect(areUint8ArraysEqualConstantTime(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(areUint8ArraysEqualConstantTime(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(areUint8ArraysEqualConstantTime(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ServerHello handling (TLS-01, TLS-07, TLS-10)

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u24 = (n: number) => [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
function ext(type: number, data: number[]): number[] {
  return [...u16(type), ...u16(data.length), ...data];
}

async function x25519Public(): Promise<number[]> {
  const kp = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  return Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
}

async function serverHelloRecord(opts: { suite: number; tls13?: boolean; duplicateAlpn?: boolean }) {
  const exts: number[] = [];
  if (opts.tls13 !== false) {
    exts.push(...ext(0x002b, [0x03, 0x04]));
    exts.push(...ext(0x0033, [0x00, 0x1d, ...u16(32), ...(await x25519Public())]));
  }
  if (opts.duplicateAlpn) {
    const alpn = [...u16(9), 8, ...Array.from(new TextEncoder().encode("http/1.1"))];
    exts.push(...ext(0x0010, alpn), ...ext(0x0010, alpn));
  }
  const body = [
    0x03, 0x03,
    ...Array.from(crypto.getRandomValues(new Uint8Array(32))),
    0x00, // empty legacy_session_id_echo
    ...u16(opts.suite),
    0x00,
    ...u16(exts.length),
    ...exts,
  ];
  const hs = [0x02, ...u24(body.length), ...body];
  return new Uint8Array([0x16, 0x03, 0x03, ...u16(hs.length), ...hs]);
}

function newClient() {
  const ended: unknown[] = [];
  const client = makeTLSClient({
    host: HOST,
    cipherSuites: ["TLS_AES_128_GCM_SHA256"],
    supportedProtocolVersions: ["TLS1_3"],
    namedCurves: ["X25519"],
    applicationLayerProtocols: ["http/1.1"],
    logger: quiet,
    write: async () => {},
    onTlsEnd: (err?: Error) => {
      ended.push(err);
    },
  } as never);
  return { client, ended };
}

describe("tls-fork ServerHello checks (TLS-01, TLS-07, TLS-10)", () => {
  it("accepts the offered TLS 1.3 suite (positive control)", async () => {
    const { client } = newClient();
    await client.startHandshake();
    await client.handleReceivedBytes(await serverHelloRecord({ suite: 0x1301 }));
    expect(client.hasEnded()).toBe(false);
    expect(client.getMetadata()).toMatchObject({ cipherSuite: "TLS_AES_128_GCM_SHA256", version: "TLS1_3" });
  });

  it("rejects a cipher suite that was not offered", async () => {
    const { client, ended } = newClient();
    await client.startHandshake();
    await expect(
      client.handleReceivedBytes(await serverHelloRecord({ suite: 0x1303 })),
    ).rejects.toThrow(/not offered/);
    expect(client.hasEnded()).toBe(true);
    expect(ended.length).toBe(1);
  });

  it("rejects a TLS 1.2 ServerHello", async () => {
    const { client } = newClient();
    await client.startHandshake();
    await expect(
      client.handleReceivedBytes(await serverHelloRecord({ suite: 0x1301, tls13: false })),
    ).rejects.toThrow(/TLS1_2.*not offered/);
    const { client: c2 } = newClient();
    await c2.startHandshake();
    await expect(
      c2.handleReceivedBytes(await serverHelloRecord({ suite: 0xc013, tls13: false })),
    ).rejects.toThrow(/not offered/);
  });

  it("rejects duplicate extensions", async () => {
    const { client } = newClient();
    await client.startHandshake();
    await expect(
      client.handleReceivedBytes(await serverHelloRecord({ suite: 0x1301, duplicateAlpn: true })),
    ).rejects.toThrow(/Duplicate extension/);
  });

  it("ends the client when a record fails to decrypt (TLS-10)", async () => {
    const { client, ended } = newClient();
    await client.startHandshake();
    await client.handleReceivedBytes(await serverHelloRecord({ suite: 0x1301 }));
    const garbage = crypto.getRandomValues(new Uint8Array(40));
    await expect(
      client.handleReceivedBytes(new Uint8Array([0x17, 0x03, 0x03, ...u16(garbage.length), ...garbage])),
    ).rejects.toThrow();
    expect(client.hasEnded()).toBe(true);
    expect(ended.length).toBe(1);
    // later records are dropped, not processed
    await expect(
      client.handleReceivedBytes(new Uint8Array([0x17, 0x03, 0x03, ...u16(garbage.length), ...garbage])),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Server flight order and CertificateVerify (TLS-11), record padding (TLS-12)
//
// A fake TLS 1.3 server drives the client in its v2 "external" mode, where the
// handshake traffic secrets are injected (as the 2PC does), so the test picks
// them and can encrypt the server flight itself. Before TLS-11 a flight of
// EncryptedExtensions, Certificate, Finished (no CertificateVerify) completed
// the handshake: whoever knew the ECDHE secret could impersonate the provider.

const SUITE = "TLS_AES_128_GCM_SHA256";

function hsMsg(type: number, body: number[] | Uint8Array): Uint8Array {
  const b = Array.from(body);
  return new Uint8Array([type, ...u24(b.length), ...b]);
}

async function p256Point(): Promise<Uint8Array> {
  const kp = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  return new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
}

/** ECDSA r‖s (WebCrypto) → DER ECDSA-Sig-Value, as TLS carries it. */
function derEcdsaSig(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = Array.from(b.slice(i));
    if (v[0] & 0x80) v = [0, ...v];
    return [0x02, v.length, ...v];
  };
  const half = raw.length / 2;
  const body = [...int(raw.slice(0, half)), ...int(raw.slice(half))];
  return new Uint8Array(body.length < 0x80 ? [0x30, body.length, ...body] : [0x30, 0x81, body.length, ...body]);
}

/** The server side of one handshake: builds and seals the flight under s_hs. */
class FakeServer {
  transcript: Uint8Array[] = [];
  private seq = 0;
  constructor(
    private readonly sHs: Uint8Array,
    clientHello: Uint8Array,
  ) {
    this.transcript.push(clientHello);
  }

  async serverHello(): Promise<Uint8Array> {
    const msg = await this.serverHelloMsg();
    return new Uint8Array([0x16, 0x03, 0x03, ...u16(msg.length), ...msg]);
  }

  /** The ServerHello message, without a record around it. */
  async serverHelloMsg(): Promise<Uint8Array> {
    const exts = [
      ...ext(0x002b, [0x03, 0x04]),
      ...ext(0x0033, [0x00, 0x17, ...u16(65), ...Array.from(await p256Point())]),
    ];
    const body = [
      0x03, 0x03,
      ...Array.from(crypto.getRandomValues(new Uint8Array(32))),
      0x00,
      ...u16(0x1301),
      0x00,
      ...u16(exts.length),
      ...exts,
    ];
    const msg = hsMsg(0x02, body);
    this.transcript.push(msg);
    return msg;
  }

  encryptedExtensions(): Uint8Array {
    const msg = hsMsg(0x08, [0x00, 0x00]);
    this.transcript.push(msg);
    return msg;
  }

  certificate(chain: Issued[]): Uint8Array {
    const list: number[] = [];
    for (const c of chain) {
      const der = new Uint8Array(c.cert.rawData);
      list.push(...u24(der.length), ...Array.from(der), 0x00, 0x00);
    }
    const msg = hsMsg(0x0b, [0x00, ...u24(list.length), ...list]);
    this.transcript.push(msg);
    return msg;
  }

  /** The signer's ECDSA signature (r‖s) over the transcript so far. */
  async signature(signer: Issued): Promise<Uint8Array> {
    const data = await getSignatureDataTls13(this.transcript, SUITE);
    return new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.keys.privateKey, data),
    );
  }

  async certificateVerify(signer: Issued): Promise<Uint8Array> {
    const sig = derEcdsaSig(await this.signature(signer));
    return this.add(hsMsg(0x0f, [0x04, 0x03, ...u16(sig.length), ...Array.from(sig)]));
  }

  /** Any handshake message, as given, into the transcript. */
  add(msg: Uint8Array): Uint8Array {
    this.transcript.push(msg);
    return msg;
  }

  async finished(): Promise<Uint8Array> {
    const msg = (await packFinishMessagePacket({
      secret: this.sHs,
      handshakeMessages: this.transcript,
      cipherSuite: SUITE,
    })) as Uint8Array;
    this.transcript.push(msg);
    return msg;
  }

  /**
   * One encrypted record (a handshake record unless `type` says otherwise);
   * `padding` zero bytes after the type.
   */
  async seal(msg: Uint8Array, padding = 0, type = 0x16, outer = 0x17): Promise<Uint8Array> {
    const { encKey, iv } = await deriveTrafficKeysForSide(this.sHs, SUITE);
    const plaintext = concatenateUint8Arrays([msg, new Uint8Array([type]), new Uint8Array(padding)]);
    const { ciphertext } = (await encryptWrappedRecord(plaintext, {
      key: encKey,
      iv,
      recordNumber: this.seq++,
      cipherSuite: SUITE,
      version: "TLS1_3",
      recordHeaderOpts: { type: outer === 0x16 ? "HELLO" : "WRAPPED_RECORD", version: "TLS1_2" },
    } as never)) as { ciphertext: Uint8Array };
    return new Uint8Array([outer, 0x03, 0x03, ...u16(ciphertext.length), ...ciphertext]);
  }
}

async function externalClient(root: Issued, serverHello = true) {
  const written: Uint8Array[] = [];
  const ended: unknown[] = [];
  const appData: Uint8Array[] = [];
  let handshakes = 0;
  let serverHellos = 0;
  const cHs = crypto.getRandomValues(new Uint8Array(32));
  const sHs = crypto.getRandomValues(new Uint8Array(32));
  const client = makeTLSClient({
    host: HOST,
    rootCAs: [load(root)],
    cipherSuites: [SUITE],
    supportedProtocolVersions: ["TLS1_3"],
    namedCurves: ["SECP256R1"],
    applicationLayerProtocols: ["http/1.1"],
    logger: quiet,
    write: async ({ content }: { content: Uint8Array }) => {
      written.push(content);
    },
    onHandshake: () => {
      handshakes++;
    },
    onApplicationData: (data: Uint8Array) => {
      appData.push(data);
    },
    onTlsEnd: (err?: Error) => {
      ended.push(err);
    },
    external: {
      keyShare: await p256Point(),
      onServerHello: async () => {
        serverHellos++;
        return { clientHs: cHs, serverHs: sHs };
      },
      onServerFinished: async () => ({
        serverAp0: crypto.getRandomValues(new Uint8Array(32)),
        clientAp1: crypto.getRandomValues(new Uint8Array(32)),
      }),
    },
  } as never);
  await client.startHandshake();
  const server = new FakeServer(sHs, written[0]);
  if (serverHello) {
    await client.handleReceivedBytes(await server.serverHello());
  }
  return {
    client,
    server,
    ended,
    appData,
    handshakes: () => handshakes,
    serverHellos: () => serverHellos,
  };
}

describe("tls-fork server flight (TLS-11, TLS-12)", () => {
  let root: Issued;
  let leaf: Issued;
  let attacker: Issued;

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
    leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: root,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: [HOST],
    });
    // Anyone's own certificate for the host: a valid key, no trust path.
    attacker = await issue({
      subject: `CN=${HOST}`,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: [HOST],
    });
  });

  it("completes a full flight (positive control)", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf)));
    await client.handleReceivedBytes(await server.seal(await server.finished()));
    expect(client.hasEnded()).toBe(false);
    expect(handshakes()).toBe(1);
  });

  it("rejects a Finished without CertificateVerify", async () => {
    const { client, server, ended, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await expect(client.handleReceivedBytes(await server.seal(await server.finished()))).rejects.toThrow(
      /without CertificateVerify/,
    );
    expect(client.hasEnded()).toBe(true);
    expect(ended.length).toBe(1);
    expect(handshakes()).toBe(0);
  });

  it("rejects a second Certificate message (the key CertificateVerify is checked against)", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    // The attacker's own certificate after the validated chain; its key
    // would sign CertificateVerify while `certificatesVerified` stays true.
    await expect(
      client.handleReceivedBytes(await server.seal(server.certificate([attacker]))),
    ).rejects.toThrow(/duplicate Certificate/);
    expect(client.hasEnded()).toBe(true);
    expect(handshakes()).toBe(0);
  });

  it("rejects a CertificateVerify by a key that is not the verified chain's", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await expect(
      client.handleReceivedBytes(await server.seal(await server.certificateVerify(attacker))),
    ).rejects.toThrow(/signature verification failed/);
    expect(handshakes()).toBe(0);
  });

  it("rejects a Certificate before EncryptedExtensions", async () => {
    const { client, server } = await externalClient(root);
    await expect(client.handleReceivedBytes(await server.seal(server.certificate([leaf])))).rejects.toThrow(
      /before EncryptedExtensions/,
    );
  });

  it("rejects handshake messages after the handshake other than tickets and KeyUpdate", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf)));
    await client.handleReceivedBytes(await server.seal(await server.finished()));
    expect(handshakes()).toBe(1);
    // Post-handshake records are under s_ap_0 (random here): seal under it.
    const keys = client.getKeys() as { serverSecret: Uint8Array } | undefined;
    const post = new FakeServer(keys!.serverSecret, new Uint8Array());
    await expect(client.handleReceivedBytes(await post.seal(hsMsg(0x02, [0x03, 0x03])))).rejects.toThrow(
      /after the handshake/,
    );
  });

  it("strips TLS 1.3 record padding before reading the content type (TLS-12)", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions(), 7));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf]), 300));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf), 1));
    await client.handleReceivedBytes(await server.seal(await server.finished()));
    expect(client.hasEnded()).toBe(false);
    expect(handshakes()).toBe(1);
  });

  it("rejects a record with no content type at all", async () => {
    const { client, server } = await externalClient(root);
    const { encKey, iv } = await deriveTrafficKeysForSide(server["sHs" as never] as never, SUITE);
    const { ciphertext } = (await encryptWrappedRecord(new Uint8Array(8), {
      key: encKey,
      iv,
      recordNumber: 0,
      cipherSuite: SUITE,
      version: "TLS1_3",
      recordHeaderOpts: { type: "WRAPPED_RECORD", version: "TLS1_2" },
    } as never)) as { ciphertext: Uint8Array };
    await expect(
      client.handleReceivedBytes(new Uint8Array([0x17, 0x03, 0x03, ...u16(ciphertext.length), ...ciphertext])),
    ).rejects.toThrow(/without a content type/);
  });
});

// ---------------------------------------------------------------------------
// One accepted server flight per signature (TLS-17).
//
// The node holds s_hs, so it can open the provider's flight, change it, seal
// it again and recompute the Finished. Everything up to Certificate is under
// the provider's signature. Whatever the client accepts after that point, or
// in the encoding of the signature, gives the node as many transcripts, hence
// values of th_SF, as it likes, with the two-party key schedule's challenge
// already known to it. Each test builds such a flight with a Finished that is
// correct for the changed transcript, so only the rule under test refuses it.

describe("tls-fork accepts one server flight per signature (TLS-17)", () => {
  let root: Issued;
  let leaf: Issued;

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
    leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: root,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: [HOST],
    });
  });

  /** The flight up to Certificate, then what `rest` adds, then the Finished. */
  async function flight(rest: (server: FakeServer) => Promise<Uint8Array[]>, finished = true) {
    const c = await externalClient(root);
    const { client, server } = c;
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    const run = async () => {
      for (const msg of await rest(server)) {
        await client.handleReceivedBytes(await server.seal(msg));
      }
      if (finished) {
        await client.handleReceivedBytes(await server.seal(await server.finished()));
      }
    };
    return { ...c, run };
  }

  const cv = (sig: Uint8Array, trailing: number[] = []) =>
    hsMsg(0x0f, [0x04, 0x03, ...u16(sig.length), ...Array.from(sig), ...trailing]);

  async function refused(rest: (server: FakeServer) => Promise<Uint8Array[]>, why: RegExp, finished = true) {
    const { client, run, handshakes } = await flight(rest, finished);
    await expect(run()).rejects.toThrow(why);
    expect(client.hasEnded()).toBe(true);
    expect(handshakes()).toBe(0);
  }

  it("completes the unchanged flight (positive control)", async () => {
    const { client, run, handshakes } = await flight(async (s) => [await s.certificateVerify(leaf)]);
    await run();
    expect(client.hasEnded()).toBe(false);
    expect(handshakes()).toBe(1);
  });

  it("rejects bytes after the signature in CertificateVerify", async () => {
    await refused(
      async (s) => [s.add(cv(derEcdsaSig(await s.signature(leaf)), [0xaa, 0xbb, 0xcc]))],
      /trailing bytes in CertificateVerify/,
    );
  });

  it("rejects an ECDSA signature that is not the DER encoding of (r, s)", async () => {
    const variants: ((der: number[]) => number[])[] = [
      // a byte after the SEQUENCE, inside the signature field
      (der) => [...der, 0x00],
      // the SEQUENCE length in long form
      (der) => [0x30, 0x81, der[1], ...der.slice(2)],
      // r with one more leading zero byte
      (der) => [0x30, der[1] + 1, 0x02, der[3] + 1, 0x00, ...der.slice(4)],
      // an empty third element
      (der) => [0x30, der[1] + 2, ...der.slice(2), 0x05, 0x00],
    ];
    for (const variant of variants) {
      await refused(
        async (s) => [s.add(cv(new Uint8Array(variant(Array.from(derEcdsaSig(await s.signature(leaf)))))))],
        /not DER encoded/,
        false,
      );
    }
  });

  it("rejects an INTEGER of the signature without its sign byte", async () => {
    // Sign until r has its top bit set, then drop the zero byte DER puts in
    // front of it (a negative INTEGER, read as the same unsigned r).
    await refused(
      async (s) => {
        for (;;) {
          const der = Array.from(derEcdsaSig(await s.signature(leaf)));
          if (der[3] === 33) {
            return [s.add(cv(new Uint8Array([0x30, der[1] - 1, 0x02, 32, ...der.slice(5)])))];
          }
        }
      },
      /not DER encoded/,
      false,
    );
  });

  it("rejects a message between CertificateVerify and Finished", async () => {
    // an unknown type, a NewSessionTicket, a CertificateRequest
    const ticket = [0, 0, 0, 60, 0, 0, 0, 0, 1, 0, ...u16(4), 1, 2, 3, 4, 0, 0];
    for (const extra of [hsMsg(0xfe, [1, 2, 3]), hsMsg(0x04, ticket), hsMsg(0x0d, [0, 0, 0])]) {
      await refused(
        async (s) => [await s.certificateVerify(leaf), s.add(extra)],
        /between CertificateVerify and Finished/,
        false,
      );
    }
  });

  it("rejects a handshake message of a type that is not part of the server flight", async () => {
    const c = await externalClient(root);
    await c.client.handleReceivedBytes(await c.server.seal(c.server.encryptedExtensions()));
    await expect(c.client.handleReceivedBytes(await c.server.seal(c.server.add(hsMsg(0xfe, []))))).rejects.toThrow(
      /unexpected handshake message/,
    );
    expect(c.client.hasEnded()).toBe(true);
  });

  it("reads all three bytes of a handshake message length", async () => {
    // A message with its top length byte set, and a Finished that is correct
    // for the transcript that contains it. A parser that reads two length
    // bytes takes it for the unchanged message; read in full it is 64 kB
    // long and does not end here.
    const high = (msg: Uint8Array) => {
      const m = msg.slice();
      m[1] = 0x01;
      return m;
    };
    {
      // CertificateVerify: its header is in the transcript the Finished covers.
      const { run, handshakes } = await flight(async (s) => [
        s.add(high(cv(derEcdsaSig(await s.signature(leaf))))),
      ]);
      await run();
      expect(handshakes()).toBe(0);
    }
    {
      // Finished: its own header is in th_SF and under no MAC.
      const { client, server, run, handshakes } = await flight(async (s) => [await s.certificateVerify(leaf)], false);
      await run();
      await client.handleReceivedBytes(await server.seal(high(await server.finished())));
      expect(handshakes()).toBe(0);
    }
  });

  it("rejects handshake bytes after the Finished in its record", async () => {
    const { client, server, run, handshakes } = await flight(async (s) => [await s.certificateVerify(leaf)], false);
    await run();
    const fin = await server.finished();
    const keyUpdate = hsMsg(0x18, [0x00]);
    await expect(
      client.handleReceivedBytes(await server.seal(concatenateUint8Arrays([fin, keyUpdate]))),
    ).rejects.toThrow(/after the server Finished/);
    expect(handshakes()).toBe(0);
    expect(client.hasEnded()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The flight starts with the ServerHello, alone at the end of its record
// (TLS-18), and the TLS 1.3 rules for records and for the signature (TLS-19).
//
// The read key changes after the ServerHello. The check for plaintext records
// (TLS-16) looks at a record when it arrives, so handshake bytes behind the
// ServerHello in its own record were read as the flight, in plaintext. A
// message in front of the ServerHello entered the transcript: th_SH, the input
// of the two-party key schedule's first stages, covered it. Neither gives the
// node a transcript the provider signed (CertificateVerify covers every byte
// up to Certificate); the fake server here signs whatever it is asked to, so
// only the rule under test refuses the flight.

describe("tls-fork ServerHello boundary and TLS 1.3 strictness (TLS-18, TLS-19)", () => {
  const P384 = { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384" };
  let root: Issued;
  let leaf: Issued;
  let leaf384: Issued;
  let leafRsa: Issued;

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
    const end = { subject: `CN=${HOST}`, ca: false, keyUsage: digitalSignature, eku: [SERVER_AUTH], san: [HOST] };
    leaf = await issue({ ...end, issuer: root });
    leaf384 = await issue({ ...end, issuer: root, keyAlg: P384 });
    leafRsa = await issue({
      ...end,
      issuer: root,
      keyAlg: {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
    });
  });

  const plain = (body: Uint8Array) => new Uint8Array([0x16, 0x03, 0x03, ...u16(body.length), ...body]);

  /** The four messages after the ServerHello, for the leaf `signer`. */
  async function restOfFlight(server: FakeServer, signer: Issued = leaf) {
    return [
      server.encryptedExtensions(),
      server.certificate([signer]),
      await server.certificateVerify(signer),
      await server.finished(),
    ];
  }

  it("accepts a ServerHello split over two records, and a flight in one record (positive controls)", async () => {
    const { client, server, handshakes } = await externalClient(root, false);
    const sh = await server.serverHelloMsg();
    await client.handleReceivedBytes(plain(sh.slice(0, 40)));
    await client.handleReceivedBytes(plain(sh.slice(40)));
    await client.handleReceivedBytes(await server.seal(concatenateUint8Arrays(await restOfFlight(server))));
    expect(client.hasEnded()).toBe(false);
    expect(handshakes()).toBe(1);
  });

  it("rejects the server flight in the plaintext record of the ServerHello", async () => {
    const { client, server, handshakes } = await externalClient(root, false);
    const sh = await server.serverHelloMsg();
    await expect(
      client.handleReceivedBytes(plain(concatenateUint8Arrays([sh, ...(await restOfFlight(server))]))),
    ).rejects.toThrow(/after the ServerHello in its record/);
    expect(client.hasEnded()).toBe(true);
    expect(handshakes()).toBe(0);
  });

  it("rejects a message that spans the key change after the ServerHello", async () => {
    const { client, server, handshakes, serverHellos } = await externalClient(root, false);
    const sh = await server.serverHelloMsg();
    const ee = server.encryptedExtensions();
    // The first four bytes of EncryptedExtensions (its header) in plaintext.
    await expect(client.handleReceivedBytes(plain(concatenateUint8Arrays([sh, ee.slice(0, 4)])))).rejects.toThrow(
      /after the ServerHello in its record/,
    );
    expect(client.hasEnded()).toBe(true);
    expect(handshakes()).toBe(0);
    // Refused before the key schedule is asked for the handshake secrets.
    expect(serverHellos()).toBe(0);
  });

  it("rejects a handshake message before the ServerHello", async () => {
    const ticket = hsMsg(0x04, [0, 0, 0, 60, 0, 0, 0, 0, 1, 0, ...u16(4), 1, 2, 3, 4, 0, 0]);
    // a NewSessionTicket, EncryptedExtensions, a CertificateRequest, an unknown type
    for (const first of [ticket, hsMsg(0x08, [0, 0]), hsMsg(0x0d, [0, 0, 0]), hsMsg(0xfe, [1])]) {
      const { client, server, handshakes, serverHellos } = await externalClient(root, false);
      server.add(first);
      const sh = await server.serverHelloMsg();
      await expect(client.handleReceivedBytes(plain(concatenateUint8Arrays([first, sh])))).rejects.toThrow(
        /before the ServerHello/,
      );
      expect(client.hasEnded()).toBe(true);
      expect(serverHellos()).toBe(0);
      expect(handshakes()).toBe(0);
    }
  });

  it("rejects a ChangeCipherSpec inside a protected record", async () => {
    const { client, server, handshakes } = await externalClient(root);
    const [ee, cert, cv, fin] = await restOfFlight(server);
    for (const m of [ee, cert, cv]) {
      await client.handleReceivedBytes(await server.seal(m));
    }
    await expect(client.handleReceivedBytes(await server.seal(new Uint8Array([1]), 0, 0x14))).rejects.toThrow(
      /ChangeCipherSpec inside/,
    );
    await client.handleReceivedBytes(await server.seal(fin)).catch(() => undefined);
    expect(handshakes()).toBe(0);
  });

  it("rejects an empty handshake record", async () => {
    const { client, server, handshakes } = await externalClient(root);
    const [ee, cert, cv, fin] = await restOfFlight(server);
    for (const m of [ee, cert, cv]) {
      await client.handleReceivedBytes(await server.seal(m));
    }
    // with and without padding behind the content type
    await expect(client.handleReceivedBytes(await server.seal(new Uint8Array(0), 5))).rejects.toThrow(
      /empty handshake record/,
    );
    await client.handleReceivedBytes(await server.seal(fin)).catch(() => undefined);
    expect(handshakes()).toBe(0);
  });

  it("rejects an RSASSA-PKCS1-v1_5 signature in CertificateVerify", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leafRsa])));
    const data = await getSignatureDataTls13(server.transcript, SUITE);
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, leafRsa.keys.privateKey, data),
    );
    // rsa_pkcs1_sha256, a valid signature of the certificate's key
    const cv = server.add(hsMsg(0x0f, [0x04, 0x01, ...u16(sig.length), ...Array.from(sig)]));
    await expect(client.handleReceivedBytes(await server.seal(cv))).rejects.toThrow(
      /not allowed in CertificateVerify/,
    );
    expect(client.hasEnded()).toBe(true);
    expect(handshakes()).toBe(0);
  });

  it("verifies a P-384 signature whose r or s is shorter than 48 bytes", async () => {
    // About one signature in 128 has such an r or s. They were converted to
    // a 95-byte r‖s, which no verifier accepts: a provider with a P-384 key
    // failed that share of its handshakes.
    for (const short of [0, 48]) {
      const { client, server, handshakes } = await externalClient(root);
      await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
      await client.handleReceivedBytes(await server.seal(server.certificate([leaf384])));
      const data = await getSignatureDataTls13(server.transcript, SUITE);
      let raw: Uint8Array;
      do {
        raw = new Uint8Array(
          await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, leaf384.keys.privateKey, data),
        );
      } while (raw[short] !== 0);
      const sig = derEcdsaSig(raw);
      // ecdsa_secp384r1_sha384
      const cv = server.add(hsMsg(0x0f, [0x05, 0x03, ...u16(sig.length), ...Array.from(sig)]));
      await client.handleReceivedBytes(await server.seal(cv));
      await client.handleReceivedBytes(await server.seal(await server.finished()));
      expect(client.hasEnded()).toBe(false);
      expect(handshakes()).toBe(1);
    }
    // A short r or s is one signature in about 128: a few hundred tries.
  }, 60_000);

  it("accepts an RSA-PSS signature at the length of the modulus only", async () => {
    // One RSA signature in 256 begins with a zero byte, and WebCrypto on
    // OpenSSL also verifies it with that byte dropped: a second encoding of
    // the same signature, so a second transcript the node could present.
    const pss = await crypto.subtle.importKey(
      "pkcs8",
      await crypto.subtle.exportKey("pkcs8", leafRsa.keys.privateKey),
      { name: "RSA-PSS", hash: "SHA-256" },
      false,
      ["sign"],
    );
    for (const strip of [false, true]) {
      const { client, server, handshakes } = await externalClient(root);
      await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
      await client.handleReceivedBytes(await server.seal(server.certificate([leafRsa])));
      const data = await getSignatureDataTls13(server.transcript, SUITE);
      let sig: Uint8Array;
      do {
        sig = new Uint8Array(await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, pss, data));
      } while (sig[0] !== 0);
      if (strip) sig = sig.slice(1);
      // rsa_pss_rsae_sha256
      const cv = server.add(hsMsg(0x0f, [0x08, 0x04, ...u16(sig.length), ...Array.from(sig)]));
      if (strip) {
        await expect(client.handleReceivedBytes(await server.seal(cv))).rejects.toThrow(/length of the modulus/);
        expect(client.hasEnded()).toBe(true);
        expect(handshakes()).toBe(0);
      } else {
        await client.handleReceivedBytes(await server.seal(cv));
        await client.handleReceivedBytes(await server.seal(await server.finished()));
        expect(handshakes()).toBe(1);
      }
    }
  }, 60_000);

  it("reports no ALPN protocol when the server selected none, and refuses a ChangeCipherSpec after the handshake", async () => {
    const { client, server, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf)));
    await client.handleReceivedBytes(await server.seal(await server.finished()));
    expect(handshakes()).toBe(1);
    expect(client.getMetadata().selectedAlpn).toBeUndefined();
    await expect(client.handleReceivedBytes(new Uint8Array([0x14, 0x03, 0x03, 0x00, 0x01, 0x01]))).rejects.toThrow(
      /ChangeCipherSpec after the TLS 1.3 handshake/,
    );
    expect(client.hasEnded()).toBe(true);
  });

  it("validates a path whose P-384 issuer signed with an r or s shorter than 48 bytes", async () => {
    const ca = await issue({
      subject: "CN=Test Root P-384",
      ca: true,
      keyUsage: keyCertSign | cRLSign,
      keyAlg: P384,
    });
    // The INTEGERs of the certificate's signature: 0x30 len 0x02 lr r 0x02 ls s.
    const isShort = (c: Issued) => {
      const sig = new Uint8Array(c.cert.signature);
      const lr = sig[3];
      const ls = sig[5 + lr];
      return lr < 48 || ls < 48;
    };
    // One subject key for every try: only the issuer's signature varies.
    const keys = (await crypto.subtle.generateKey(ALG as never, true, ["sign", "verify"])) as CryptoKeyPair;
    let end: Issued;
    do {
      end = await issue({
        subject: `CN=${HOST}`,
        issuer: ca,
        ca: false,
        keyUsage: digitalSignature,
        eku: [SERVER_AUTH],
        san: [HOST],
        signAlg: P384,
        keys,
      });
    } while (!isShort(end));
    await expect(verify([end], ca)).resolves.not.toThrow();
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Application data only under the application traffic keys (TLS-15), and no
// plaintext records once the handshake keys are installed (TLS-16).
//
// In protocol v2 the node holds c_hs and s_hs (they are public outputs of the
// two-party key schedule), so a record sealed under s_hs is the node's, not
// the provider's. Application data is not in the handshake transcript: a
// node could put its own "response" in front of the real server flight and
// CertificateVerify and Finished would still verify.

describe("tls-fork application data and plaintext records (TLS-15, TLS-16)", () => {
  let root: Issued;
  let leaf: Issued;
  const FORGED = new TextEncoder().encode(
    'HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: {"choices":[{"delta":{"content":"FORGED"}}]}\n\n',
  );
  const plain = (type: number, body: Uint8Array | number[]) =>
    new Uint8Array([type, 0x03, 0x03, ...u16(body.length), ...Array.from(body)]);

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
    leaf = await issue({
      subject: `CN=${HOST}`,
      issuer: root,
      ca: false,
      keyUsage: digitalSignature,
      eku: [SERVER_AUTH],
      san: [HOST],
    });
  });

  async function completed() {
    const c = await externalClient(root);
    await c.client.handleReceivedBytes(await c.server.seal(c.server.encryptedExtensions()));
    await c.client.handleReceivedBytes(await c.server.seal(c.server.certificate([leaf])));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.certificateVerify(leaf)));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.finished()));
    expect(c.handshakes()).toBe(1);
    const keys = c.client.getKeys() as { serverSecret: Uint8Array };
    // Post-handshake records are under s_ap_0.
    return { ...c, post: new FakeServer(keys.serverSecret, new Uint8Array()) };
  }

  it("refuses application data sealed under the handshake traffic secret", async () => {
    const { client, server, ended, appData, handshakes } = await externalClient(root);
    // The node's own record (inner type 0x17) under s_hs, right after the
    // ServerHello and before the real server flight.
    await expect(client.handleReceivedBytes(await server.seal(FORGED, 0, 0x17))).rejects.toThrow(
      /application data before the handshake completed/,
    );
    expect(appData).toEqual([]);
    expect(client.hasEnded()).toBe(true);
    expect(ended.length).toBe(1);
    // The real flight (re-sealed with the next sequence numbers) no longer
    // completes anything: the client is ended.
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf)));
    await client.handleReceivedBytes(await server.seal(await server.finished()));
    expect(handshakes()).toBe(0);
    expect(appData).toEqual([]);
  });

  it("refuses application data between the server flight's messages", async () => {
    const { client, server, appData, handshakes } = await externalClient(root);
    await client.handleReceivedBytes(await server.seal(server.encryptedExtensions()));
    await client.handleReceivedBytes(await server.seal(server.certificate([leaf])));
    await client.handleReceivedBytes(await server.seal(await server.certificateVerify(leaf)));
    await expect(client.handleReceivedBytes(await server.seal(FORGED, 0, 0x17))).rejects.toThrow(
      /application data before the handshake completed/,
    );
    expect(appData).toEqual([]);
    expect(handshakes()).toBe(0);
  });

  it("delivers application data under the application traffic secret (positive control)", async () => {
    const { client, post, appData } = await completed();
    await client.handleReceivedBytes(await post.seal(FORGED, 0, 0x17));
    expect(appData.length).toBe(1);
    expect(Array.from(appData[0]!)).toEqual(Array.from(FORGED));
    expect(client.hasEnded()).toBe(false);
  });

  it("refuses a plaintext handshake record once the handshake keys are installed", async () => {
    // During the handshake: a plaintext EncryptedExtensions after the ServerHello.
    const during = await externalClient(root);
    await expect(
      during.client.handleReceivedBytes(plain(0x16, during.server.encryptedExtensions())),
    ).rejects.toThrow(/plaintext record/);
    expect(during.client.hasEnded()).toBe(true);

    // After it: a plaintext KeyUpdate would rotate the read key.
    const { client, post, appData } = await completed();
    const before = (client.getKeys() as { serverSecret: Uint8Array }).serverSecret;
    await expect(client.handleReceivedBytes(plain(0x16, hsMsg(24, [0])))).rejects.toThrow(/plaintext record/);
    expect(client.hasEnded()).toBe(true);
    void before;
    // Nothing after it is delivered.
    await client.handleReceivedBytes(await post.seal(FORGED, 0, 0x17));
    expect(appData).toEqual([]);
  });

  it("refuses a plaintext alert once the handshake keys are installed", async () => {
    const { client, ended } = await completed();
    // close_notify in plaintext: anyone on the path could write it.
    await expect(client.handleReceivedBytes(plain(0x15, [0x01, 0x00]))).rejects.toThrow(/plaintext record/);
    expect(ended.length).toBe(1);
    expect(ended[0]).toBeInstanceOf(Error);
  });

  it("refuses a protected record whose outer type is not application_data", async () => {
    // TLS-21: after the server's ChangeCipherSpec every record is opened; an
    // outer type other than 23 (RFC 8446 §5.2) is refused, not counted.
    const c = await externalClient(root);
    await c.client.handleReceivedBytes(plain(0x14, [0x01]));
    await c.client.handleReceivedBytes(await c.server.seal(c.server.encryptedExtensions()));
    await c.client.handleReceivedBytes(await c.server.seal(c.server.certificate([leaf])));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.certificateVerify(leaf)));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.finished()));
    expect(c.handshakes()).toBe(1);
    const sAp0 = (c.client.getKeys() as { serverSecret: Uint8Array }).serverSecret;
    const post = new FakeServer(sAp0, new Uint8Array());
    await expect(c.client.handleReceivedBytes(await post.seal(hsMsg(24, [0]), 0, 0x16, 0x16))).rejects.toThrow(
      /protected record of outer type/,
    );
    expect(c.client.hasEnded()).toBe(true);
  });

  it("still accepts the compatibility ChangeCipherSpec and an encrypted KeyUpdate", async () => {
    const c = await externalClient(root);
    await c.client.handleReceivedBytes(plain(0x14, [0x01]));
    await c.client.handleReceivedBytes(await c.server.seal(c.server.encryptedExtensions()));
    await c.client.handleReceivedBytes(await c.server.seal(c.server.certificate([leaf])));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.certificateVerify(leaf)));
    await c.client.handleReceivedBytes(await c.server.seal(await c.server.finished()));
    expect(c.handshakes()).toBe(1);
    const sAp0 = (c.client.getKeys() as { serverSecret: Uint8Array }).serverSecret;
    const post = new FakeServer(sAp0, new Uint8Array());
    await c.client.handleReceivedBytes(await post.seal(hsMsg(24, [0])));
    expect(c.client.hasEnded()).toBe(false);
    expect(Array.from((c.client.getKeys() as { serverSecret: Uint8Array }).serverSecret)).not.toEqual(
      Array.from(sAp0),
    );
  });

  it("TLS-23: a KeyUpdate whose header is split across two records rotates the read key", async () => {
    const { client, post } = await completed();
    const sAp0 = (client.getKeys() as { serverSecret: Uint8Array }).serverSecret;
    const ku = hsMsg(24, [0]);
    await client.handleReceivedBytes(await post.seal(ku.slice(0, 2)));
    await client.handleReceivedBytes(await post.seal(ku.slice(2)));
    expect(client.hasEnded()).toBe(false);
    expect(Array.from((client.getKeys() as { serverSecret: Uint8Array }).serverSecret)).not.toEqual(Array.from(sAp0));
  });

  it("TLS-23: refuses handshake bytes after a KeyUpdate in its record", async () => {
    const { client, post } = await completed();
    await expect(
      client.handleReceivedBytes(await post.seal(concatenateUint8Arrays([hsMsg(24, [0]), hsMsg(24, [0])]))),
    ).rejects.toThrow(/after a KeyUpdate/);
    expect(client.hasEnded()).toBe(true);
  });

  it("TLS-23: drops records read in the same call behind a close_notify or a fatal alert", async () => {
    for (const alert of [[0x01, 0x00], [0x02, 0x28]]) {
      const { client, post, appData } = await completed();
      const both = concatenateUint8Arrays([await post.seal(new Uint8Array(alert), 0, 0x15), await post.seal(FORGED, 0, 0x17)]);
      await client.handleReceivedBytes(both).catch(() => {});
      expect(appData).toEqual([]);
      expect(client.hasEnded()).toBe(true);
    }
  });

  it("a framing-1.1 connection hands nothing to the caller from a record under s_hs", async () => {
    // The connection's own TLS client (as connection.ts builds it), with the
    // 2PC hooks answering as the two-party key schedule would.
    const heads: unknown[] = [];
    const bodies: Uint8Array[] = [];
    const session = new ConfidentialConnection({
      baseUrl: "http://127.0.0.1:8010",
      offer: {
        v: 3,
        notary_pubkey: "00".repeat(32),
        upstream_host: HOST,
        chat: VENICE_CHAT,
        suffix_keys: chatSuffixKeys(VENICE_CHAT),
      },
      framing: "1.1",
      auth: "sk-x",
      prover: new CuProverBackend({ binaryPath: process.execPath }),
    } as never);
    // A request in flight, as when the response would be delivered.
    (session as unknown as { cur: unknown }).cur = {
      parts: [],
      opts: { onResponseHead: (h: unknown) => heads.push(h), onResponseBody: (b: Uint8Array) => bodies.push(b) },
    };
    const sHs = crypto.getRandomValues(new Uint8Array(32));
    const internals = session as unknown as {
      makeTls(external: unknown): void;
      tls: { startHandshake(): Promise<void>; handleReceivedBytes(b: Uint8Array): Promise<void> };
      outbox: Uint8Array[];
    };
    internals.makeTls({
      keyShare: await p256Point(),
      onServerHello: async () => ({ clientHs: crypto.getRandomValues(new Uint8Array(32)), serverHs: sHs }),
      onServerFinished: async () => ({
        serverAp0: crypto.getRandomValues(new Uint8Array(32)),
        clientAp1: crypto.getRandomValues(new Uint8Array(32)),
      }),
    });
    await internals.tls.startHandshake();
    // The ClientHello record the session queued for the node, without its header.
    const server = new FakeServer(sHs, internals.outbox[0]!.slice(5));
    await internals.tls.handleReceivedBytes(await server.serverHello());
    await expect(internals.tls.handleReceivedBytes(await server.seal(FORGED, 0, 0x17))).rejects.toThrow(
      /application data before the handshake completed/,
    );
    expect(heads).toEqual([]);
    expect(bodies).toEqual([]);
    session.close();
  });
});

describe("tls-fork record layer and certificate hashes (TLS-22)", () => {
  let root: Issued;
  const plain = (type: number, body: Uint8Array | number[]) =>
    new Uint8Array([type, 0x03, 0x03, ...u16(body.length), ...Array.from(body)]);

  beforeAll(async () => {
    root = await issue({ subject: "CN=Test Root", ca: true, keyUsage: keyCertSign | cRLSign });
  });

  it("reads a record of outer type 0 as a record, also when its body arrives later, and refuses it", async () => {
    const { client, ended } = await externalClient(root);
    // The header alone, then a body that itself looks like a record header.
    const body = plain(0x17, [0, 0, 0, 0, 0]);
    await client.handleReceivedBytes(new Uint8Array([0x00, 0x03, 0x03, ...u16(body.length)]));
    await expect(client.handleReceivedBytes(body)).rejects.toThrow(/unknown outer type 0/);
    expect(client.hasEnded()).toBe(true);
    expect(ended.length).toBe(1);
  });

  it("refuses a record of an outer type TLS does not define (unexpected_message)", async () => {
    const { client } = await externalClient(root);
    await expect(client.handleReceivedBytes(plain(0x18, [1, 0, 0]))).rejects.toThrow(/unknown outer type 24/);
    expect(client.hasEnded()).toBe(true);
  });

  it("refuses a record longer than 2^14 + 256 bytes (record_overflow)", async () => {
    const { client } = await externalClient(root);
    await expect(client.handleReceivedBytes(plain(0x17, new Uint8Array(16384 + 257)))).rejects.toThrow(
      /above the limit of 16640/,
    );
    expect(client.hasEnded()).toBe(true);
  });

  it("refuses a certificate signed with SHA-1, accepts the same chain signed with SHA-256", async () => {
    // A WebCrypto RSA key is bound to one hash: one root per hash.
    const chain = async (hash: string) => {
      const keyAlg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash };
      const rsaRoot = await issue({ subject: "CN=Test RSA Root", ca: true, keyUsage: keyCertSign | cRLSign, keyAlg });
      const leaf = await issue({
        subject: `CN=${HOST}`,
        issuer: rsaRoot,
        ca: false,
        keyUsage: digitalSignature,
        eku: [SERVER_AUTH],
        san: [HOST],
        signAlg: { name: "RSASSA-PKCS1-v1_5", hash },
      });
      return { rsaRoot, leaf };
    };
    const good = await chain("SHA-256");
    await expect(verify([good.leaf], good.rsaRoot)).resolves.toBeUndefined();
    const sha1 = await chain("SHA-1");
    expect((sha1.leaf.cert.signatureAlgorithm as { hash?: { name?: string } }).hash?.name).toBe("SHA-1");
    await expect(verify([sha1.leaf], sha1.rsaRoot)).rejects.toThrow(/Unsupported hash algorithm: SHA-1/);
  });
});

describe("KeyUpdates counted per server record (the epoch a disclosure names)", () => {
  it("counts a KeyUpdate in the record that ends it, across record boundaries", async () => {
    const { KeyUpdateCounter } = await import("../../client/confidential/wire");
    const ku = hsMsg(24, [0]);
    const ticket = hsMsg(4, new Uint8Array(40).fill(7));
    // In one record, after a ticket, two in one record.
    expect(new KeyUpdateCounter().push(ku)).toBe(1);
    expect(new KeyUpdateCounter().push(concatenateUint8Arrays([ticket, ku]))).toBe(1);
    // Split at every offset of a ticket followed by a KeyUpdate.
    const all = concatenateUint8Arrays([ticket, ku]);
    for (let a = 1; a < all.length; a++) {
      const c = new KeyUpdateCounter();
      const counts = [c.push(all.slice(0, a)), c.push(all.slice(a))];
      expect(counts, `split at ${a}`).toEqual([0, 1]);
    }
    // A ticket whose body continues in the next record: a 24 inside it is no KeyUpdate.
    const c = new KeyUpdateCounter();
    const tricky = hsMsg(4, Uint8Array.from([24, 0, 0, 1, 0, 24, 0, 0, 1, 0]));
    expect([c.push(tricky.slice(0, 6)), c.push(tricky.slice(6)), c.push(ku)]).toEqual([0, 0, 1]);
  });
});
