// The upstream-versions report: what the latest release ships against what upstream offers, and how
// long it is supported. Run daily (and after every release) by .github/workflows/upstream-versions.yml,
// which publishes the page on GitHub Pages: https://homematic-community.github.io/ccu-addon-mosquitto/
// It only reports: no commit, no release, no issue.
//
// The components, what the release shipped (the "packages:" line or the Versions table of its body),
// upstream, and the rule for "current" (anything else is a finding: an update or a deadline is due):
//   Mosquitto   the tags of eclipse-mosquitto/mosquitto (release candidates ignored). Current: no newer
//               release of our major (the daily auto-release builds it). A new major is a note.
//   Alpine      the branch of the release's Alpine version (v3.22 for 3.22.8) in alpinelinux.org's
//               releases.json: its newest point release (a newer one is a note: what matters are the
//               packages below) and its end of support. A finding from ALPINE_EOL_WARN_MONTHS before it
//               ("plan the switch"); past it, a finding as well. The candidates for the switch: the
//               newer branches still supported, with the OpenSSL their index ships - the newest one
//               whose OpenSSL line is an LTS (endoflife.date) is named in a note; none is a note, and a
//               finding inside the warning window. The switch itself is a manual, reviewed change
//               (ALPINE_TAG in build_addon.sh). A branch build_addon.sh pins other than the release's
//               is a note (the next release moves).
//   musl,       the newest version of the package in the branch's APKINDEX (main) that all three
//   OpenSSL,    architectures offer. Current: not newer than the shipped one (with its package
//   cJSON       revision when the release recorded it). A newer one is a finding: the daily
//               auto-release rebuilds for it when AUTO_RELEASE_PACKAGES is on. OpenSSL also shows its
//               release line's end of support (endoflife.date), a finding from OPENSSL_EOL_WARN_MONTHS
//               before it, and a newer upstream release of the line that Alpine has not packaged yet as
//               a note.
// Node.js and npm are test tools only, nothing of them ships: not listed.
//
// Findings are not an error: ::warning:: lines, the report and a yellow badge, exit code 0. Upstream
// unreachable or not parseable is exit 3 (::error::, the page says "check failed", the badge is grey)
// - never green on a network error.
//
// Usage: node upstream_versions.js [--fixtures DIR] [--site DIR] [--today YYYY-MM-DD] [--summary FILE]
//   --fixtures DIR  read upstream from files (the unit tests): releases.json (this repository's
//                   GitHub releases), mosquitto-tags.json, alpine-releases.json, openssl-eol.json,
//                   apkindex-<branch>-<arch>.txt (the plain APKINDEX)
//   --site DIR      write index.html (German), en.html and badge.json (a shields.io endpoint: green
//                   "up to date", yellow "updates available", grey "check failed")
//   --summary FILE  append the table as Markdown (default: GITHUB_STEP_SUMMARY)

const fs = require('fs');
const path = require('path');
const {
    REPO, ARCHES, PACKAGES, Upstream, parseApkindex, compareApk, compareUpstream, isNewer, changeText,
    shippedVersions, alpineBranch, pinnedAlpine, branchInfo, newerBranches, opensslLine, monthsBefore,
} = require('./upstream');
const { available, mosquittoReleases, compare } = require('./update_versions');

const PAGE = 'https://homematic-community.github.io/ccu-addon-mosquitto/';
const ALPINE_EOL_WARN_MONTHS = 3;
const OPENSSL_EOL_WARN_MONTHS = 6;

class Row {
    constructor(key, en, de, link) {
        Object.assign(this, { key, en, de, link, ours: '', newest: '', newestLink: '', until: ['', ''],
            findings: [], notes: [] });
    }

    due(en, de, link = '') {
        this.findings.push([en, de, link]);
    }

    note(en, de, link = '') {
        this.notes.push([en, de, link]);
    }
}

// the latest release: the newest that is neither a draft nor a pre-release
function latestRelease(releases) {
    const r = (releases || []).find(x => !x.draft && !x.prerelease);
    if (!r) throw new Error('no published release found');
    return r;
}

