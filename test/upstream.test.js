// The upstream checks offline: upstream.js (Alpine versions, the APKINDEX, what a release body
// records, the Alpine branches and OpenSSL lines), update_versions.js (the daily release decision,
// the package-update rebuild and the build verification) and upstream_versions.js (the report page
// and its badge) against the fixtures in test/fixtures/upstream/ - real upstream data, trimmed.
//
//   node --test test/upstream.test.js   (or npm run test:unit)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const U = require('../upstream');
const V = require('../update_versions');
const P = require('../upstream_versions');

const FIX = path.join(__dirname, 'fixtures', 'upstream');
const readFix = name => fs.readFileSync(path.join(FIX, name), 'utf8');
const json = name => JSON.parse(readFix(name));
const INDEXES = ['armv7', 'aarch64', 'x86_64'].map(a => readFix(`apkindex-v3.22-${a}.txt`));
const TAGS = json('mosquitto-tags.json');
const RELEASES = json('releases.json');

// a copy of the fixtures with some files replaced: { name: content }
function fixtures(changes = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosquitto-upstream-'));
    for (const f of fs.readdirSync(FIX)) fs.copyFileSync(path.join(FIX, f), path.join(dir, f));
    for (const [name, content] of Object.entries(changes)) {
        const file = path.join(dir, name);
        if (content === null) fs.rmSync(file);
        else fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    }
    return dir;
}

// an index with one package's version replaced
const withVersion = (text, name, version) =>
    text.replace(new RegExp(`(\\nP:${name}\\nV:)[^\\n]+`), `$1${version}`);

// a release body as build_release_body.sh writes it now, with the hidden packages line
function body(p) {
    return `### Versions\n\nComponent | Version\n--------- | -------\n[Mosquitto](https://mosquitto.org/) | ${p.mosquitto}\n`
        + `[OpenSSL](https://www.openssl.org/) | ${p.libcrypto3.split('-r')[0]}\n\n`
        + `<!-- packages: mosquitto=${p.mosquitto} alpine=${p.alpine} musl=${p.musl} libssl3=${p.libssl3} `
        + `libcrypto3=${p.libcrypto3} cjson=${p.cjson} -->\n`;
}
const CURRENT = { mosquitto: '2.1.4', alpine: '3.22.8', musl: '1.2.5-r13', libssl3: '3.5.10-r0', libcrypto3: '3.5.10-r0', cjson: '1.7.19-r0' };

// --- upstream.js --------------------------------------------------------------------------------

test('Alpine version order: numbers, package revisions, suffixes', () => {
    const c = U.compareApk;
    assert.ok(c('3.5.10-r0', '3.5.9-r3') > 0, '3.5.10 after 3.5.9, not by text');
    assert.ok(c('1.2.5-r13', '1.2.5-r9') > 0, 'revision 13 after 9');
    assert.equal(c('1.7.19-r0', '1.7.19'), 0, 'no revision is r0');
    assert.ok(c('1.2.6-r0', '1.2.5-r24') > 0);
    assert.ok(c('3.6.0_rc1-r0', '3.6.0-r0') < 0, 'a release candidate before the release');
    assert.ok(c('1.7.19_git20250101-r0', '1.7.19-r5') > 0, 'a git snapshot after the release');
    assert.ok(c('3.5.10_p1-r0', '3.5.10_p2-r0') < 0);
    assert.ok(c('1.1.1w-r0', '1.1.1v-r0') > 0, 'letters after the numbers');
    assert.equal(U.compareUpstream('3.5.10-r4', '3.5.10-r0'), 0, 'the upstream part only');
});

test('isNewer: a shipped version without its revision compares by the upstream version only', () => {
    assert.equal(U.isNewer('3.5.10-r0', '3.5.9'), true);
    assert.equal(U.isNewer('1.2.5-r13', '1.2.5'), false, 'an unknown revision never triggers a release');
    assert.equal(U.isNewer('1.2.5-r13', '1.2.5-r10'), true, 'a recorded revision does');
    assert.equal(U.isNewer('3.5.10-r0', '3.5.10-r0'), false);
    assert.equal(U.isNewer('3.5.9-r0', '3.5.10-r0'), false, 'an older index (a mirror behind) is not newer');
    assert.equal(U.isNewer(undefined, '3.5.9'), false);
    assert.equal(U.isNewer('3.5.10-r0', undefined), false);
});

