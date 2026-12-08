// TLS end to end with real certificate checks, for every architecture: what proves that the OpenSSL
// (libssl/libcrypto) the addon ships works - on the broker's side and on the side of the bundled
// clients - when an automatic package update brings a new one.
//
//   npm run test:tls                       the x86_64 package (dist/mosquitto-x86_64-*.tar.gz)
//   E2E_ARCH=armv7l npm run test:tls       the armv7l package in an armv7l container under QEMU
//   E2E_ARCH=aarch64 npm run test:tls      the same for aarch64 (needs binfmt: see BUILD.md)
//   KEEP=1 ...                             keeps the container afterwards
//
// The package is installed as OpenCCU's installer does it and started; a test CA signs a server
// certificate for the name mqtt.e2e.test (resolved to 127.0.0.1 inside the container) and a client
// certificate; a second CA signs nothing we use. The broker listens on 1883 (plain), 8883 (mqtts),
// 8884 (wss), 8885 (mqtts, a client certificate required) and 8886 (mqtts, TLS 1.3 at least).
// The bundled mosquitto_pub/mosquitto_sub verify the server against the test CA; so does the mqtt
// npm client from the host with rejectUnauthorized. The tests run in file order.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { container, roundtrip, refused, ARCH, BIN, CONFIG, RC } = require('./lib/container');

// ports apart from the other suites', per architecture, so the three can run side by side
const BASE = { x86_64: 28000, aarch64: 29000, armv7l: 30000 }[ARCH];
const box = container(`mosquitto-tls-${ARCH}`, {
    mqtt: BASE + 883, mqtts: BASE + 884, wss: BASE + 885, mtls: BASE + 886, tls13: BASE + 887,
});
const { sh, shOk, U } = box;
const NAME = 'mqtt.e2e.test';
const PKI = '/tmp/pki';
// under QEMU everything is slower; the clients' own waits are generous
const WAIT = ARCH === 'x86_64' ? 10 : 30;

let ca;
let ca2;
let clientCert;
let clientKey;

// stunnel: a TLS 1.2-only front of the plain listener, the server side the bundled clients'
// TLS 1.2 is proven against (Mosquitto's own tls_version is a minimum, and so is the clients'),
// and a TLS 1.2-only client the broker's listeners are checked with
before(() => box.start(['stunnel4']));
after(() => box.stop());

// one bundled client run: mosquitto_pub with the given connection arguments; { code, out }
function pub(args, topic = `tls/${Date.now()}`, message = 'x', extra = '') {
    return sh(`${BIN}/mosquitto_pub ${args} -t ${topic} -m ${message} ${extra}`);
}

// a round trip through the bundled clients only: a retained message published, then received by
// mosquitto_sub (retained, so there is no race between the two under QEMU)
function bundledRoundtrip(args) {
    const topic = `tls/bundled/${Date.now()}/${Math.random().toString(36).slice(2, 8)}`;
    const message = `bundled-${Date.now()}`;
    const p = pub(args, topic, message, '-r -q 1');
    assert.equal(p.code, 0, `mosquitto_pub ${args}\n${p.out}`);
    const s = sh(`${BIN}/mosquitto_sub ${args} -t ${topic} -C 1 -W ${WAIT}`);
    assert.equal(s.code, 0, `mosquitto_sub ${args}\n${s.out}`);
    // clear the retained message again
    pub(args, topic, '', '-r -n');
    return s.out.trim();
}

const TLS = `-h ${NAME} --cafile ${PKI}/ca.crt`;

// --- install, start, plain pub/sub -----------------------------------------------------------

test(`${ARCH}: fresh install, the binaries are ours and use the shipped OpenSSL`, () => {
    const r = box.installAddon();
    assert.equal(r.code, 10, `update_script exit ${r.code}, expected 10\n${r.out}`);
    const versions = shOk('cat /usr/local/addons/mosquitto/versions');
    assert.match(versions, new RegExp(`^export ADDON_ARCH=${ARCH}$`, 'm'));
    assert.match(versions, /^export PKG_LIBSSL3=\S+$/m);
    // the dynamic loader of the package resolves libssl and libcrypto inside the addon, not the system's
    const ldd = shOk(`/usr/local/addons/mosquitto/lib/ld-musl-*.so.1 --list ${BIN}/mosquitto_pub 2>&1 || true`);
    assert.match(ldd, /libssl\.so\.3 => \/usr\/local\/addons\/mosquitto\/lib\/libssl\.so\.3/);
    assert.match(ldd, /libcrypto\.so\.3 => \/usr\/local\/addons\/mosquitto\/lib\/libcrypto\.so\.3/);
});