function checkMosquitto(shipped, tags) {
    const row = new Row('mosquitto', 'Mosquitto', 'Mosquitto', 'https://mosquitto.org/');
    const ours = shipped.mosquitto;
    const versions = mosquittoReleases(tags);
    if (!ours || !versions.length) throw new Error('Mosquitto version unknown');
    const sameMajor = versions.filter(v => v.split('.')[0] === ours.split('.')[0]);
    const newest = sameMajor[sameMajor.length - 1] || ours;
    const newestAny = versions[versions.length - 1];
    row.ours = ours;
    row.newest = newest;
    row.newestLink = `https://github.com/eclipse-mosquitto/mosquitto/releases/tag/v${newest}`;
    if (compare(newest, ours) > 0) {
        row.due(`Mosquitto ${newest} is released; the daily auto-release builds it`,
            `Mosquitto ${newest} ist erschienen; das tägliche Auto-Release baut es`, row.newestLink);
    }
    if (compare(newestAny, newest) > 0) {
        row.note(`Mosquitto ${newestAny} is a new major version: updated by hand only`,
            `Mosquitto ${newestAny} ist eine neue Hauptversion: nur von Hand aktualisiert`);
    }
    return row;
}

// The Alpine row; candidates: [{ branch, eol, openssl, line }] of the newer supported branches
function checkAlpine(shipped, releasesJson, pinned, candidates, today) {
    const row = new Row('alpine', 'Alpine Linux', 'Alpine Linux', 'https://alpinelinux.org/releases/');
    const branch = alpineBranch(shipped.alpine);
    const info = branch && branchInfo(releasesJson, branch);
    if (!info) throw new Error(`Alpine branch of ${shipped.alpine} not in releases.json`);
    row.ours = `${shipped.alpine} (${branch})`;
    const newestPoint = (info.releases || [])
        .map(r => r.version).sort(compareUpstream).pop() || shipped.alpine;
    row.newest = newestPoint;
    if (compareUpstream(newestPoint, shipped.alpine) > 0) {
        row.note(`Alpine ${newestPoint} is out; what matters are the packages below`,
            `Alpine ${newestPoint} ist erschienen; maßgeblich sind die Pakete unten`);
    }
    const eol = info.eol_date;
    row.until = [eol || '', eol || ''];
    const warn = eol ? monthsBefore(eol, ALPINE_EOL_WARN_MONTHS) : null;
    const inWindow = Boolean(eol && today >= warn);
    if (eol && today >= eol) {
        row.due(`Alpine ${branch} ended on ${eol}: switch to a supported branch`,
            `Alpine ${branch} endete am ${eol}: auf einen unterstützten Zweig wechseln`);
    } else if (inWindow) {
        row.due(`Alpine ${branch} ends on ${eol}: plan the switch to a newer branch`,
            `Alpine ${branch} endet am ${eol}: den Wechsel auf einen neueren Zweig planen`);
    }
    const lts = candidates.find(c => c.line && c.line.isLts);
    if (lts) {
        row.note(`candidate for the switch: ${lts.branch} (supported until ${lts.eol}) ships OpenSSL ${lts.openssl}, `
            + `an LTS line (until ${lts.line.eolFrom})`,
        `Kandidat für den Wechsel: ${lts.branch} (Support bis ${lts.eol}) bringt OpenSSL ${lts.openssl} mit, `
            + `eine LTS-Linie (bis ${lts.line.eolFrom})`);
    } else if (candidates.length) {
        const en = `no newer supported branch ships an OpenSSL LTS line (${candidates.map(c => `${c.branch}: ${c.openssl || '?'}`).join(', ')})`;
        const de = `kein neuerer unterstützter Zweig bringt eine OpenSSL-LTS-Linie mit (${candidates.map(c => `${c.branch}: ${c.openssl || '?'}`).join(', ')})`;
        if (inWindow) row.due(en, de); else row.note(en, de);
    } else if (inWindow) {
        row.due('no newer supported Alpine branch to switch to', 'kein neuerer unterstützter Alpine-Zweig für den Wechsel');
    }
    const pinnedBranch = alpineBranch(pinned);
    if (pinnedBranch && pinnedBranch !== branch) {
        row.note(`the next build uses ${pinnedBranch} (build_addon.sh)`, `der nächste Build verwendet ${pinnedBranch} (build_addon.sh)`);
    }
    return row;
}

