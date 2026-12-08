// Shared by update_versions.js (the daily release check) and upstream_versions.js (the report page):
// where the upstream data comes from, how it is read, and how versions compare.
//
//   - Alpine's package index (APKINDEX.tar.gz of a branch's main repository, one per architecture):
//     the newest musl, libssl3/libcrypto3 and cjson the pinned Alpine branch offers;
//   - alpinelinux.org/releases.json: the branches, their point releases and end of support;
//   - endoflife.date: OpenSSL's release lines, which are LTS, and their end of support;
//   - GitHub: Mosquitto's tags, this repository's releases (the "Versions" table of a release body
//     says what that release shipped).
//
// With a fixtures directory every request reads a file instead (the unit tests): the file names are
// given at each call.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const REPO = 'homematic-community/ccu-addon-mosquitto';
const MOSQUITTO_TAGS = 'https://api.github.com/repos/eclipse-mosquitto/mosquitto/tags?per_page=100';
const RELEASES = `https://api.github.com/repos/${REPO}/releases?per_page=20`;
const ALPINE_RELEASES = 'https://alpinelinux.org/releases.json';
const ALPINE_INDEX = 'https://dl-cdn.alpinelinux.org/alpine/{branch}/main/{arch}/APKINDEX.tar.gz';
const OPENSSL_EOL = 'https://endoflife.date/api/v1/products/openssl/';

// the addon's architectures (uname -m) and Alpine's names for them
const ARCHES = { armv7l: 'armv7', aarch64: 'aarch64', x86_64: 'x86_64' };

// the Alpine packages the addon ships (build_in_container.sh copies their libraries)
const PACKAGES = ['musl', 'libssl3', 'libcrypto3', 'cjson'];
// how they are named for people; libssl3 and libcrypto3 are both OpenSSL
const PACKAGE_NAMES = { musl: 'musl', libssl3: 'OpenSSL', libcrypto3: 'OpenSSL', cjson: 'cJSON' };

class Upstream {
    constructor(fixtures) {
        this.fixtures = fixtures || null;
    }

    fixture(name) {
        const file = path.join(this.fixtures, name);
        if (!fs.existsSync(file)) {
            throw new Error(`fixture ${name} missing`);
        }
        return fs.readFileSync(file);
    }

    async fetch(url) {
        const headers = { 'User-Agent': 'ccu-addon-mosquitto upstream check' };
        if (process.env.GITHUB_TOKEN && url.startsWith('https://api.github.com/')) {
            headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
        }
        let res;
        try {
            res = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
        } catch (err) {
            throw new Error(`${url}: ${err.message}`);
        }
        if (!res.ok) {
            throw new Error(`${url}: ${res.status} ${res.statusText}`);
        }
        return Buffer.from(await res.arrayBuffer());
    }

    async json(url, fixture) {
        const buf = this.fixtures ? this.fixture(fixture) : await this.fetch(url);
        try {
            return JSON.parse(buf.toString('utf8'));
        } catch (err) {
            throw new Error(`${this.fixtures ? fixture : url}: not JSON (${err.message})`);
        }
    }

    // the APKINDEX text of one branch ("v3.22") and Alpine architecture; the fixture is the plain text
    async apkindex(branch, arch) {
        if (this.fixtures) {
            return this.fixture(`apkindex-${branch}-${arch}.txt`).toString('utf8');
        }
        const url = ALPINE_INDEX.replace('{branch}', branch).replace('{arch}', arch);
        return untar(zlib.gunzipSync(await this.fetch(url)), 'APKINDEX', url);
    }

    mosquittoTags() {
        return this.json(MOSQUITTO_TAGS, 'mosquitto-tags.json');
    }

    releases() {
        return this.json(RELEASES, 'releases.json');
    }

    alpineReleases() {
        return this.json(ALPINE_RELEASES, 'alpine-releases.json');
    }

    opensslEol() {
        return this.json(OPENSSL_EOL, 'openssl-eol.json');
    }
}