test('changeText: upstream versions, or the full ones when only the revision changed', () => {
    assert.deepEqual(U.changeText('3.5.9', '3.5.10-r0'), ['3.5.9', '3.5.10']);
    assert.deepEqual(U.changeText('3.5.9-r1', '3.5.10-r0'), ['3.5.9', '3.5.10']);
    assert.deepEqual(U.changeText('1.2.5-r10', '1.2.5-r13'), ['1.2.5-r10', '1.2.5-r13']);
});

test('shippedVersions: the packages line first, the Versions table of older releases, CRLF bodies', () => {
    const old = U.shippedVersions(RELEASES[0].body.replace(/\n/g, '\r\n'));
    assert.deepEqual(old, { mosquitto: '2.1.4', alpine: '3.22.8', libssl3: '3.5.9', libcrypto3: '3.5.9', cjson: '1.7.19', musl: '1.2.5' });
    const now = U.shippedVersions(body(CURRENT));
    assert.deepEqual(now, CURRENT, 'the hidden line wins over the table (which drops the revision)');
    assert.deepEqual(U.shippedVersions(''), {});
    assert.deepEqual(U.shippedVersions(null), {});
});

test('releaseOf: the release of the package.json version, drafts included, else null', () => {
    const rels = [{ tag_name: '2.1.4+1', draft: true }, { tag_name: '2.1.4+0' }];
    assert.equal(U.releaseOf(rels, '2.1.4+1').draft, true);
    assert.equal(U.releaseOf(rels, '2.1.4+0').tag_name, '2.1.4+0');
    assert.equal(U.releaseOf(rels, '2.1.4+2'), null);
    assert.equal(U.releaseOf(undefined, '2.1.4+0'), null);
});

test('APKINDEX: the index member of a real APKINDEX.tar.gz (two gzip streams), its packages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apkindex-'));
    fs.writeFileSync(path.join(dir, '.SIGN.RSA.test.rsa.pub'), 'x'.repeat(700));
    fs.writeFileSync(path.join(dir, 'DESCRIPTION'), 'v3.22.8-test\n');
    fs.writeFileSync(path.join(dir, 'APKINDEX'), INDEXES[2]);
    // Alpine signs the index: the signature is a tar of its own without the end blocks, gzipped,
    // followed by the gzipped tar of DESCRIPTION and APKINDEX
    const tar = args => {
        const r = spawnSync('tar', ['--format=ustar', '-C', dir, '-cf', '-', ...args]);
        assert.equal(r.status, 0, String(r.stderr));
        return r.stdout;
    };
    const sig = tar(['.SIGN.RSA.test.rsa.pub']);
    const signature = sig.subarray(0, 512 + Math.ceil(700 / 512) * 512);
    const gz = Buffer.concat([zlib.gzipSync(signature), zlib.gzipSync(tar(['DESCRIPTION', 'APKINDEX']))]);
    const text = U.untar(zlib.gunzipSync(gz), 'APKINDEX', 'test');
    assert.equal(text, INDEXES[2]);
    assert.throws(() => U.untar(zlib.gunzipSync(gz), 'NOPE', 'test'), /no NOPE in the archive/);
    assert.deepEqual(U.parseApkindex(text), { cjson: '1.7.19-r0', libcrypto3: '3.5.10-r0', libssl3: '3.5.10-r0', musl: '1.2.5-r13' });
    assert.deepEqual(U.parseApkindex(text, ['musl']), { musl: '1.2.5-r13' });
});