const PACKAGE_ROWS = [
    { key: 'musl', names: ['musl'], label: 'musl', link: 'https://musl.libc.org/' },
    { key: 'openssl', names: ['libcrypto3', 'libssl3'], label: 'OpenSSL', link: 'https://openssl-library.org/' },
    { key: 'cjson', names: ['cjson'], label: 'cJSON', link: 'https://github.com/DaveGamble/cJSON' },
];

function checkPackage(spec, shipped, avail, branch, eolJson, today) {
    const row = new Row(spec.key, spec.label, spec.label, spec.link);
    const name = spec.names[0];
    const ours = shipped[name];
    if (!ours) throw new Error(`the latest release records no ${name} version`);
    if (!avail[name]) throw new Error(`${name} not in the ${branch} index of every architecture`);
    row.ours = ours;
    row.newest = [`${avail[name]} (Alpine ${branch})`, `${avail[name]} (Alpine ${branch})`];
    row.newestLink = `https://pkgs.alpinelinux.org/packages?name=${name}&branch=${branch.slice(1)}-stable`;
    if (spec.names.some(n => isNewer(avail[n], shipped[n]))) {
        const [from, to] = changeText(ours, avail[name]);
        row.due(`${spec.label} ${from} → ${to} in Alpine ${branch}: a package release is due`,
            `${spec.label} ${from} → ${to} in Alpine ${branch}: ein Paket-Release ist fällig`);
    }
    if (spec.key === 'openssl') {
        const line = opensslLine(eolJson, ours);
        if (!line) {
            row.note(`OpenSSL line of ${ours} unknown to endoflife.date`, `OpenSSL-Linie von ${ours} bei endoflife.date unbekannt`);
        } else {
            const lts = line.isLts ? ' (LTS)' : '';
            row.until = [`${line.eolFrom}${lts}`, `${line.eolFrom}${lts}`];
            if (today >= line.eolFrom) {
                row.due(`OpenSSL ${line.name} ended on ${line.eolFrom}`, `OpenSSL ${line.name} endete am ${line.eolFrom}`);
            } else if (today >= monthsBefore(line.eolFrom, OPENSSL_EOL_WARN_MONTHS)) {
                row.due(`OpenSSL ${line.name} ends on ${line.eolFrom}: the Alpine branch must move to the next LTS`,
                    `OpenSSL ${line.name} endet am ${line.eolFrom}: der Alpine-Zweig muss auf die nächste LTS wechseln`);
            }
            const upstream = line.latest && line.latest.name;
            if (upstream && compareUpstream(upstream, avail[name]) > 0) {
                row.note(`OpenSSL ${upstream} is released upstream, Alpine ${branch} has not packaged it yet`,
                    `OpenSSL ${upstream} ist upstream erschienen, Alpine ${branch} hat es noch nicht paketiert`,
                    line.latest.link || '');
            }
        }
    } else {
        row.until = [`with Alpine ${branch}`, `mit Alpine ${branch}`];
    }
    return row;
}

// everything the report needs, fetched; then the rows
async function check(up, root, today) {
    const [releases, tags, alpine, eolJson] = await Promise.all([
        up.releases(), up.mosquittoTags(), up.alpineReleases(), up.opensslEol(),
    ]);
    const release = latestRelease(releases);
    const shipped = shippedVersions(release.body);
    if (!shipped.mosquitto) shipped.mosquitto = release.tag_name.split('+')[0];
    const branch = alpineBranch(shipped.alpine);
    if (!branch) throw new Error(`release ${release.tag_name} records no Alpine version`);
    const indexes = await Promise.all(Object.values(ARCHES).map(a => up.apkindex(branch, a)));
    const avail = available(indexes);
    const candidates = [];
    for (const b of newerBranches(alpine, branch, today)) {
        const openssl = parseApkindex(await up.apkindex(b.rel_branch, 'x86_64'), ['libcrypto3']).libcrypto3 || '';
        candidates.push({ branch: b.rel_branch, eol: b.eol_date, openssl, line: openssl ? opensslLine(eolJson, openssl) : null });
    }
    const rows = [
        checkMosquitto(shipped, tags),
        checkAlpine(shipped, alpine, pinnedAlpine(root), candidates, today),
        ...PACKAGE_ROWS.map(spec => checkPackage(spec, shipped, avail, branch, eolJson, today)),
    ];
    return { release: release.tag_name, rows };
}