// one member of a tar archive (APKINDEX.tar.gz is the signature's and the index's gzip streams one
// after the other; gunzip reads both, and the result is one tar stream with three members)
function untar(buf, name, what) {
    let off = 0;
    while (off + 512 <= buf.length) {
        const header = buf.subarray(off, off + 512);
        const member = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
        if (member === '') {
            off += 512;          // a zero block: the end of one archive, the next may follow
            continue;
        }
        const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
        const body = off + 512;
        if (member === name) {
            return buf.subarray(body, body + size).toString('utf8');
        }
        off = body + Math.ceil(size / 512) * 512;
    }
    throw new Error(`${what}: no ${name} in the archive`);
}

// the packages of an APKINDEX: { name: version } for the names asked for
function parseApkindex(text, names = PACKAGES) {
    const want = new Set(names);
    const found = {};
    for (const record of text.split(/\n\n+/)) {
        let name = null;
        let version = null;
        for (const line of record.split('\n')) {
            if (line.startsWith('P:')) name = line.slice(2);
            else if (line.startsWith('V:')) version = line.slice(2);
        }
        if (name && version && want.has(name)) {
            // an index lists a package once; keep the newest if not
            if (!found[name] || compareApk(version, found[name]) > 0) {
                found[name] = version;
            }
        }
    }
    return found;
}

// --- versions -----------------------------------------------------------------------------------

// Alpine's version order, as far as the packages here need it: "1.2.5-r13", "3.5.10-r0",
// "1.7.19_git20240101-r1". The upstream part compares numbers as numbers and letters as text; the
// suffixes _alpha, _beta, _pre, _rc come before the release, _cvs, _svn, _git, _hg, _p after it; then
// the -r<N> package revision. A version without -r compares as -r0.
const SUFFIX_RANK = { alpha: -4, beta: -3, pre: -2, rc: -1, cvs: 1, svn: 2, git: 3, hg: 4, p: 5 };

function splitApk(v) {
    const m = /^(.*?)(?:-r(\d+))?$/.exec(String(v));
    const [main, ...suffixes] = m[1].split('_');
    return {
        upstream: m[1],
        hasRevision: m[2] !== undefined,
        revision: Number(m[2] || 0),
        tokens: main.match(/\d+|[a-z]+/gi) || [],
        suffixes: suffixes.map(s => {
            const sm = /^([a-z]+)(\d*)$/i.exec(s) || [s, s, ''];
            return { rank: SUFFIX_RANK[sm[1]] ?? 0, num: Number(sm[2] || 0) };
        }),
    };
}

function compareTokens(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] === undefined) return -1;
        if (b[i] === undefined) return 1;
        const na = /^\d+$/.test(a[i]);
        const nb = /^\d+$/.test(b[i]);
        if (na && nb) {
            const d = Number(a[i]) - Number(b[i]);
            if (d) return Math.sign(d);
        } else if (na !== nb) {
            return na ? 1 : -1;          // 1.2.5 > 1.2a? numbers rank above letters
        } else if (a[i] !== b[i]) {
            return a[i] < b[i] ? -1 : 1;
        }
    }
    return 0;
}

function compareUpstream(a, b) {
    const pa = splitApk(a);
    const pb = splitApk(b);
    const t = compareTokens(pa.tokens, pb.tokens);
    if (t) return t;
    for (let i = 0; i < Math.max(pa.suffixes.length, pb.suffixes.length); i++) {
        const sa = pa.suffixes[i] || { rank: 0, num: 0 };
        const sb = pb.suffixes[i] || { rank: 0, num: 0 };
        if (sa.rank !== sb.rank) return Math.sign(sa.rank - sb.rank);
        if (sa.num !== sb.num) return Math.sign(sa.num - sb.num);
    }
    return 0;
}

function compareApk(a, b) {
    return compareUpstream(a, b) || Math.sign(splitApk(a).revision - splitApk(b).revision);
}

// Is the available package newer than the shipped one? A shipped version recorded without its
// package revision (the release bodies before the revision was recorded) compares by the upstream
// version only, so an unknown revision never triggers a release.
function isNewer(available, shipped) {
    if (!available || !shipped) return false;
    if (!splitApk(shipped).hasRevision) {
        return compareUpstream(available, shipped) > 0;
    }
    return compareApk(available, shipped) > 0;
}

// "3.5.9" -> "3.5.10" as people read it: the upstream versions, or the full ones when only the
// package revision changed
function changeText(from, to) {
    const a = splitApk(from);
    const b = splitApk(to);
    if (a.upstream !== b.upstream || !a.hasRevision) {
        return [a.upstream, b.upstream];
    }
    return [from, to];
}