test('a test CA, a server certificate for the host name, a client certificate, a second CA', () => {
    shOk(`echo '127.0.0.1 ${NAME} wrong.e2e.test' >> /etc/hosts`);
    shOk(`set -e; mkdir -p ${PKI}; cd ${PKI}
o() { openssl "$@" 2>/dev/null; }
o req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj /CN=e2e-ca -keyout ca.key -out ca.crt
o req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj /CN=e2e-other-ca -keyout ca2.key -out ca2.crt
o req -newkey rsa:2048 -nodes -subj /CN=${NAME} -keyout server.key -out server.csr
printf 'subjectAltName=DNS:${NAME}\\nextendedKeyUsage=serverAuth\\n' > server.ext
o x509 -req -sha256 -days 30 -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -extfile server.ext -out server.crt
o req -newkey rsa:2048 -nodes -subj /CN=e2e-client -keyout client.key -out client.csr
printf 'extendedKeyUsage=clientAuth\\n' > client.ext
o x509 -req -sha256 -days 30 -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -extfile client.ext -out client.crt
chmod 644 *.key`);
    assert.match(shOk(`openssl x509 -in ${PKI}/server.crt -noout -ext subjectAltName`), new RegExp(`DNS:${NAME.replace(/\./g, '\\.')}`));
    ca = shOk(`cat ${PKI}/ca.crt`);
    ca2 = shOk(`cat ${PKI}/ca2.crt`);
    clientCert = shOk(`cat ${PKI}/client.crt`);
    clientKey = shOk(`cat ${PKI}/client.key`);
});

test('the broker with the test certificates: 1883, 8883 mqtts, 8884 wss, 8885 client certificate, 8886 TLS 1.3', async () => {
    const cert = `certfile ${PKI}/server.crt\nkeyfile ${PKI}/server.key`;
    shOk(`cat > ${CONFIG} <<'EOF'
user root
listener 1883
listener 8883
${cert}
listener 8884
protocol websockets
${cert}
listener 8885
${cert}
cafile ${PKI}/ca.crt
require_certificate true
listener 8886
${cert}
tls_version tlsv1.3
allow_anonymous true
log_dest syslog
log_type all
EOF`);
    shOk(`${BIN}/mosquitto -c ${CONFIG} --test-config`);
    shOk(`${RC} start`);
    await box.waitForBroker({}, U.mqtt);
});

test('pub/sub on 1883, with the mqtt client and with the bundled clients', async () => {
    assert.match(await roundtrip(U.mqtt), /^hello-/);
    assert.match(bundledRoundtrip('-h 127.0.0.1 -p 1883'), /^bundled-/);
});

// --- the bundled clients: TLS with certificate verification ----------------------------------

test('bundled clients over mqtts (8883) and wss (8884), the server verified against the test CA', () => {
    assert.match(bundledRoundtrip(`${TLS} -p 8883`), /^bundled-/);
    assert.match(bundledRoundtrip(`${TLS} -p 8884 --ws`), /^bundled-/);
});

test('bundled clients: a wrong host name and a wrong CA are refused', () => {
    const wrongName = pub(`-h wrong.e2e.test --cafile ${PKI}/ca.crt -p 8883`);
    assert.notEqual(wrongName.code, 0, `a certificate for ${NAME} accepted for wrong.e2e.test\n${wrongName.out}`);
    assert.match(wrongName.out, /certificate verify failed|hostname|Protocol error|TLS error/i);
    const wrongCa = pub(`-h ${NAME} --cafile ${PKI}/ca2.crt -p 8883`);
    assert.notEqual(wrongCa.code, 0, `the server certificate accepted against another CA\n${wrongCa.out}`);
    assert.match(wrongCa.out, /certificate verify failed|Protocol error|TLS error/i);
    const wsWrongCa = pub(`-h ${NAME} --cafile ${PKI}/ca2.crt -p 8884 --ws`);
    assert.notEqual(wsWrongCa.code, 0, 'wss against another CA');
    // --insecure skips only the host name check: the chain is still verified
    assert.equal(pub(`-h wrong.e2e.test --cafile ${PKI}/ca.crt --insecure -p 8883`).code, 0);
});

// a stunnel configuration written into the container and started
function stunnel(name, body) {
    shOk(`printf '%s\n' 'pid = /tmp/${name}.pid' 'output = /tmp/${name}.log' 'debug = info' ${body.map(l => `'${l}'`).join(' ')} > /tmp/${name}.conf && stunnel4 /tmp/${name}.conf`);
}