// --- output -------------------------------------------------------------------------------------

const CSS = `
:root{--bg:#fff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--ok:#1a7f37;--due:#9a6700;--err:#cf222e;--head:#f6f8fa}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--ok:#3fb950;
--due:#d29922;--err:#f85149;--head:#151b23}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 16px}
main{max-width:960px;margin:0 auto}h1{font-size:1.5em;margin:0 0 4px}p{color:var(--muted);margin:4px 0 16px}
a{color:inherit}.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%}
th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{background:var(--head)}
.ok{color:var(--ok);font-weight:600}.due{color:var(--due);font-weight:600}.err{color:var(--err);font-weight:600}
ul{margin:4px 0 0;padding-left:18px}.note{color:var(--muted)}
`;

const TEXT = {
    en: {
        title: 'ccu-addon-mosquitto: upstream versions', comp: 'Component', release: 'latest release',
        newest: 'newest upstream', until: 'supported until', status: 'Status', ok: 'up to date',
        due: 'update due', checked: 'Checked', run: 'workflow run', lang: ['Deutsch', 'index.html'],
        failed: 'Check failed',
        intro: 'Daily comparison of what the latest release of the Mosquitto addon ships with what upstream offers: '
            + 'Mosquitto itself, and musl, OpenSSL and cJSON from the Alpine Linux branch the addon is built with. '
            + 'A newer package of that branch is built into a new addon release; the end of the branch\'s support '
            + 'is announced three months ahead. The rules are in upstream_versions.js.',
    },
    de: {
        title: 'ccu-addon-mosquitto: Upstream-Versionen', comp: 'Komponente', release: 'neuestes Release',
        newest: 'neueste upstream', until: 'Support bis', status: 'Status', ok: 'aktuell',
        due: 'Update fällig', checked: 'Geprüft', run: 'Workflow-Lauf', lang: ['English', 'en.html'],
        failed: 'Prüfung fehlgeschlagen',
        intro: 'Täglicher Vergleich dessen, was das neueste Release des Mosquitto-Addons mitbringt, mit dem, was '
            + 'upstream verfügbar ist: Mosquitto selbst sowie musl, OpenSSL und cJSON aus dem Alpine-Linux-Zweig, '
            + 'mit dem das Addon gebaut wird. Ein neueres Paket dieses Zweigs wird in ein neues Addon-Release gebaut; '
            + 'das Support-Ende des Zweigs wird drei Monate vorher angekündigt. Die Regeln stehen in upstream_versions.js.',
    },
};

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const loc = (x, li) => (Array.isArray(x) ? x[li] : x);

function item(f, li, cls = '') {
    const c = cls ? ` class="${cls}"` : '';
    return f[2] ? `<li${c}><a href="${esc(f[2])}">${esc(f[li])}</a></li>` : `<li${c}>${esc(f[li])}</li>`;
}

function page(lang, report, error, when, runUrl) {
    const t = TEXT[lang];
    const li = lang === 'en' ? 0 : 1;
    const out = [`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">`
        + '<meta name="viewport" content="width=device-width,initial-scale=1">'
        + `<title>${esc(t.title)}</title><style>${CSS}</style></head><body><main>`,
    `<h1>${esc(t.title)}</h1>`,
    `<p>${esc(t.intro)}</p>`,
    `<p>${esc(t.checked)}: ${esc(when)}`
        + (runUrl ? ` · <a href="${esc(runUrl)}">${esc(t.run)}</a>` : '')
        + ` · <a href="${t.lang[1]}">${t.lang[0]}</a></p>`];
    if (error) {
        out.push(`<p class="err">${esc(t.failed)}: ${esc(error)}</p>`);
    } else {
        const head = `${t.release} <a href="https://github.com/${REPO}/releases/tag/${encodeURIComponent(report.release)}">${esc(report.release)}</a>`;
        out.push(`<div class="wrap"><table><tr><th>${esc(t.comp)}</th><th>${head}</th><th>${esc(t.newest)}</th>`
            + `<th>${esc(t.until)}</th><th>${esc(t.status)}</th></tr>`);
        for (const r of report.rows) {
            const st = r.findings.length ? `<span class="due">${esc(t.due)}</span>` : `<span class="ok">${esc(t.ok)}</span>`;
            const items = [...r.findings.map(f => item(f, li)), ...r.notes.map(n => item(n, li, 'note'))];
            const newest = r.newestLink ? `<a href="${esc(r.newestLink)}">${esc(loc(r.newest, li))}</a>` : esc(loc(r.newest, li));
            out.push(`<tr><td><a href="${esc(r.link)}">${esc(lang === 'en' ? r.en : r.de)}</a></td><td>${esc(loc(r.ours, li))}</td>`
                + `<td>${newest}</td><td>${esc(r.until[li])}</td><td>${st}`
                + (items.length ? `<ul>${items.join('')}</ul>` : '') + '</td></tr>');
        }
        out.push('</table></div>');
    }
    out.push('</main></body></html>\n');
    return out.join('\n');
}