test('Alpine branches: the pin in build_addon.sh, the newer supported branches, OpenSSL lines, dates', () => {
    assert.match(U.pinnedAlpine(path.join(__dirname, '..')), /^\d+\.\d+$/);
    assert.equal(U.alpineBranch('3.22.8'), 'v3.22');
    assert.equal(U.alpineBranch('3.22'), 'v3.22');
    assert.equal(U.alpineBranch(undefined), null);
    const rel = json('alpine-releases.json');
    assert.deepEqual(U.newerBranches(rel, 'v3.22', '2026-12-08').map(b => b.rel_branch), ['v3.25', 'v3.24', 'v3.23']);
    assert.deepEqual(U.newerBranches(rel, 'v3.22', '2027-12-01').map(b => b.rel_branch), ['v3.25', 'v3.24'],
        'a branch past its end is no candidate');
    assert.deepEqual(U.newerBranches(rel, 'v3.25', '2026-12-08'), [], 'edge is never a candidate');
    const eol = json('openssl-eol.json');
    assert.equal(U.opensslLine(eol, '3.5.10-r0').isLts, true);
    assert.equal(U.opensslLine(eol, '3.5.10-r0').eolFrom, '2030-04-08');
    assert.equal(U.opensslLine(eol, '3.6.1').isLts, false);
    assert.equal(U.opensslLine(eol, '9.9.9'), null);
    assert.equal(U.monthsBefore('2027-05-01', 3), '2027-02-01');
});

// --- update_versions.js -------------------------------------------------------------------------

const decide = opts => V.decide({ pkg: { version: '2.1.4+0' }, tags: TAGS, releases: RELEASES, indexes: INDEXES,
    branch: 'v3.22', ...opts });

test('the newest package all architectures offer', () => {
    assert.deepEqual(V.available(INDEXES), { musl: '1.2.5-r13', libssl3: '3.5.10-r0', libcrypto3: '3.5.10-r0', cjson: '1.7.19-r0' });
    const lagging = [withVersion(INDEXES[0], 'libcrypto3', '3.5.9-r0'), INDEXES[1], INDEXES[2]];
    assert.equal(V.available(lagging).libcrypto3, '3.5.9-r0', 'one architecture behind: the older version counts');
    const missing = [INDEXES[0].replace(/\nP:cjson\n/, '\nP:cjson-gone\n'), INDEXES[1], INDEXES[2]];
    assert.equal(V.available(missing).cjson, undefined);
    assert.deepEqual(V.available([]), {});
});

test('OpenSSL 3.5.9 shipped, 3.5.10 in the index: a package update, reported but not applied without --packages', () => {
    const r = decide({});
    assert.equal(r.updates, false);
    assert.equal(r.packages, true);
    assert.deepEqual(r.packageUpdates, [{ name: 'libssl3', label: 'OpenSSL', from: '3.5.9', to: '3.5.10' }],
        'one line for libssl3 and libcrypto3; musl 1.2.5 recorded without revision is not an update');
    assert.equal(V.updatesText(r.packageUpdates), 'OpenSSL 3.5.9 → 3.5.10');
    const plain = decide({ apply: true });
    assert.equal(plain.version.to, '2.1.4+0', '--apply alone does not release for packages');
    assert.equal(plain.summary, null);
});

test('--apply --packages: the next addon build, the summary names the package', () => {
    const r = decide({ apply: true, withPackages: true });
    assert.equal(r.version.to, '2.1.4+1');
    assert.match(r.summary, /Automatisches Release 2\.1\.4\+1/);
    assert.match(r.summary, /Alpine Linux v3\.22 neuere Versionen/);
    assert.match(r.summary, /\*\*OpenSSL 3\.5\.9 → 3\.5\.10\*\*/);
    assert.match(r.summary, /Mosquitto ist unverändert bei \*\*2\.1\.4\*\*/);
    assert.match(r.summary, /TLS mit Zertifikatsprüfung/);
});

test('a release that shipped the current packages: nothing to do, also with --packages', () => {
    const releases = [{ tag_name: '2.1.4+1', body: body(CURRENT) }];
    const r = decide({ pkg: { version: '2.1.4+1' }, releases, apply: true, withPackages: true });
    assert.equal(r.packages, false);
    assert.equal(r.summary, null);
    assert.deepEqual(r.notes, []);
    const musl = decide({ pkg: { version: '2.1.4+1' }, releases: [{ tag_name: '2.1.4+1', body: body({ ...CURRENT, musl: '1.2.5-r10' }) }] });
    assert.deepEqual(musl.packageUpdates.map(u => [u.label, u.from, u.to]), [['musl', '1.2.5-r10', '1.2.5-r13']],
        'a recorded revision behind the index is an update');
});

