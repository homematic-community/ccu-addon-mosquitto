// The daily release check of the auto-release workflow, and by hand: is there a newer Mosquitto
// than the pinned one, or newer Alpine packages (musl, OpenSSL, cJSON) than the ones the release of
// the pinned version shipped? On request it applies the bump.
//
//   node update_versions.js            report only
//   node update_versions.js --apply    a new Mosquitto: package.json becomes <newest>+0; with
//                                      --packages and newer packages: <same>+<n+1>; with --bump:
//                                      <same>+<n+1> anyway. Writes RELEASE_SUMMARY.md for the
//                                      release body.
//   node update_versions.js --verify <versions file>
//                                      after the build: the packages the build shipped are at least
//                                      the ones the check found (EXPECTED_PACKAGES, JSON); a build
//                                      that did not pick them up must not be released, or the next
//                                      run would release again
//   node update_versions.js --json     print a JSON result
//
// With GITHUB_OUTPUT set it writes updates, major, version, current, latest, packages,
// package_summary, expected_packages and summary.
//
// Mosquitto: the tags of eclipse-mosquitto/mosquitto (vX.Y.Z, release candidates ignored). A major
// switch is never applied automatically - the configuration UI's model has to be checked first.
//
// Packages: the newest musl, libssl3, libcrypto3 and cjson of the Alpine branch build_addon.sh pins
// (ALPINE_TAG), from the branch's APKINDEX of all three architectures - a version counts as
// available when every architecture has it. Compared with the "packages:" line (or the Versions
// table) of the release tagged like package.json's version. No such release (a version bumped by
// hand and not released yet): no package update is reported.

const fs = require('fs');
const {
    ARCHES, PACKAGES, PACKAGE_NAMES, Upstream, parseApkindex, compareApk, isNewer, changeText,
    shippedVersions, releaseOf, pinnedAlpine, alpineBranch,
} = require('./upstream');

const ROOT = __dirname;
const PACKAGE = `${ROOT}/package.json`;

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, '  ') + '\n');
}

// "2.1.2+3" -> { mosquitto: "2.1.2", build: 3 }
function splitVersion(version) {
    const m = /^(\d+\.\d+\.\d+)\+(\d+)$/.exec(version);
    if (!m) {
        throw new Error(`addon version "${version}" is not <x.y.z>+<n>`);
    }
    return { mosquitto: m[1], build: Number(m[2]) };
}

function parse(version) {
    return version.split('.').map(Number);
}

function compare(a, b) {
    const pa = parse(a);
    const pb = parse(b);
    return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
}

// release versions from the tag list, oldest first
function mosquittoReleases(tags) {
    return tags
        .map(t => t.name)
        .filter(name => /^v\d+\.\d+\.\d+$/.test(name))
        .map(name => name.slice(1))
        .sort(compare);
}

// the newest version of each package that all architectures offer: { name: version }
function available(indexes) {
    const out = {};
    for (const name of PACKAGES) {
        const versions = indexes.map(text => parseApkindex(text, [name])[name]);
        if (versions.length === 0 || versions.some(v => !v)) {
            continue;                     // missing on one architecture: nothing to compare
        }
        out[name] = versions.reduce((min, v) => (compareApk(v, min) < 0 ? v : min));
    }
    return out;
}

// The packages that are newer than the shipped ones: [{ name, label, from, to }], one line per
// label (libssl3 and libcrypto3 are both "OpenSSL" and come from the same source package).
function packageUpdates(shipped, avail) {
    const out = [];
    for (const name of PACKAGES) {
        if (!isNewer(avail[name], shipped[name])) continue;
        const label = PACKAGE_NAMES[name];
        if (out.some(u => u.label === label)) continue;
        const [from, to] = changeText(shipped[name], avail[name]);
        out.push({ name, label, from, to });
    }
    return out;
}

// "OpenSSL 3.5.9 → 3.5.10, musl 1.2.5-r10 → 1.2.5-r13" (the arrow in the release body; "->" in outputs)
function updatesText(updates, arrow = '→') {
    return updates.map(u => `${u.label} ${u.from} ${arrow} ${u.to}`).join(', ');
}

// the part of the release body that says this release was made by the workflow
function summary({ from, to, version, packages, branch }) {
    let what;
    if (from !== to) {
        what = `eine neue Mosquitto-Version erschienen ist: **${from} → ${to}**.`;
        if (packages.length) {
            what += `\nDabei wurden auch die mitgelieferten Bibliotheken aktualisiert: **${updatesText(packages)}**.`;
        }
    } else if (packages.length) {
        what = `Alpine Linux ${branch} neuere Versionen der mitgelieferten Bibliotheken bereitstellt:\n`
            + `**${updatesText(packages)}**. Mosquitto ist unverändert bei **${to}**.`;
    } else {
        what = `Mosquitto ist unverändert bei **${to}**, das Addon-Paket wurde neu gebaut (manuell ausgelöster Lauf).`;
    }
    return `### 🤖 Automatisches Release ${version}

Dieses Release wurde automatisch von einem GitHub-Workflow erstellt, weil
${what}
Am Addon selbst wurde dabei nichts verändert; der Build für alle drei
Architekturen und die automatischen End-to-End-Tests (Installation, Start,
Pub/Sub, WebSockets, TLS mit Zertifikatsprüfung, Passwortdatei, Update,
Migration; TLS auch auf armv7l und aarch64) sind erfolgreich durchgelaufen.
Änderungen am Addon seit dem letzten Release stehen unten unter „Changes".
Die Änderungen an Mosquitto selbst:
https://github.com/eclipse-mosquitto/mosquitto/blob/v${to}/ChangeLog.txt

`;
}