function writeSite(dir, report, error) {
    fs.mkdirSync(dir, { recursive: true });
    const when = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    let runUrl = null;
    if (process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY) {
        runUrl = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    }
    fs.writeFileSync(path.join(dir, 'index.html'), page('de', report, error, when, runUrl));
    fs.writeFileSync(path.join(dir, 'en.html'), page('en', report, error, when, runUrl));
    let badge;
    if (error) badge = ['check failed', 'lightgrey'];
    else if (report.rows.some(r => r.findings.length)) badge = ['updates available', 'yellow'];
    else badge = ['up to date', 'brightgreen'];
    fs.writeFileSync(path.join(dir, 'badge.json'),
        JSON.stringify({ schemaVersion: 1, label: 'upstream versions', message: badge[0], color: badge[1] }) + '\n');
}

function parseArgs(argv) {
    const a = { fixtures: null, site: null, today: null, summary: process.env.GITHUB_STEP_SUMMARY || null, root: __dirname };
    for (let i = 0; i < argv.length; i++) {
        const k = argv[i];
        if (['--fixtures', '--site', '--today', '--summary', '--root'].includes(k)) {
            a[k.slice(2)] = argv[++i];
        } else {
            throw new Error(`unknown argument ${k}`);
        }
    }
    return a;
}

// returns the exit code; log: where the lines go (the tests collect them)
async function main(argv, log = console.log) {
    const a = parseArgs(argv);
    const today = a.today || new Date().toISOString().slice(0, 10);
    const up = new Upstream(a.fixtures);
    let report = null;
    let error = null;
    try {
        report = await check(up, a.root, today);
    } catch (err) {
        error = `upstream unreachable or not parseable - nothing was checked: ${err.message}`;
    }
    if (a.site) writeSite(a.site, report, error);
    if (error) {
        log(`::error::${error}`);
        if (a.summary) fs.appendFileSync(a.summary, `## Upstream versions\n\n**Check failed:** ${error}\n`);
        return 3;
    }
    const head = ['component', `release ${report.release}`, 'newest upstream', 'supported until', 'status'];
    const tab = report.rows.map(r => [r.en, loc(r.ours, 0), loc(r.newest, 0), r.until[0], r.findings.length ? 'update due' : 'up to date']);
    const w = head.map((_, i) => Math.max(...[head, ...tab].map(x => x[i].length)));
    for (const x of [head, ...tab]) log(x.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd());
    for (const r of report.rows) for (const n of r.notes) log(`note - ${r.en}: ${n[0]}`);
    const due = report.rows.flatMap(r => r.findings.map(f => `${r.en}: ${f[0]}`));
    for (const d of due) log(`::warning::${d}`);
    if (a.summary) {
        fs.appendFileSync(a.summary, `## Upstream versions\n\n| ${head.join(' | ')} |\n|${' --- |'.repeat(head.length)}\n`
            + tab.map(x => `| ${x.join(' | ')} |\n`).join('')
            + `\n${due.length ? `**${due.length} finding(s).**\n${due.map(d => `- ${d}\n`).join('')}` : '**All current.**\n'}`
            + `\nReport: ${PAGE}\n`);
    }
    log(due.length ? `\n${due.length} finding(s)` : '\nall current');
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(code => process.exit(code), err => {
        console.error(`::error::the check itself failed: ${err.stack || err}`);
        process.exit(4);
    });
}

module.exports = { main, check, checkMosquitto, checkAlpine, checkPackage, latestRelease, page };