test('no release for the package.json version (bumped by hand): packages not compared', () => {
    const r = decide({ pkg: { version: '2.1.4+5' }, apply: true, withPackages: true });
    assert.equal(r.packages, false);
    assert.equal(r.summary, null);
    assert.match(r.notes[0], /no release 2\.1\.4\+5 yet/);
});

test('a new Mosquitto: <new>+0, the summary names the package updates too; a major is not applied', () => {
    const tags = [{ name: 'v2.1.5' }, ...TAGS];
    const r = decide({ tags, apply: true, withPackages: true });
    assert.equal(r.version.to, '2.1.5+0');
    assert.match(r.summary, /\*\*2\.1\.4 → 2\.1\.5\*\*/);
    assert.match(r.summary, /auch die mitgelieferten Bibliotheken aktualisiert: \*\*OpenSSL 3\.5\.9 → 3\.5\.10\*\*/);
    const major = decide({ tags: [{ name: 'v3.0.0' }, { name: 'v3.0.0rc1' }, ...TAGS], apply: true });
    assert.equal(major.major, true);
    assert.equal(major.latest, '3.0.0');
    assert.equal(major.version.to, '2.1.4+0');
    assert.throws(() => decide({ tags: [{ name: 'v2.1.0rc1' }] }), /no release tags/);
});

test('--bump (a forced run): the next build; with packages only named when --packages is given', () => {
    const r = decide({ apply: true, bump: true });
    assert.equal(r.version.to, '2.1.4+1');
    assert.match(r.summary, /manuell ausgelöster Lauf/);
    const both = decide({ apply: true, bump: true, withPackages: true });
    assert.match(both.summary, /OpenSSL 3\.5\.9 → 3\.5\.10/);
});

test('verify: the build must ship at least the packages the check found', () => {
    const versions = 'export VERSION_ADDON=2.1.4+1\nexport PKG_CJSON=1.7.19-r0\nexport PKG_LIBCRYPTO3=3.5.10-r0\n'
        + 'export PKG_LIBSSL3=3.5.10-r0\nexport PKG_MUSL=1.2.5-r13\n';
    const expected = V.available(INDEXES);
    assert.deepEqual(V.verify(versions, expected), []);
    assert.deepEqual(V.verify(versions.replace('PKG_LIBSSL3=3.5.10-r0', 'PKG_LIBSSL3=3.5.9-r0'), expected),
        ['libssl3: the build shipped 3.5.9-r0, the index has 3.5.10-r0']);
    assert.deepEqual(V.verify(versions.replace(/^export PKG_CJSON.*\n/m, ''), expected), ["cjson: not in the build's versions file"]);
    assert.deepEqual(V.verify(versions, {}), []);
});

test('update_versions.js --verify as the workflow calls it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-'));
    const file = path.join(dir, 'versions');
    fs.writeFileSync(file, 'export PKG_LIBCRYPTO3=3.5.9-r0\n');
    const run = expected => spawnSync(process.execPath, [path.join(__dirname, '..', 'update_versions.js'), '--verify', file],
        { encoding: 'utf8', env: { ...process.env, EXPECTED_PACKAGES: JSON.stringify(expected) } });
    const bad = run({ libcrypto3: '3.5.10-r0' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /::error::libcrypto3: the build shipped 3\.5\.9-r0, the index has 3\.5\.10-r0/);
    assert.equal(run({ libcrypto3: '3.5.9-r0' }).status, 0);
});

// --- upstream_versions.js -----------------------------------------------------------------------

async function report(changes, today = '2026-12-08') {
    const dir = fixtures(changes);
    const site = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
    const summary = path.join(site, 'summary.md');
    const lines = [];
    const code = await P.main(['--fixtures', dir, '--site', site, '--today', today, '--summary', summary], l => lines.push(l));
    const read = f => fs.readFileSync(path.join(site, f), 'utf8');
    return { code, out: lines.join('\n'), de: read('index.html'), en: read('en.html'), badge: JSON.parse(read('badge.json')), summary: read('summary.md') };
}

