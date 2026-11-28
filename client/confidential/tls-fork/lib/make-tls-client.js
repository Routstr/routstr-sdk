import { crypto } from "./crypto/index.js";
import { packClientHello } from "./utils/client-hello.js";
import { CONTENT_TYPE_MAP, KEY_UPDATE_TYPE_MAP, MAX_ENC_PACKET_SIZE, PACKET_TYPE, SUPPORTED_CIPHER_SUITE_MAP, SUPPORTED_NAMED_CURVE_MAP, SUPPORTED_NAMED_CURVES, SUPPORTED_RECORD_TYPE_MAP, TLS_PROTOCOL_VERSION_MAP } from "./utils/constants.js";
import { computeSharedKeys, computeSharedKeysTls12, computeUpdatedTrafficMasterSecret, deriveTrafficKeysForSide } from "./utils/decryption-utils.js";
import { generateFinishTls12, packClientFinishTls12, packFinishMessagePacket, verifyFinishMessage } from "./utils/finish-messages.js";
import { areUint8ArraysEqualConstantTime, chunkUint8Array, concatenateUint8Arrays, toHexStringWithWhitespace } from "./utils/generics.js";
import { createRsaPreMasterSecret, packClientCurveKeyShare, packClientRsaKeyShare, processServerKeyShare } from "./utils/key-share.js";
import { packKeyUpdateRecord } from "./utils/key-update.js";
import { logger as LOGGER } from "./utils/logger.js";
import { makeQueue } from "./utils/make-queue.js";
import { makeMessageProcessor, packPacketHeader, packWithLength, readWithLength } from "./utils/packets.js";
import { parseTlsAlert } from "./utils/parse-alert.js";
import { getSignatureDataTls12, getSignatureDataTls13, parseCertificates, parseServerCertificateVerify, verifyCertificateChain, verifyCertificateSignature } from "./utils/parse-certificate.js";
import { parseServerExtensions } from "./utils/parse-extensions.js";
import { parseServerHello } from "./utils/parse-server-hello.js";
import { getPskFromTicket, parseSessionTicket } from "./utils/session-ticket.js";
import { decryptWrappedRecord, encryptWrappedRecord } from "./utils/wrapped-record.js";
const RECORD_LENGTH_BYTES = 3;
// FORK PATCH (v2): server_random of a TLS 1.3 HelloRetryRequest
// (RFC 8446 §4.1.3, SHA-256("HelloRetryRequest")).
const HRR_RANDOM = new Uint8Array([
    0xcf, 0x21, 0xad, 0x74, 0xe5, 0x9a, 0x61, 0x11, 0xbe, 0x1d, 0x8c, 0x02, 0x1e, 0x65, 0xb8, 0x91,
    0xc2, 0xa2, 0x11, 0x16, 0x7a, 0xbb, 0x8c, 0x5e, 0x07, 0x9e, 0x09, 0xe2, 0xc8, 0xa8, 0x33, 0x9c,
]);
// FORK PATCH (TLS-17): the handshake message types of a TLS 1.3 server
// flight (RFC 8446 §4). A second ServerHello and a CertificateRequest keep
// their own errors below.
const TLS13_SERVER_FLIGHT_TYPES = [
    SUPPORTED_RECORD_TYPE_MAP.SERVER_HELLO,
    SUPPORTED_RECORD_TYPE_MAP.ENCRYPTED_EXTENSIONS,
    SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE,
    SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE_REQUEST,
    SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE_VERIFY,
    SUPPORTED_RECORD_TYPE_MAP.FINISHED,
];
/** The longest record fragment: 2^14 + 256 bytes in TLS 1.3 (RFC 8446 §5.2), 2^14 + 2048 in TLS 1.2 (RFC 5246 §6.2.3). */
const MAX_RECORD_LENGTH_TLS13 = 16384 + 256;
const MAX_RECORD_LENGTH_TLS12 = 16384 + 2048;
export function makeTLSClient({ host, verifyServerCertificate = true, rootCAs, logger: _logger, cipherSuites, namedCurves = SUPPORTED_NAMED_CURVES, supportedProtocolVersions, signatureAlgorithms, applicationLayerProtocols, fetchCertificateBytes, write, onRead, onApplicationData, onSessionTicket, onTlsEnd, onHandshake, onRecvCertificates, external }) {
    const logger = _logger || LOGGER;
    // FORK PATCH (v2): external (two-party) key schedule. The client holds
    // no ECDHE scalar: it offers one given secp256r1 key share and the
    // handshake/application traffic secrets come from the hooks. HS and MS
    // are never computed locally. Opt-in; without `external` nothing changes.
    if (external) {
        ({ cipherSuites, supportedProtocolVersions, namedCurves } = checkExternalOptions(external, { cipherSuites, supportedProtocolVersions }));
    }
    let transcriptHashes = {};
    const processor = makeMessageProcessor(logger);
    const { enqueue: enqueueServerPacket } = makeQueue();
    const keyPairs = {};
    let handshakeDone = false;
    // FORK PATCH (TLS-08): the server asked for our KeyUpdate.
    let keyUpdateReplyOwed = false;
    let ended = false;
    let sessionId = new Uint8Array();
    let handshakeMsgs = [];
    let cipherSuite = undefined;
    let earlySecret = undefined;
    let keys = undefined;
    let handshakeSecrets = undefined;
    let recordSendCount = 0;
    let recordRecvCount = 0;
    let keyType = undefined;
    let connTlsVersion = undefined;
    let clientRandom = undefined;
    let serverRandom = undefined;
    let cipherSpecChanged = false;
    let selectedAlpn;
    let certificates;
    let handshakePacketStream = new Uint8Array();
    let clientCertificateRequested = false;
    let certificatesVerified = false;
    // FORK PATCH (TLS-11): the TLS 1.3 server flight must arrive in RFC 8446
    // order, each message once, and Finished is accepted only after a
    // CertificateVerify proved possession of the certificate's key. Without
    // this, a flight of EncryptedExtensions, Certificate (any valid public
    // chain for the host) and Finished passed every check, so whoever knew
    // the ECDHE secret could impersonate the server.
    let encryptedExtensionsSeen = false;
    let certificateVerifyDone = false;
    // FORK PATCH (TLS-10): any failure while processing a received
    // record (decryption, parsing, validation) ends the client: it is marked
    // ended at once, so records already queued are dropped, end(err) is
    // called, and the error is rethrown so handleReceivedBytes() rejects.
    const processPacketUnsafe = async (pkt) => {
        if (ended) {
            logger.warn('connection closed, ignoring packet');
            return;
        }
        try {
            await processPacketInner(pkt);
        }
        catch (err) {
            logger.error({ err }, 'error processing record');
            if (!ended) {
                ended = true;
                end(err);
            }
            throw err;
        }
    };
    const processPacketInner = async ({ type, packet: { content, header } }) => {
        let contentType;
        let ctx = { type: 'plaintext' };
        // FORK PATCH (TLS-22): a record longer than 2^14 + 256 bytes is a
        // record_overflow (RFC 8446 §5.2), and an outer type other than
        // change_cipher_spec, alert, handshake or application_data an
        // unexpected_message (§5): each ends the client. Such a record was
        // logged and skipped, and the length was not bounded.
        const maxRecordLength = connTlsVersion === 'TLS1_2' ? MAX_RECORD_LENGTH_TLS12 : MAX_RECORD_LENGTH_TLS13;
        if (content.length > maxRecordLength) {
            throw new Error(`TLS record of ${content.length} bytes, above the limit of ${maxRecordLength}`);
        }
        if (type !== PACKET_TYPE.HELLO
            && type !== PACKET_TYPE.WRAPPED_RECORD
            && type !== PACKET_TYPE.CHANGE_CIPHER_SPEC
            && type !== PACKET_TYPE.ALERT) {
            throw new Error(`TLS record of unknown outer type ${type}`);
        }
        // if the cipher spec has changed,
        // the data will be encrypted, so
        // we need to decrypt the packet
        if (cipherSpecChanged || type === PACKET_TYPE.WRAPPED_RECORD) {
            // FORK PATCH (TLS-21): the outer type of a TLS 1.3 protected
            // record is always application_data (RFC 8446 §5.2). Another one
            // was opened all the same once the server's ChangeCipherSpec had
            // arrived, so the client counted records that the relay (which
            // counts records of outer type 23) does not.
            if (connTlsVersion === 'TLS1_3' && type !== PACKET_TYPE.WRAPPED_RECORD) {
                throw new Error(`TLS 1.3 protected record of outer type ${type}`);
            }
            logger.trace('recv wrapped record');
            const macKey = 'serverMacKey' in keys
                ? keys.serverMacKey
                : undefined;
            const decrypted = await decryptWrappedRecord(content, {
                key: keys.serverEncKey,
                iv: keys.serverIv,
                recordHeader: header,
                recordNumber: recordRecvCount,
                cipherSuite: cipherSuite,
                version: connTlsVersion,
                macKey,
            });
            let innerEnd = decrypted.plaintext.length;
            if (connTlsVersion === 'TLS1_3') {
                // TLS 1.3 inner plaintext is content ‖ type ‖ zero padding
                // (RFC 8446 §5.4). FORK PATCH (TLS-12): strip the padding
                // before reading the type, and refuse an unknown type instead
                // of delivering the whole plaintext as application data.
                while (innerEnd > 0 && decrypted.plaintext[innerEnd - 1] === 0) {
                    innerEnd -= 1;
                }
                if (innerEnd === 0) {
                    throw new Error('TLS 1.3 record without a content type');
                }
                const contentTypeNum = decrypted.plaintext[innerEnd - 1];
                contentType = Object.entries(CONTENT_TYPE_MAP)
                    .find(([, val]) => val === contentTypeNum)?.[0];
                if (!contentType) {
                    throw new Error(`unknown TLS 1.3 inner content type ${contentTypeNum}`);
                }
                // FORK PATCH (TLS-19): a ChangeCipherSpec is never protected
                // (RFC 8446 §5). It was logged and skipped.
                if (contentType === 'CHANGE_CIPHER_SPEC') {
                    throw new Error('ChangeCipherSpec inside a TLS 1.3 protected record');
                }
                innerEnd -= 1;
            }
            ctx = {
                type: 'ciphertext',
                encKey: keys.serverEncKey,
                fixedIv: keys.serverIv,
                iv: decrypted.iv,
                recordNumber: recordRecvCount,
                macKey,
                ciphertext: content,
                plaintext: decrypted.plaintext,
                contentType,
            };
            content = decrypted.plaintext.slice(0, innerEnd);
            logger.trace({
                recordRecvCount,
                contentType,
                length: content.length,
            }, 'decrypted wrapped record');
            recordRecvCount += 1;
        }
        // FORK PATCH (TLS-16): once TLS 1.3 record protection is on (the
        // handshake keys are installed after the ServerHello), a plaintext
        // handshake or alert record is not the server's (RFC 8446 §5: only
        // the compatibility ChangeCipherSpec stays in plaintext). A plaintext
        // KeyUpdate would otherwise rotate the read key, and a plaintext
        // close_notify end the connection as if the server had closed it.
        if (ctx.type === 'plaintext'
            && connTlsVersion === 'TLS1_3'
            && keys
            && (type === PACKET_TYPE.HELLO || type === PACKET_TYPE.ALERT)) {
            throw new Error(`plaintext record of type ${type} after the TLS 1.3 handshake keys were installed`);
        }
        onRead?.({ content, header }, ctx);
        if (type === PACKET_TYPE.WRAPPED_RECORD
            || type === PACKET_TYPE.HELLO) {
            // do nothing -- pass through
        }
        else if (type === PACKET_TYPE.CHANGE_CIPHER_SPEC) {
            // FORK PATCH (TLS-20): the compatibility ChangeCipherSpec comes
            // before the peer's Finished only (RFC 8446 §5).
            if (handshakeDone && connTlsVersion === 'TLS1_3') {
                throw new Error('ChangeCipherSpec after the TLS 1.3 handshake');
            }
            logger.debug('received change cipher spec');
            cipherSpecChanged = true;
            return;
        }
        else if (type === PACKET_TYPE.ALERT) {
            await handleAlert(content);
            return;
        }
        else {
            logger.warn({
                type: type.toString(16),
                chunk: toHexStringWithWhitespace(content)
            }, 'cannot process message');
            return;
        }
        await processRecord({
            content,
            contentType: contentType
                ? CONTENT_TYPE_MAP[contentType]
                : undefined,
            header,
        });
    };
    const processPacket = (pkt) => (enqueueServerPacket(processPacketUnsafe, pkt));
    async function processRecord({ content: record, contentType, header, }) {
        contentType ??= header[0];
        if (contentType === CONTENT_TYPE_MAP.HANDSHAKE) {
            // FORK PATCH (TLS-19): no zero-length handshake fragment
            // (RFC 8446 §5.1). It was skipped.
            if (!record.length && connTlsVersion !== 'TLS1_2') {
                throw new Error('empty handshake record');
            }
            handshakePacketStream = concatenateUint8Arrays([handshakePacketStream, record]);
            let data;
            while (data = readPacket()) {
                const { type, content } = data;
                // FORK PATCH (TLS-11): after the handshake only NewSessionTicket
                // and KeyUpdate are valid post-handshake messages.
                if (handshakeDone && connTlsVersion === 'TLS1_3'
                    && type !== SUPPORTED_RECORD_TYPE_MAP.SESSION_TICKET
                    && type !== SUPPORTED_RECORD_TYPE_MAP.KEY_UPDATE) {
                    throw new Error(`unexpected handshake message ${type} after the handshake`);
                }
                // FORK PATCH (TLS-17): the TLS 1.3 server flight holds only its
                // own message types, and Finished follows CertificateVerify
                // directly. A message of another type (a NewSessionTicket, an
                // unknown type) was skipped but stayed in the transcript.
                // Before CertificateVerify the server's signature covers that;
                // after it only the Finished MAC does, under a key the node
                // holds in protocol v2 and later, so the node could give the
                // client as many transcripts as it liked.
                if (!handshakeDone && connTlsVersion === 'TLS1_3') {
                    if (certificateVerifyDone && type !== SUPPORTED_RECORD_TYPE_MAP.FINISHED) {
                        throw new Error(`handshake message ${type} between CertificateVerify and Finished`);
                    }
                    if (!TLS13_SERVER_FLIGHT_TYPES.includes(type)) {
                        throw new Error(`unexpected handshake message ${type} in the server flight`);
                    }
                }
                // FORK PATCH (TLS-18): the server's first handshake message
                // is the ServerHello. A message of a known type before it
                // (a NewSessionTicket, EncryptedExtensions, a Certificate)
                // was processed as if the version were not TLS 1.3 and
                // entered the transcript, so th_SH covered it.
                if (!connTlsVersion && type !== SUPPORTED_RECORD_TYPE_MAP.SERVER_HELLO) {
                    throw new Error(`handshake message ${type} before the ServerHello`);
                }
                switch (type) {
                    case SUPPORTED_RECORD_TYPE_MAP.SERVER_HELLO:
                        logger.trace('received server hello');
                        if (connTlsVersion) {
                            throw new Error('duplicate ServerHello');
                        }
                        // FORK PATCH (v2): reject a HelloRetryRequest
                        // (a ServerHello with the HRR random) explicitly.
                        if (external && areUint8ArraysEqualConstantTime(content.slice(2, 34), HRR_RANDOM)) {
                            throw new Error('HelloRetryRequest is not supported (external key share)');
                        }
                        const hello = await parseServerHello(content);
                        if (!hello.supportsPsk && earlySecret) {
                            throw new Error('Server does not support PSK');
                        }
                        // FORK PATCH (TLS-01): the server must select a
                        // version and a cipher suite the client offered.
                        assertOfferedVersionAndSuite(hello);
                        cipherSuite = hello.cipherSuite;
                        connTlsVersion = hello.serverTlsVersion;
                        serverRandom = hello.serverRandom;
                        setAlpn(hello.extensions?.ALPN);
                        // FORK PATCH (TLS-18): the read key changes after the
                        // ServerHello, so its record ends with it (RFC 8446
                        // §5.1). Bytes after it were read as the next
                        // messages of the flight although they came in
                        // plaintext: the check for plaintext records
                        // (TLS-16) looks at a record when it arrives, and
                        // this one arrived before the keys were installed.
                        if (connTlsVersion === 'TLS1_3' && handshakePacketStream.length) {
                            throw new Error('handshake bytes after the ServerHello in its record');
                        }
                        const cipherSuiteData = SUPPORTED_CIPHER_SUITE_MAP[cipherSuite];
                        logger.debug({ cipherSuite, connTlsVersion, selectedAlpn }, 'processed server hello');
                        if (external) {
                            // FORK PATCH (v2)
                            await processServerHelloExternal(hello);
                        }
                        else if (hello.publicKeyType && hello.publicKey) {
                            await processServerPubKey({
                                publicKeyType: hello.publicKeyType,
                                publicKey: hello.publicKey
                            });
                        }
                        else if ('isRsaEcdh' in cipherSuiteData && cipherSuiteData.isRsaEcdh) {
                            keyType = 'RSA';
                        }
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.ENCRYPTED_EXTENSIONS:
                        if (encryptedExtensionsSeen) {
                            throw new Error('duplicate EncryptedExtensions');
                        }
                        encryptedExtensionsSeen = true;
                        const extData = parseServerExtensions(content);
                        logger.debug({
                            len: content.length,
                            extData
                        }, 'received encrypted extensions');
                        setAlpn(extData?.ALPN);
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.HELLO_RETRY_REQUEST:
                        throw new Error('Hello retry not supported. Please re-establish connection');
                    case SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE:
                        logger.trace({ len: content.length }, 'received certificate');
                        // FORK PATCH (TLS-11): one Certificate message, after
                        // EncryptedExtensions. A second one would replace the
                        // chain whose key CertificateVerify is checked against
                        // while `certificatesVerified` stays true.
                        if (certificates) {
                            throw new Error('duplicate Certificate message');
                        }
                        if (connTlsVersion === 'TLS1_3' && !encryptedExtensionsSeen) {
                            throw new Error('Certificate before EncryptedExtensions');
                        }
                        const result = parseCertificates(content, { version: connTlsVersion });
                        certificates = result.certificates;
                        logger.debug({ len: certificates.length }, 'parsed certificates');
                        if (verifyServerCertificate && !certificatesVerified) {
                            await verifyCertificateChain(certificates, host, logger, fetchCertificateBytes, rootCAs);
                            logger.debug('verified certificate chain');
                            certificatesVerified = true;
                        }
                        onRecvCertificates?.({ certificates });
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE_VERIFY:
                        logger.debug({ len: content.length }, 'received certificate verify');
                        const signature = parseServerCertificateVerify(content);
                        logger.debug({ alg: signature.algorithm }, 'parsed certificate verify');
                        // FORK PATCH (TLS-19): no RSASSA-PKCS1-v1_5 in
                        // CertificateVerify (RFC 8446 §4.4.3); those code
                        // points are for signatures inside certificates.
                        if (signature.algorithm.startsWith('RSA_PKCS1')) {
                            throw new Error(`${signature.algorithm} is not allowed in CertificateVerify`);
                        }
                        if (!certificates?.length) {
                            throw new Error('No certificates received');
                        }
                        // FORK PATCH (TLS-11): once, and only over a verified chain.
                        if (certificateVerifyDone) {
                            throw new Error('duplicate CertificateVerify');
                        }
                        if (verifyServerCertificate && !certificatesVerified) {
                            throw new Error('CertificateVerify before the certificate chain was verified');
                        }
                        const signatureData = await getSignatureDataTls13(handshakeMsgs.slice(0, -1), cipherSuite);
                        await verifyCertificateSignature({
                            ...signature,
                            publicKey: certificates[0].getPublicKey(),
                            signatureData,
                        });
                        certificateVerifyDone = true;
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.FINISHED:
                        // FORK PATCH (TLS-17): the read key changes after the
                        // server Finished, so its record ends with it
                        // (RFC 8446 §5.1). Bytes after it were read as
                        // post-handshake messages although they came under
                        // the handshake traffic key.
                        if (connTlsVersion === 'TLS1_3' && handshakePacketStream.length) {
                            throw new Error('handshake bytes after the server Finished in its record');
                        }
                        await processServerFinish(content);
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.KEY_UPDATE:
                        // FORK PATCH (TLS-08): validate request_update.
                        // A server update_requested obliges the client to send
                        // its own KeyUpdate before its next application data
                        // (RFC 8446 §4.6.3), which the protocol's fixed client
                        // epoch accounting cannot absorb. After the request the
                        // client writes nothing more, so the request is
                        // accepted and only a later write fails.
                        if (connTlsVersion !== 'TLS1_3' || !handshakeDone) {
                            throw new Error('Unexpected KeyUpdate');
                        }
                        // FORK PATCH (TLS-23): a KeyUpdate ends its record
                        // (RFC 8446 §5.1): bytes after it came under the old
                        // key and would be read as if under the new one.
                        if (handshakePacketStream.length) {
                            throw new Error('handshake bytes after a KeyUpdate in its record');
                        }
                        if (content.length !== 1
                            || (content[0] !== KEY_UPDATE_TYPE_MAP.UPDATE_NOT_REQUESTED
                                && content[0] !== KEY_UPDATE_TYPE_MAP.UPDATE_REQUESTED)) {
                            throw new Error('Malformed KeyUpdate');
                        }
                        if (content[0] === KEY_UPDATE_TYPE_MAP.UPDATE_REQUESTED) {
                            keyUpdateReplyOwed = true;
                        }
                        const newMasterSecret = await computeUpdatedTrafficMasterSecret(keys.serverSecret, cipherSuite);
                        const newKeys = await deriveTrafficKeysForSide(newMasterSecret, cipherSuite);
                        keys = {
                            ...keys,
                            serverSecret: newMasterSecret,
                            serverEncKey: newKeys.encKey,
                            serverIv: newKeys.iv,
                        };
                        recordRecvCount = 0;
                        logger.debug('updated server traffic keys');
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.SESSION_TICKET:
                        if (connTlsVersion === 'TLS1_3') {
                            logger.debug({ len: record.length }, 'received session ticket');
                            const ticket = parseSessionTicket(content);
                            onSessionTicket?.(ticket);
                        }
                        else {
                            logger.warn('ignoring received session ticket in TLS 1.2');
                        }
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE_REQUEST:
                        logger.debug('received client certificate request');
                        clientCertificateRequested = true;
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.SERVER_KEY_SHARE:
                        logger.trace('received server key share');
                        if (!certificates?.length) {
                            throw new Error('No certificates received');
                        }
                        // extract pub key & signature of pub key with cert
                        const keyShare = await processServerKeyShare(content);
                        logger.debug({
                            publicKeyType: keyShare.publicKeyType,
                            signatureAlgorithm: keyShare.signatureAlgorithm,
                        }, 'got server key share');
                        // compute signature data
                        const signatureData12 = await getSignatureDataTls12({
                            clientRandom: clientRandom,
                            serverRandom: serverRandom,
                            curveType: keyShare.publicKeyType,
                            publicKey: keyShare.publicKey,
                        });
                        // verify signature
                        await verifyCertificateSignature({
                            signature: keyShare.signatureBytes,
                            algorithm: keyShare.signatureAlgorithm,
                            publicKey: certificates[0].getPublicKey(),
                            signatureData: signatureData12,
                            publicKeyType: keyShare.publicKeyType,
                        });
                        logger.debug('verified server key share signature');
                        if (verifyServerCertificate && !certificatesVerified) {
                            await verifyCertificateChain(certificates, host, logger, fetchCertificateBytes, rootCAs);
                            logger.debug('verified certificate chain');
                            certificatesVerified = true;
                        }
                        // compute shared keys
                        await processServerPubKey(keyShare);
                        break;
                    case SUPPORTED_RECORD_TYPE_MAP.SERVER_HELLO_DONE:
                        logger.debug('server hello done');
                        if (!keyType) {
                            // need to execute client key share
                            throw new Error('Key exchange without key-type not supported');
                        }
                        let clientKeyShare;
                        if (keyType === 'RSA') {
                            if (keys) {
                                throw new Error('Keys already computed, despite RSA key type');
                            }
                            const { preMasterSecret, encrypted } = await createRsaPreMasterSecret(certificates[0], connTlsVersion);
                            clientKeyShare = await packClientRsaKeyShare(encrypted);
                            keys = await computeSharedKeysTls12({
                                preMasterSecret: preMasterSecret,
                                clientRandom: clientRandom,
                                serverRandom: serverRandom,
                                cipherSuite: cipherSuite,
                            });
                        }
                        else {
                            clientKeyShare
                                = await packClientCurveKeyShare(keyPairs[keyType].pubKey);
                        }
                        await writePacket({ type: 'HELLO', data: clientKeyShare });
                        handshakeMsgs.push(clientKeyShare);
                        await writeChangeCipherSpec();
                        const finishMsg = await packClientFinishTls12({
                            secret: keys.masterSecret,
                            handshakeMessages: handshakeMsgs,
                            cipherSuite: cipherSuite,
                        });
                        await writeEncryptedPacket({ data: finishMsg, type: 'HELLO' });
                        handshakeMsgs.push(finishMsg);
                        break;
                    default:
                        // FORK PATCH (TLS-17): only TLS 1.2 skips a type it
                        // does not know.
                        if (connTlsVersion !== 'TLS1_2') {
                            throw new Error(`unexpected handshake message ${type}`);
                        }
                        logger.warn({ type: type.toString(16) }, 'cannot process record');
                        break;
                }
            }
            function readPacket() {
                if (!handshakePacketStream.length) {
                    return;
                }
                const type = handshakePacketStream[0];
                const content = readWithLength(handshakePacketStream.slice(1), RECORD_LENGTH_BYTES);
                if (!content) {
                    logger.warn('missing bytes from packet');
                    return;
                }
                const totalLength = 1 + RECORD_LENGTH_BYTES + content.length;
                if (!handshakeDone) {
                    handshakeMsgs.push(handshakePacketStream.slice(0, totalLength));
                }
                handshakePacketStream = handshakePacketStream.slice(totalLength);
                return { type, content };
            }
        }
        else if (contentType === CONTENT_TYPE_MAP.APPLICATION_DATA) {
            // FORK PATCH (TLS-15): application data only under the
            // application traffic keys, i.e. after the server Finished
            // verified. Before that a record is under the handshake traffic
            // secret, which in protocol v2 the node holds (c_hs and s_hs are
            // public outputs of the two-party key schedule): it would be the
            // node's bytes handed to the caller as the server's. Application
            // data is not in the transcript, so CertificateVerify and
            // Finished do not notice such a record.
            if (!handshakeDone) {
                throw new Error('application data before the handshake completed');
            }
            logger.trace({ len: record.length }, 'received application data');
            onApplicationData?.(record);
        }
        else if (contentType === CONTENT_TYPE_MAP.ALERT) {
            await handleAlert(record);
        }
        else {
            logger.warn({ record: record, contentType: contentType?.toString(16) }, 'cannot process record');
        }
    }
    // FORK PATCH (TLS-01)
    function assertOfferedVersionAndSuite({ serverTlsVersion, cipherSuite: suite }) {
        const offeredVersions = supportedProtocolVersions
            || Object.keys(TLS_PROTOCOL_VERSION_MAP);
        if (!offeredVersions.includes(serverTlsVersion)) {
            throw new Error(`Server selected TLS version ${serverTlsVersion}, which was not offered`);
        }
        const offeredSuites = cipherSuites
            || Object.keys(SUPPORTED_CIPHER_SUITE_MAP);
        if (!offeredSuites.includes(suite)) {
            throw new Error(`Server selected cipher suite ${suite}, which was not offered`);
        }
        // TLS 1.3 suites are named without "_WITH_"; TLS 1.2 suites with it
        const isTls13Suite = !suite.includes('_WITH_');
        if (isTls13Suite !== (serverTlsVersion === 'TLS1_3')) {
            throw new Error(`Cipher suite ${suite} cannot be used with ${serverTlsVersion}`);
        }
    }
    function setAlpn(alpn) {
        // FORK PATCH (TLS-20): what the server selected, or nothing. (The
        // original reported the first protocol offered when the server
        // selected none.)
        selectedAlpn = alpn;
        if (selectedAlpn && !applicationLayerProtocols?.includes(selectedAlpn)) {
            throw new Error(`Server selected unsupported ALPN: "${selectedAlpn}"`);
        }
    }
    async function handleAlert(content) {
        if (ended) {
            logger.warn('connection closed, ignoring alert');
            return;
        }
        const { level, description } = parseTlsAlert(content);
        const msg = (description === 'HANDSHAKE_FAILURE' || description === 'PROTOCOL_VERSION'
            ? 'Unsupported TLS version'
            : 'received alert');
        logger[level === 'WARNING' ? 'warn' : 'error']({ level, description }, msg);
        if (level === 'FATAL'
            || description === 'CLOSE_NOTIFY') {
            // FORK PATCH (TLS-23): ended at once, so that records queued
            // behind the alert (read in the same call) are dropped; end()
            // first waits for the queue, which ran them.
            ended = true;
            end(level === 'FATAL'
                ? new Error(`Fatal alert: ${description}`)
                : undefined);
        }
    }
    async function sendClientCertificate() {
        if (clientCertificateRequested) {
            const clientZeroCert = concatenateUint8Arrays([
                new Uint8Array([SUPPORTED_RECORD_TYPE_MAP.CERTIFICATE, 0x00]),
                packWithLength(new Uint8Array([0, 0, 0, 0]))
            ]);
            logger.trace({ cert: toHexStringWithWhitespace(clientZeroCert) }, 'sending zero certs');
            await writeEncryptedPacket({
                type: 'WRAPPED_RECORD',
                data: clientZeroCert,
                contentType: 'HANDSHAKE'
            });
            handshakeMsgs.push(clientZeroCert);
        }
    }
    async function processServerFinish(serverFinish) {
        logger.debug('received server finish');
        if (!certificatesVerified
            // when using a PSK, the server does not send certificates
            && !earlySecret
            && verifyServerCertificate) {
            throw new Error('Finish received before certificate verification');
        }
        // FORK PATCH (TLS-11): the chain alone proves nothing about the peer;
        // only CertificateVerify binds the handshake to the certificate's key.
        if (connTlsVersion === 'TLS1_3'
            && verifyServerCertificate
            && !earlySecret
            && !certificateVerifyDone) {
            throw new Error('Finished received without CertificateVerify');
        }
        if (connTlsVersion === 'TLS1_2') {
            await processServerFinishTls12(serverFinish);
        }
        else if (external) {
            // FORK PATCH (v2)
            await processServerFinishExternal(serverFinish);
        }
        else {
            await processServerFinishTls13(serverFinish);
        }
        handshakeDone = true;
        onHandshake?.();
    }
    async function processServerFinishTls12(serverFinish) {
        const genServerFinish = await generateFinishTls12('server', {
            handshakeMessages: handshakeMsgs.slice(0, -1),
            secret: keys.masterSecret,
            cipherSuite: cipherSuite,
        });
        // FORK PATCH (TLS-06): constant-time Finished comparison.
        if (!areUint8ArraysEqualConstantTime(genServerFinish, serverFinish)) {
            throw new Error('Server finish does not match');
        }
    }
    async function processServerFinishTls13(serverFinish) {
        // derive server keys now to streamline handshake messages handling
        const serverKeys = await computeSharedKeys({
            // we only use handshake messages till the server finish
            hellos: handshakeMsgs,
            cipherSuite: cipherSuite,
            secretType: 'ap',
            masterSecret: keys.masterSecret,
        });
        // the server hash computation does not include
        // the server finish, so we need to exclude it
        const handshakeMsgsForServerHash = handshakeMsgs.slice(0, -1);
        await verifyFinishMessage(serverFinish, {
            secret: keys.serverSecret,
            handshakeMessages: handshakeMsgsForServerHash,
            cipherSuite: cipherSuite
        });
        logger.debug('server finish verified');
        // this might add an extra message to handshakeMsgs and affect handshakeHash
        await sendClientCertificate();
        const clientFinish = await packFinishMessagePacket({
            secret: keys.clientSecret,
            handshakeMessages: handshakeMsgs,
            cipherSuite: cipherSuite
        });
        logger.trace({ finish: toHexStringWithWhitespace(clientFinish) }, 'sending client finish');
        await writeEncryptedPacket({
            type: 'WRAPPED_RECORD',
            data: clientFinish,
            contentType: 'HANDSHAKE'
        });
        // add the client finish to the handshake messages
        handshakeMsgs.push(clientFinish);
        // switch to using the provider keys
        keys = serverKeys;
        // also the send/recv counters are reset
        // once we switch to the provider keys
        recordSendCount = 0;
        recordRecvCount = 0;
    }
    // FORK PATCH (v2): handshake secrets from the external key schedule.
    async function processServerHelloExternal(hello) {
        const share = hello.extensions?.KEY_SHARE;
        if (hello.serverTlsVersion !== 'TLS1_3'
            || hello.publicKeyType !== 'SECP256R1'
            || !share
            || share.publicKey.length !== 65
            || share.publicKey[0] !== 0x04) {
            throw new Error('external key schedule: server must select TLS 1.3 with a secp256r1 key share');
        }
        if (hello.supportsPsk) {
            throw new Error('external key schedule: server selected a PSK');
        }
        keyType = 'SECP256R1';
        // handshakeMsgs = [ClientHello, ServerHello]
        const thSH = await crypto.hash('SHA-256', concatenateUint8Arrays(handshakeMsgs));
        transcriptHashes.thSH = thSH;
        const { clientHs, serverHs } = await external.onServerHello(share.publicKey.slice(), thSH);
        keys = await installTls13Secrets(clientHs, serverHs);
        handshakeSecrets = keys;
        logger.debug('installed external handshake secrets');
    }
    // FORK PATCH (v2): verify the server Finished under s_hs, send the
    // client Finished under c_hs, then install s_ap_0 (read, seq 0) and
    // c_ap_1 (write, seq 0). The client never writes in epoch 0.
    async function processServerFinishExternal(serverFinish) {
        const thSF = await crypto.hash('SHA-256', concatenateUint8Arrays(handshakeMsgs));
        transcriptHashes.thSF = thSF;
        await verifyFinishMessage(serverFinish, {
            secret: keys.serverSecret,
            handshakeMessages: handshakeMsgs.slice(0, -1),
            cipherSuite: cipherSuite
        });
        logger.debug('server finish verified');
        if (clientCertificateRequested) {
            throw new Error('external key schedule: client certificates are not supported');
        }
        const clientFinish = await packFinishMessagePacket({
            secret: keys.clientSecret,
            handshakeMessages: handshakeMsgs,
            cipherSuite: cipherSuite
        });
        await writeEncryptedPacket({
            type: 'WRAPPED_RECORD',
            data: clientFinish,
            contentType: 'HANDSHAKE'
        });
        handshakeMsgs.push(clientFinish);
        const { serverAp0, clientAp1 } = await external.onServerFinished(thSF);
        keys = await installTls13Secrets(clientAp1, serverAp0);
        recordSendCount = 0;
        recordRecvCount = 0;
    }
    async function installTls13Secrets(clientSecret, serverSecret) {
        const { hashLength } = SUPPORTED_CIPHER_SUITE_MAP[cipherSuite];
        for (const s of [clientSecret, serverSecret]) {
            if (!(s instanceof Uint8Array) || s.length !== hashLength) {
                throw new Error('external key schedule: bad traffic secret');
            }
        }
        const c = await deriveTrafficKeysForSide(clientSecret, cipherSuite);
        const sv = await deriveTrafficKeysForSide(serverSecret, cipherSuite);
        return {
            type: 'TLS1_3',
            masterSecret: undefined,
            clientSecret,
            serverSecret,
            clientEncKey: c.encKey,
            serverEncKey: sv.encKey,
            clientIv: c.iv,
            serverIv: sv.iv,
        };
    }
    async function processServerPubKey(data) {
        keyType = data.publicKeyType;
        const { keyPair, algorithm } = await getKeyPair(data.publicKeyType);
        const sharedSecret = await crypto.calculateSharedSecret(algorithm, keyPair.privKey, data.publicKey);
        if (connTlsVersion === 'TLS1_2') {
            keys = await computeSharedKeysTls12({
                preMasterSecret: sharedSecret,
                clientRandom: clientRandom,
                serverRandom: serverRandom,
                cipherSuite: cipherSuite,
            });
        }
        else {
            keys = await computeSharedKeys({
                hellos: handshakeMsgs,
                cipherSuite: cipherSuite,
                secretType: 'hs',
                masterSecret: sharedSecret,
                earlySecret,
            });
            // FORK PATCH: retain the TLS 1.3 handshake traffic secrets for export.
            handshakeSecrets = keys;
        }
        logger.debug({ keyType }, 'computed shared keys');
    }
    async function writeChangeCipherSpec() {
        logger.debug('sending change cipher spec');
        const changeCipherSpecData = new Uint8Array([1]);
        await writePacket({
            type: 'CHANGE_CIPHER_SPEC',
            data: changeCipherSpecData
        });
    }
    // FORK PATCH: sealing is split out so a record can be produced without
    // sending it (used for the out-of-band epoch-1 KeyUpdate).
    async function sealEncryptedRecord(opts) {
        const macKey = 'clientMacKey' in keys
            ? keys.clientMacKey
            : undefined;
        let plaintext = opts.data;
        if (connTlsVersion === 'TLS1_3'
            && typeof opts.contentType !== 'undefined') {
            plaintext = concatenateUint8Arrays([
                plaintext,
                new Uint8Array([CONTENT_TYPE_MAP[opts.contentType]])
            ]);
        }
        const { ciphertext, iv } = await encryptWrappedRecord(plaintext, {
            key: keys.clientEncKey,
            iv: keys.clientIv,
            recordNumber: recordSendCount,
            cipherSuite: cipherSuite,
            macKey,
            recordHeaderOpts: {
                type: opts.type,
                version: opts.version
            },
            version: connTlsVersion,
        });
        const header = packPacketHeader(ciphertext.length, opts);
        return { header, content: ciphertext, iv, plaintext, macKey };
    }
    async function writeEncryptedPacket(opts) {
        logger.trace({ ...opts, data: toHexStringWithWhitespace(opts.data) }, 'writing enc packet');
        const sealed = await sealEncryptedRecord(opts);
        await write({ header: sealed.header, content: sealed.content }, {
            type: 'ciphertext',
            encKey: keys.clientEncKey,
            fixedIv: keys.clientIv,
            iv: sealed.iv,
            recordNumber: recordSendCount,
            macKey: sealed.macKey,
            ciphertext: sealed.content,
            plaintext: sealed.plaintext,
            contentType: opts.contentType,
        });
        recordSendCount += 1;
    }
    async function writePacket(opts) {
        logger.trace({ ...opts, data: toHexStringWithWhitespace(opts.data) }, 'writing packet');
        const header = packPacketHeader(opts.data.length, opts);
        await write({ header, content: opts.data }, { type: 'plaintext' });
    }
    async function end(error) {
        await enqueueServerPacket(() => { });
        logger.trace({ err: error }, 'ended tls connection');
        ended = true;
        handshakeDone = false;
        handshakeMsgs = [];
        keys = undefined;
        recordSendCount = 0;
        recordRecvCount = 0;
        earlySecret = undefined;
        cipherSuite = undefined;
        keyType = undefined;
        clientRandom = undefined;
        serverRandom = undefined;
        processor.reset();
        onTlsEnd?.(error);
    }
    async function getKeyPair(keyType) {
        const algorithm = SUPPORTED_NAMED_CURVE_MAP[keyType].algorithm;
        keyPairs[keyType] ??= await crypto.generateKeyPair(algorithm);
        return { algorithm, keyPair: keyPairs[keyType] };
    }
    return {
        getMetadata() {
            return { cipherSuite, keyType, version: connTlsVersion, selectedAlpn };
        },
        hasEnded() {
            return ended;
        },
        /**
         * Get the current traffic keys
         */
        getKeys() {
            if (!keys) {
                return undefined;
            }
            return { ...keys, recordSendCount, recordRecvCount };
        },
        // FORK PATCH: export the TLS 1.3 handshake traffic secrets.
        getHandshakeSecrets() {
            if (!handshakeSecrets) {
                return undefined;
            }
            return { ...handshakeSecrets };
        },
        // FORK PATCH (v2): th_SH / th_SF as passed to the external hooks.
        getTranscriptHashes() {
            return { ...transcriptHashes };
        },
        // FORK PATCH: export the raw handshake messages (for th_SH / th_SF).
        getHandshakeMessages() {
            return handshakeMsgs.slice();
        },
        // FORK PATCH: advance the send sequence number (the node's credential
        // record occupies epoch-1 seq 0, so the client's KeyUpdate is seq 1).
        skipSendSequence(n) {
            recordSendCount += n;
        },
        // FORK PATCH: seal a KeyUpdate record and return its bytes without
        // sending it; the traffic keys are rotated as in updateTrafficKeys().
        async updateTrafficKeysSilently(requestUpdateFromServer = false) {
            if (keyUpdateReplyOwed) {
                throw new Error('Server KeyUpdate with update_requested before the client finished writing is not supported');
            }
            const packet = packKeyUpdateRecord(requestUpdateFromServer
                ? 'UPDATE_REQUESTED'
                : 'UPDATE_NOT_REQUESTED');
            const sealed = await sealEncryptedRecord({
                data: packet,
                type: 'WRAPPED_RECORD',
                contentType: 'HANDSHAKE'
            });
            const newMasterSecret = await computeUpdatedTrafficMasterSecret(keys.clientSecret, cipherSuite);
            const newKeys = await deriveTrafficKeysForSide(newMasterSecret, cipherSuite);
            keys = {
                ...keys,
                clientSecret: newMasterSecret,
                clientEncKey: newKeys.encKey,
                clientIv: newKeys.iv,
            };
            recordSendCount = 0;
            return { header: sealed.header, content: sealed.content };
        },
        /**
         * Session ID used to connect to the server
         */
        getSessionId() {
            return sessionId;
        },
        isHandshakeDone() {
            return handshakeDone;
        },
        getPskFromTicket(ticket) {
            return getPskFromTicket(ticket, {
                masterKey: keys.masterSecret,
                hellos: handshakeMsgs,
                cipherSuite: cipherSuite,
            });
        },
        /**
         * Start the handshake with the server
         */
        async startHandshake(opts) {
            if (handshakeDone) {
                throw new Error('Handshake already done');
            }
            sessionId = crypto.randomBytes(32);
            ended = false;
            clientRandom = opts?.random || crypto.randomBytes(32);
            // FORK PATCH (v2): one given secp256r1 share, no PSK.
            if (external && opts?.psk) {
                throw new Error('external key schedule: PSK is not supported');
            }
            if (external) {
                // validates that the point is on the curve
                await crypto.importKey('P-256', external.keyShare, 'public');
            }
            const clientHello = await packClientHello({
                host,
                omitPskModes: !!external,
                keysToShare: external
                    ? [{ type: 'SECP256R1', key: external.keyShare }]
                    : await Promise.all(namedCurves
                    .map(async (keyType) => {
                    const { keyPair } = await getKeyPair(keyType);
                    return {
                        type: keyType,
                        key: keyPair.pubKey,
                    };
                })),
                random: clientRandom,
                sessionId,
                psk: opts?.psk,
                cipherSuites,
                supportedProtocolVersions,
                signatureAlgorithms,
                applicationLayerProtocols,
            });
            handshakeMsgs.push(clientHello);
            if (opts?.psk) {
                earlySecret = opts.psk.earlySecret;
            }
            await writePacket({
                type: 'HELLO',
                data: clientHello,
            });
        },
        /**
         * Handle bytes received from the server.
         * Could be a complete or partial TLS packet
         */
        // FORK PATCH (TLS-10): rejects if any record fails; the client
        // has then ended (hasEnded() is true) and drops all later records.
        async handleReceivedBytes(data) {
            await Promise.all(Array.from(processor.onData(data))
                .map(processPacket));
        },
        /**
         * Handle a complete TLS packet received
         * from the server
         */
        handleReceivedPacket: processPacket,
        /**
         * Utilise the KeyUpdate handshake message to update
         * the traffic keys. Available only in TLS 1.3
         * @param requestUpdateFromServer should the server be requested to
         * update its keys as well
         */
        async updateTrafficKeys(requestUpdateFromServer = false) {
            if (keyUpdateReplyOwed) {
                throw new Error('Server KeyUpdate with update_requested before the client finished writing is not supported');
            }
            const packet = packKeyUpdateRecord(requestUpdateFromServer
                ? 'UPDATE_REQUESTED'
                : 'UPDATE_NOT_REQUESTED');
            await writeEncryptedPacket({
                data: packet,
                type: 'WRAPPED_RECORD',
                contentType: 'HANDSHAKE'
            });
            const newMasterSecret = await computeUpdatedTrafficMasterSecret(keys.clientSecret, cipherSuite);
            const newKeys = await deriveTrafficKeysForSide(newMasterSecret, cipherSuite);
            keys = {
                ...keys,
                clientSecret: newMasterSecret,
                clientEncKey: newKeys.encKey,
                clientIv: newKeys.iv,
            };
            recordSendCount = 0;
            logger.info('updated client traffic keys');
        },
        // FORK PATCH (v3): write one record whose whole inner plaintext the
        // caller supplies: content, the inner content type byte and any zero
        // padding (RFC 8446 §5.4). Protocol v3 (`http: 2`) sends exactly one
        // HTTP/2 frame per record, up to the full 2^14 bytes of content.
        async writeInner(inner) {
            if (!handshakeDone) {
                throw new Error('Handshake not done');
            }
            if (keyUpdateReplyOwed) {
                throw new Error('Server KeyUpdate with update_requested before the client finished writing is not supported');
            }
            if (connTlsVersion !== 'TLS1_3' || inner.length < 1 || inner.length > 16385) {
                throw new Error('writeInner: one TLS 1.3 inner plaintext of 1..16385 bytes');
            }
            await writeEncryptedPacket({
                data: inner,
                type: 'WRAPPED_RECORD'
            });
        },
        async write(data) {
            if (!handshakeDone) {
                throw new Error('Handshake not done');
            }
            if (keyUpdateReplyOwed) {
                throw new Error('Server KeyUpdate with update_requested before the client finished writing is not supported');
            }
            const chunks = chunkUint8Array(data, MAX_ENC_PACKET_SIZE);
            for (const chunk of chunks) {
                await writeEncryptedPacket({
                    data: chunk,
                    type: 'WRAPPED_RECORD',
                    contentType: 'APPLICATION_DATA'
                });
            }
        },
        // FORK PATCH (v3): best-effort erasure when the connection
        // ends. Zero the traffic secrets and IVs this client holds (the
        // current keys and the handshake secrets), drop every key reference
        // (the AES keys are CryptoKey objects, which cannot be zeroed), and end
        // the client so no record is read or written with them afterwards.
        // Copies made elsewhere (by the runtime, by the caller) are untouched.
        destroySecrets() {
            for (const set of [keys, handshakeSecrets]) {
                if (!set) {
                    continue;
                }
                for (const name of ['clientSecret', 'serverSecret', 'masterSecret', 'clientIv', 'serverIv']) {
                    const v = set[name];
                    if (v instanceof Uint8Array) {
                        v.fill(0);
                    }
                }
            }
            if (earlySecret instanceof Uint8Array) {
                earlySecret.fill(0);
            }
            keys = undefined;
            handshakeSecrets = undefined;
            earlySecret = undefined;
            handshakeDone = false;
            ended = true;
        },
        end,
    };
}
// FORK PATCH (v2): the external key schedule offers exactly one TLS 1.3
// suite, TLS 1.3 only, and the secp256r1 group only.
function checkExternalOptions(external, { cipherSuites, supportedProtocolVersions }) {
    const { keyShare } = external;
    if (!(keyShare instanceof Uint8Array) || keyShare.length !== 65 || keyShare[0] !== 0x04) {
        throw new Error('external.keyShare must be a 65-byte uncompressed P-256 point');
    }
    if (typeof external.onServerHello !== 'function'
        || typeof external.onServerFinished !== 'function') {
        throw new Error('external.onServerHello and external.onServerFinished are required');
    }
    cipherSuites ||= ['TLS_AES_128_GCM_SHA256'];
    if (cipherSuites.length !== 1
        || cipherSuites[0].includes('_WITH_')
        || SUPPORTED_CIPHER_SUITE_MAP[cipherSuites[0]]?.hashAlgorithm !== 'SHA-256') {
        throw new Error('external key schedule needs exactly one TLS 1.3 SHA-256 cipher suite');
    }
    supportedProtocolVersions ||= ['TLS1_3'];
    if (supportedProtocolVersions.length !== 1 || supportedProtocolVersions[0] !== 'TLS1_3') {
        throw new Error('external key schedule needs TLS 1.3 only');
    }
    return { cipherSuites, supportedProtocolVersions, namedCurves: ['SECP256R1'] };
}