// What the check decides, from the data alone (the unit tests call this).
//   pkg: package.json, tags: Mosquitto's tags, releases: this repository's releases,
//   indexes: the APKINDEX texts of the pinned branch, one per architecture
function decide({ pkg, tags, releases, indexes, branch, apply = false, bump = false, withPackages = false }) {
    const current = splitVersion(pkg.version);
    const versions = mosquittoReleases(tags);
    if (versions.length === 0) {
        throw new Error('no release tags found');
    }
    const latestAny = versions[versions.length - 1];
    const sameMajor = versions.filter(v => parse(v)[0] === parse(current.mosquitto)[0]);
    const latest = sameMajor.length ? sameMajor[sameMajor.length - 1] : current.mosquitto;
    const major = compare(latestAny, latest) > 0;
    const newer = compare(latest, current.mosquitto) > 0;

    const release = releaseOf(releases, pkg.version);
    const shipped = release ? shippedVersions(release.body) : {};
    const avail = available(indexes);
    const packages = release ? packageUpdates(shipped, avail) : [];
    const notes = [];
    if (!release) {
        notes.push(`no release ${pkg.version} yet: packages not compared`);
    } else {
        for (const name of PACKAGES) {
            if (!shipped[name]) notes.push(`release ${pkg.version} records no ${name} version`);
            if (!avail[name]) notes.push(`${name} not in the ${branch} index of every architecture`);
        }
    }

    const result = {
        updates: newer, major, current: current.mosquitto, latest: major ? latestAny : latest,
        packages: packages.length > 0, packageUpdates: packages, expected: avail, shipped, notes,
        version: { from: pkg.version, to: pkg.version }, summary: null,
    };
    if (apply) {
        if (newer) {
            result.version.to = `${latest}+0`;
        } else if ((withPackages && packages.length) || bump) {
            result.version.to = `${current.mosquitto}+${current.build + 1}`;
        }
        if (result.version.to !== pkg.version) {
            // a forced run (--bump) without --packages names no packages, even when there are some
            const named = newer || withPackages ? packages : [];
            result.summary = summary({
                from: current.mosquitto, to: newer ? latest : current.mosquitto, version: result.version.to,
                packages: named, branch,
            });
        }
    }
    return result;
}

// the build's versions file (export PKG_MUSL=1.2.5-r13 ...) against the expected packages
function verify(versionsText, expected) {
    const built = {};
    for (const m of versionsText.matchAll(/^export PKG_([A-Z0-9_]+)=(\S+)$/gm)) {
        built[m[1].toLowerCase()] = m[2];
    }
    const problems = [];
    for (const [name, version] of Object.entries(expected || {})) {
        if (!built[name]) {
            problems.push(`${name}: not in the build's versions file`);
        } else if (compareApk(built[name], version) < 0) {
            problems.push(`${name}: the build shipped ${built[name]}, the index has ${version}`);
        }
    }
    return problems;
}

async function main(argv) {
    const args = new Set(argv);
    if (args.has('--verify')) {
        const file = argv[argv.indexOf('--verify') + 1];
        const expected = JSON.parse(process.env.EXPECTED_PACKAGES || '{}');
        const problems = verify(fs.readFileSync(file, 'utf8'), expected);
        for (const p of problems) console.error(`::error::${p}`);
        if (problems.length) process.exit(1);
        console.log(`the build ships the expected packages: ${JSON.stringify(expected)}`);
        return;
    }
    const pkg = readJson(PACKAGE);
    const branch = alpineBranch(pinnedAlpine(ROOT));
    const up = new Upstream();
    const [tags, releases, ...indexes] = await Promise.all([
        up.mosquittoTags(), up.releases(), ...Object.values(ARCHES).map(a => up.apkindex(branch, a)),
    ]);
    const apply = args.has('--apply');
    const result = decide({
        pkg, tags, releases, indexes, branch, apply, bump: args.has('--bump'), withPackages: args.has('--packages'),
    });

    console.log(`Mosquitto ${result.current} (addon ${pkg.version}) ${result.updates ? `-> ${result.latest}` : 'up to date'}`
        + (result.major ? ` - NOTE: ${result.latest} is a new major version, not applied automatically` : ''));
    console.log(`Alpine ${branch} packages: ${result.packages ? updatesText(result.packageUpdates, '->') : 'as shipped'}`
        + ` (index ${JSON.stringify(result.expected)})`);
    for (const n of result.notes) console.log(`note: ${n}`);

    if (apply) {
        if (result.summary) {
            pkg.version = result.version.to;
            writeJson(PACKAGE, pkg);
            fs.writeFileSync(`${ROOT}/RELEASE_SUMMARY.md`, result.summary);
            console.log(`addon version ${result.version.from} -> ${result.version.to} (package.json, RELEASE_SUMMARY.md written)`);
        } else {
            console.log('nothing to apply');
        }
    }
    if (args.has('--json')) {
        console.log(JSON.stringify(result));
    }
    if (process.env.GITHUB_OUTPUT) {
        const parts = [];
        if (result.updates) parts.push(`Mosquitto ${result.current} -> ${result.latest}`);
        if (result.packages) parts.push(updatesText(result.packageUpdates, '->'));
        fs.appendFileSync(process.env.GITHUB_OUTPUT, [
            `updates=${result.updates}`, `major=${result.major}`, `version=${result.version.to}`,
            `current=${result.current}`, `latest=${result.latest}`, `packages=${result.packages}`,
            `package_summary=${updatesText(result.packageUpdates, '->')}`,
            `expected_packages=${JSON.stringify(result.expected)}`, `summary=${parts.join(', ')}`, '',
        ].join('\n'));
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(err => {
        console.error(err.message);
        process.exit(1);
    });
}

module.exports = { splitVersion, compare, mosquittoReleases, available, packageUpdates, updatesText, summary, decide, verify };