test('report: the latest release (2.1.4+0, OpenSSL 3.5.9) against Alpine v3.22 with 3.5.10', async () => {
    const r = await report({});
    assert.equal(r.code, 0, 'findings are not an error');
    assert.deepEqual(r.badge, { schemaVersion: 1, label: 'upstream versions', message: 'updates available', color: 'yellow' });
    assert.match(r.out, /^OpenSSL\s+3\.5\.9\s+3\.5\.10-r0 \(Alpine v3\.22\)\s+2030-04-08 \(LTS\)\s+update due$/m);
    assert.match(r.out, /^Mosquitto\s+2\.1\.4\s+2\.1\.4\s+up to date$/m);
    assert.match(r.out, /^Alpine Linux\s+3\.22\.8 \(v3\.22\)\s+3\.22\.8\s+2027-05-01\s+up to date$/m);
    assert.match(r.out, /^musl\s+1\.2\.5\s+1\.2\.5-r13 \(Alpine v3\.22\)\s+with Alpine v3\.22\s+up to date$/m);
    assert.match(r.out, /^::warning::OpenSSL: OpenSSL 3\.5\.9 → 3\.5\.10 in Alpine v3\.22: a package release is due$/m);
    assert.match(r.out, /candidate for the switch: v3\.25 \(supported until 2028-11-01\) ships OpenSSL 3\.5\.10-r0, an LTS line/);
    assert.match(r.de, /<html lang="de">/);
    assert.match(r.de, /Upstream-Versionen/);
    assert.match(r.de, /ein Paket-Release ist fällig/);
    assert.match(r.de, /neuestes Release <a href="https:\/\/github.com\/homematic-community\/ccu-addon-mosquitto\/releases\/tag\/2\.1\.4%2B0">2\.1\.4\+0<\/a>/);
    assert.match(r.en, /<html lang="en">/);
    assert.match(r.en, /a package release is due/);
    assert.match(r.en, /prefers-color-scheme:dark/, 'dark mode');
    assert.match(r.summary, /\| OpenSSL \| 3\.5\.9 \| 3\.5\.10-r0 \(Alpine v3\.22\) \| 2030-04-08 \(LTS\) \| update due \|/);
    assert.match(r.summary, /\*\*1 finding\(s\)\.\*\*/);
});

test('report: a release with the current packages is green; drafts and pre-releases are not the latest', async () => {
    const releases = [{ tag_name: '2.1.4+2', draft: true, body: '' }, { tag_name: '2.1.4+9', prerelease: true, body: '' },
        { tag_name: '2.1.4+1', draft: false, prerelease: false, body: body(CURRENT) }];
    const r = await report({ 'releases.json': releases });
    assert.equal(r.code, 0);
    assert.equal(r.badge.message, 'up to date');
    assert.equal(r.badge.color, 'brightgreen');
    assert.match(r.out, /release 2\.1\.4\+1/);
    assert.match(r.out, /all current/);
    assert.doesNotMatch(r.out, /::warning::/);
});

test('report: a new Mosquitto is a finding, a new major and a newer Alpine point release are notes', async () => {
    const releases = [{ tag_name: '2.1.4+1', body: body({ ...CURRENT, alpine: '3.22.7' }) }];
    const tags = [{ name: 'v3.0.0' }, { name: 'v2.1.5' }, ...TAGS];
    const r = await report({ 'releases.json': releases, 'mosquitto-tags.json': tags });
    assert.match(r.out, /::warning::Mosquitto: Mosquitto 2\.1\.5 is released; the daily auto-release builds it/);
    assert.match(r.out, /note - Mosquitto: Mosquitto 3\.0\.0 is a new major version/);
    assert.match(r.out, /note - Alpine Linux: Alpine 3\.22\.8 is out/);
    assert.equal((r.out.match(/::warning::/g) || []).length, 1);
});