// --- what a release shipped ---------------------------------------------------------------------

// The versions a release body records: the hidden "packages:" line build_release_body.sh writes
// (full Alpine versions), else the "Versions" table (upstream versions only, the releases before
// the line existed). { mosquitto, alpine, musl, libssl3, libcrypto3, cjson }, missing keys absent.
function shippedVersions(body) {
    const out = {};
    const text = String(body || '');
    const line = /<!--\s*packages:([^>]*?)-->/.exec(text);
    if (line) {
        for (const pair of line[1].trim().split(/\s+/)) {
            const [k, v] = pair.split('=');
            if (k && v) out[k] = v;
        }
    }
    const rows = {
        Mosquitto: ['mosquitto'],
        'Alpine Linux': ['alpine'],
        OpenSSL: ['libssl3', 'libcrypto3'],
        cJSON: ['cjson'],
        musl: ['musl'],
    };
    for (const m of text.matchAll(/^\[([^\]]+)\]\([^)]*\)[^|\n]*\|\s*(\S+)\s*$/gm)) {
        for (const key of rows[m[1]] || []) {
            if (!out[key]) out[key] = m[2];
        }
    }
    return out;
}

// The release a check compares with: the one tagged like the package.json version (the newest
// build, a draft too when the token may see drafts); null when it does not exist yet (a version
// bumped by hand and not released: no package release on top of that).
function releaseOf(releases, version) {
    return (releases || []).find(r => r.tag_name === version) || null;
}

// --- Alpine and OpenSSL support -----------------------------------------------------------------

// "3.22" or "3.22.8" -> "v3.22"
function alpineBranch(version) {
    const m = /^v?(\d+)\.(\d+)/.exec(String(version || ''));
    return m ? `v${m[1]}.${m[2]}` : null;
}

// ALPINE_TAG=${ALPINE_TAG:-3.22} in build_addon.sh: the branch the next build uses
function pinnedAlpine(root = __dirname) {
    const text = fs.readFileSync(path.join(root, 'build_addon.sh'), 'utf8');
    const m = /^ALPINE_TAG=\$\{ALPINE_TAG:-([0-9.]+)\}/m.exec(text);
    if (!m) {
        throw new Error('ALPINE_TAG not found in build_addon.sh');
    }
    return m[1];
}

function branchInfo(releasesJson, branch) {
    return (releasesJson.release_branches || []).find(b => b.rel_branch === branch) || null;
}

// the stable branches newer than the given one that are still supported on that day, newest first
function newerBranches(releasesJson, branch, today) {
    const key = b => b.rel_branch.slice(1).split('.').map(Number);
    const mine = key({ rel_branch: branch });
    return (releasesJson.release_branches || [])
        .filter(b => /^v\d+\.\d+$/.test(b.rel_branch))
        .filter(b => { const k = key(b); return k[0] > mine[0] || (k[0] === mine[0] && k[1] > mine[1]); })
        .filter(b => !b.eol_date || b.eol_date > today)
        .sort((a, b) => { const ka = key(a); const kb = key(b); return (kb[0] - ka[0]) || (kb[1] - ka[1]); });
}

// the OpenSSL release line ("3.5") of a version, and its endoflife.date record
function opensslLine(eolJson, version) {
    const m = /^(\d+)\.(\d+)/.exec(String(version || ''));
    if (!m) return null;
    const releases = (eolJson && eolJson.result && eolJson.result.releases) || [];
    // endoflife.date names 3.x lines "3.5" and the 1.x ones "1.1.1"
    return releases.find(r => r.name === `${m[1]}.${m[2]}`)
        || releases.find(r => String(version).startsWith(`${r.name}.`) || String(version).startsWith(r.name))
        || null;
}

// YYYY-MM-DD minus n months (the warning window before an end of support)
function monthsBefore(date, n) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d.toISOString().slice(0, 10);
}

module.exports = {
    REPO, ARCHES, PACKAGES, PACKAGE_NAMES, Upstream, untar, parseApkindex,
    compareApk, compareUpstream, isNewer, changeText, splitApk,
    shippedVersions, releaseOf, alpineBranch, pinnedAlpine, branchInfo, newerBranches,
    opensslLine, monthsBefore,
};