test('bundled clients: TLS 1.3 forced; TLS 1.2 against a server that only speaks 1.2, which refuses 1.3', () => {
    assert.match(bundledRoundtrip(`${TLS} -p 8883 --tls-version tlsv1.3`), /^bundled-/);
    assert.match(bundledRoundtrip(`${TLS} -p 8886 --tls-version tlsv1.3`), /^bundled-/);
    stunnel('stunnel-server', ['[tls12]', 'accept = 127.0.0.1:8887', 'connect = 127.0.0.1:1883',
        `cert = ${PKI}/server.crt`, `key = ${PKI}/server.key`, 'sslVersionMin = TLSv1.2', 'sslVersionMax = TLSv1.2']);
    assert.match(bundledRoundtrip(`${TLS} -p 8887 --tls-version tlsv1.2`), /^bundled-/);
    const log = shOk('cat /tmp/stunnel-server.log');
    assert.match(log, /TLSv1\.2/, 'the connection was TLS 1.2');
    assert.doesNotMatch(log, /TLSv1\.3/);
    const newer = pub(`${TLS} -p 8887 --tls-version tlsv1.3`);
    assert.notEqual(newer.code, 0, `TLS 1.3 forced, connected to a TLS 1.2 server\n${newer.out}`);
});

test('the broker: TLS 1.2 on 8883, refused on the TLS 1.3 listener (a TLS 1.2-only client in front of the bundled ones)', () => {
    const verify = [`CAfile = ${PKI}/ca.crt`, 'verifyChain = yes', `checkHost = ${NAME}`, 'sslVersionMin = TLSv1.2', 'sslVersionMax = TLSv1.2'];
    stunnel('stunnel-client', ['client = yes',
        '[to12]', 'accept = 127.0.0.1:8889', 'connect = 127.0.0.1:8883', ...verify,
        '[to13]', 'accept = 127.0.0.1:8888', 'connect = 127.0.0.1:8886', ...verify]);
    assert.match(bundledRoundtrip('-h 127.0.0.1 -p 8889'), /^bundled-/, 'the broker with TLS 1.2 on 8883');
    assert.notEqual(pub('-h 127.0.0.1 -p 8888').code, 0, 'TLS 1.2 accepted on the TLS 1.3 listener');
});

test('bundled clients: require_certificate - accepted with the client certificate, refused without', () => {
    const cert = `--cert ${PKI}/client.crt --key ${PKI}/client.key`;
    assert.match(bundledRoundtrip(`${TLS} -p 8885 ${cert}`), /^bundled-/);
    const none = pub(`${TLS} -p 8885`);
    assert.notEqual(none.code, 0, `connected without a client certificate\n${none.out}`);
    // a client certificate of another CA is refused as well
    shOk(`cd ${PKI} && openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj /CN=stranger -keyout stranger.key -out stranger.crt 2>/dev/null && chmod 644 stranger.key`);
    const stranger = pub(`${TLS} -p 8885 --cert ${PKI}/stranger.crt --key ${PKI}/stranger.key`);
    assert.notEqual(stranger.code, 0, `connected with a certificate of another CA\n${stranger.out}`);
});

// --- the mqtt npm client from the host, rejectUnauthorized ----------------------------------------

const verified = extra => ({ rejectUnauthorized: true, ca, servername: NAME, ...extra });

test('mqtt client with rejectUnauthorized: the test CA and the host name accepted, mqtts and wss', async () => {
    assert.match(await roundtrip(U.mqtts, verified()), /^hello-/);
    assert.match(await roundtrip(U.wss, { wsOptions: verified() , ...verified() }), /^hello-/);
});

test('mqtt client with rejectUnauthorized: another CA, a name not in the certificate refused', async () => {
    assert.match(await refused(U.mqtts, verified({ ca: ca2 })), /self[- ]signed|unable to (get|verify)|certificate/i);
    // 127.0.0.1 is not in the certificate
    assert.match(await refused(U.mqtts, verified({ servername: undefined })), /altnames|IP|does not match|certificate/i);
    assert.match(await refused(U.mqtts, verified({ servername: 'wrong.e2e.test' })), /altnames|does not match|certificate/i);
});

test('mqtt client: TLS 1.2 and 1.3 forced; the TLS 1.3 listener refuses 1.2', async () => {
    assert.match(await roundtrip(U.mqtts, verified({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })), /^hello-/);
    assert.match(await roundtrip(U.mqtts, verified({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })), /^hello-/);
    assert.match(await roundtrip(`mqtts://127.0.0.1:${box.ports.tls13}`, verified({ minVersion: 'TLSv1.3' })), /^hello-/);
    await refused(`mqtts://127.0.0.1:${box.ports.tls13}`, verified({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }));
});

test('mqtt client: require_certificate - with the client certificate accepted, without refused', async () => {
    const url = `mqtts://127.0.0.1:${box.ports.mtls}`;
    assert.match(await roundtrip(url, verified({ cert: clientCert, key: clientKey })), /^hello-/);
    await refused(url, verified());
});

test('stop', () => {
    shOk(`${RC} stop`);
    assert.match(sh(`${RC} status`).out, /"running":false/);
});