test('report: Alpine v3.22 three months before its end is a finding, past it as well; the OpenSSL LTS end too', async () => {
    const releases = [{ tag_name: '2.1.4+1', body: body(CURRENT) }];
    const before = await report({ 'releases.json': releases }, '2027-01-31');
    assert.equal(before.badge.color, 'brightgreen', 'the day before the window');
    const warn = await report({ 'releases.json': releases }, '2027-02-01');
    assert.match(warn.out, /::warning::Alpine Linux: Alpine v3\.22 ends on 2027-05-01: plan the switch to a newer branch/);
    assert.match(warn.de, /den Wechsel auf einen neueren Zweig planen/);
    assert.equal(warn.badge.color, 'yellow');
    const past = await report({ 'releases.json': releases }, '2027-05-01');
    assert.match(past.out, /::warning::Alpine Linux: Alpine v3\.22 ended on 2027-05-01: switch to a supported branch/);
    const lts = await report({ 'releases.json': releases }, '2029-10-08');
    assert.match(lts.out, /::warning::OpenSSL: OpenSSL 3\.5 ends on 2030-04-08: the Alpine branch must move to the next LTS/);
});

test('report: no newer branch with an OpenSSL LTS - a note, a finding inside the warning window', async () => {
    const releases = [{ tag_name: '2.1.4+1', body: body(CURRENT) }];
    const no = {};
    for (const b of ['v3.23', 'v3.24', 'v3.25']) {
        no[`apkindex-${b}-x86_64.txt`] = withVersion(withVersion(readFix(`apkindex-${b}-x86_64.txt`), 'libcrypto3', '4.1.1-r0'), 'libssl3', '4.1.1-r0');
    }
    const r = await report({ 'releases.json': releases, ...no });
    assert.match(r.out, /note - Alpine Linux: no newer supported branch ships an OpenSSL LTS line \(v3\.25: 4\.1\.1-r0, v3\.24: 4\.1\.1-r0, v3\.23: 4\.1\.1-r0\)/);
    assert.equal(r.badge.color, 'brightgreen');
    const w = await report({ 'releases.json': releases, ...no }, '2027-03-01');
    assert.match(w.out, /::warning::Alpine Linux: no newer supported branch ships an OpenSSL LTS line/);
});

test('report: upstream OpenSSL ahead of Alpine is a note; a package revision behind the index a finding', async () => {
    const releases = [{ tag_name: '2.1.4+1', body: body({ ...CURRENT, musl: '1.2.5-r10' }) }];
    const eol = json('openssl-eol.json');
    eol.result.releases.find(x => x.name === '3.5').latest.name = '3.5.11';
    const r = await report({ 'releases.json': releases, 'openssl-eol.json': eol });
    assert.match(r.out, /note - OpenSSL: OpenSSL 3\.5\.11 is released upstream, Alpine v3\.22 has not packaged it yet/);
    assert.match(r.out, /::warning::musl: musl 1\.2\.5-r10 → 1\.2\.5-r13 in Alpine v3\.22: a package release is due/);
});

test('report: upstream unreadable - exit 3, "check failed", a grey badge, never green', async () => {
    const r = await report({ 'apkindex-v3.22-armv7.txt': null });
    assert.equal(r.code, 3);
    assert.deepEqual(r.badge, { schemaVersion: 1, label: 'upstream versions', message: 'check failed', color: 'lightgrey' });
    assert.match(r.out, /^::error::upstream unreachable or not parseable - nothing was checked: fixture apkindex-v3\.22-armv7\.txt missing$/m);
    assert.match(r.de, /Prüfung fehlgeschlagen/);
    assert.match(r.en, /Check failed/);
    assert.match(r.summary, /\*\*Check failed:\*\*/);
    const noAlpine = await report({ 'releases.json': [{ tag_name: '2.1.4+1', body: 'nothing recorded' }] });
    assert.equal(noAlpine.code, 3);
    assert.match(noAlpine.out, /records no Alpine version/);
    const garbage = await report({ 'alpine-releases.json': '<html>' });
    assert.equal(garbage.code, 3);
    assert.match(garbage.out, /alpine-releases\.json: not JSON/);
});

test('report: the page escapes what it shows', () => {
    const html = P.page('en', { release: '1+<x>', rows: [] }, null, 'now', 'https://example.invalid/?a="b"');
    assert.match(html, /1\+&lt;x&gt;/);
    assert.match(html, /href="https:\/\/example\.invalid\/\?a=&quot;b&quot;"/);
});
