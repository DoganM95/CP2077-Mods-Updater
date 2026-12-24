// Keeps Cyberpunk 2077 mods up to date from GitHub releases and local archives.
// Twin of ../go/main.go: same functions in the same order, same log lines. Change both, then run ../test.
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: wait } = require("node:timers/promises");

const env = (name, fallback) => process.env[name] || fallback;
const dir = (name, fallback) => env(name, fallback).replaceAll("\\", "/");
const GAME_DIR = dir("GAME_DIR", "/game");
const STATE_DIR = dir("STATE_DIR", "/state");
const TMP_DIR = dir("TMP_DIR", "/tmp");
const ZIPS_DIR = dir("ZIPS_DIR", "/zips");
const API = env("GITHUB_API_URL", "https://api.github.com");
const SEVEN_ZIP = env("SEVEN_ZIP", "7zz");
const RUN_ONCE = env("RUN_ONCE", "") === "true";
let token = env("GITHUB_TOKEN", "");

const ARCHIVE = /\.(zip|rar|7z|tar\.gz|gz|tgz)$/i;
const SYMBOLS = /[-_.](pdb|symbols?|debug)\b/i; // debug files that match a mod's pattern by accident
const REPO = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9._-]+$/i;
const NEW = ".updater-new";
const OLD = ".updater-old";
const WORK = "cp77-updater-"; // temporary folders, also what a killed run left behind
const ATTEMPTS = 3;
const MINUTE = 60_000;

const stop = new AbortController();
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

// Failures with a known reason. Anything else is reported as "unexpected error (details)"
class Failure extends Error {}
const reason = (err) => (err instanceof Failure ? err.message : `unexpected error (${err.message})`);

// ── Settings ────────────────────────────────────────────────────────────────────────────────────────

/** "Mods\My Folder/" → "Mods/My Folder", "." → "", null when it would leave the game folder */
function subfolder(text) {
    const parts = text.replaceAll("\\", "/").split("/").map((p) => p.trim()).filter((p) => p && p !== ".");
    return parts.includes("..") ? null : parts.join("/");
}

/** Lines of a list setting as [first, second, rest], without comments. The rest is a pattern and may contain commas */
function listLines(text) {
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    return lines.map((line) => {
        const parts = line.split(",");
        return [line, (parts[0] ?? "").trim(), (parts[1] ?? "").trim(), parts.slice(2).join(",").trim()];
    });
}

function pattern(text) {
    try {
        return new RegExp(text, "i");
    } catch {
        return null;
    }
}

/** MODS: "owner/repo,folder,pattern" per line */
function parseMods(text) {
    const mods = [];
    for (const [line, repo, folder, regex] of listLines(text)) {
        const sub = subfolder(folder);
        const fallback = repo === "jac3km4/redscript" ? "redscript.*-windows\\.zip$" : ARCHIVE.source;
        const asset = pattern(regex || fallback);
        if (!REPO.test(repo) || sub === null || !asset) log(`Ignoring invalid MODS line: ${line}`);
        else mods.push({ repo, sub, asset });
    }
    return mods;
}

function pollSeconds() {
    const seconds = Number(env("POLL_INTERVAL", "3600"));
    if (Number.isInteger(seconds) && seconds >= 60) return seconds;
    if (!RUN_ONCE) log("POLL_INTERVAL must be a whole number of at least 60 seconds, using 60");
    return 60;
}

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────────────

/** Runs fn up to 3 times. Known failures are final, network trouble is worth another try */
async function retry(fn) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof Failure || stop.signal.aborted) throw err;
            if (attempt === ATTEMPTS) throw new Failure(`no luck after ${ATTEMPTS} attempts (${err.cause?.message ?? err.message})`);
            await wait(attempt * 1000, undefined, { signal: stop.signal });
        }
    }
}

/** GET with a time limit. Server trouble throws (retried), other bad answers are known failures */
async function get(url, headers, limit) {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(limit)]);
    const res = await fetch(url, { headers: { "User-Agent": "cp2077-mod-updater", ...headers }, signal });
    if (res.ok) return res;
    await res.body?.cancel();
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    if (res.status === 429 || res.headers.get("x-ratelimit-remaining") === "0") {
        throw new Failure("GitHub's request limit is reached: set GITHUB_TOKEN or raise POLL_INTERVAL");
    }
    throw new Failure(`HTTP ${res.status}`);
}

/** GET from GitHub's API, with the token as long as it works */
async function github(address) {
    const url = `${API}/${address}`;
    const accept = { Accept: "application/vnd.github+json" };
    const ask = (used) => retry(async () => (await get(url, used ? { ...accept, Authorization: `Bearer ${used}` } : accept, MINUTE)).json());
    const used = token;
    try {
        return await ask(used);
    } catch (err) {
        if (!used || reason(err) !== "HTTP 401") throw err;
        // An expired token must not stop the updates: public releases work without one
        if (token) log("GITHUB_TOKEN is invalid or expired, continuing without it");
        token = "";
        return ask("");
    }
}

/** The newest release. If it has no file for the pattern, the newest one that has: that is how a pattern pins a version */
async function findRelease(mod) {
    const latest = await github(`repos/${mod.repo}/releases/latest`);
    const fits = (release) => (release.assets ?? []).some((a) => mod.asset.test(a.name));
    if (fits(latest)) return latest;
    const all = await github(`repos/${mod.repo}/releases?per_page=100`);
    const older = all.find((r) => !r.draft && !r.prerelease && fits(r));
    return older ? { ...older, newest: latest.tag_name } : latest;
}

/** The release files to install: those matching the mod's pattern, without debug symbols when there are others */
function pickAssets(mod, release) {
    const all = release.assets ?? [];
    const matching = all.filter((a) => mod.asset.test(a.name));
    const useful = matching.filter((a) => !SYMBOLS.test(a.name));
    const picked = useful.length ? useful : matching;
    if (!picked.length) throw new Failure(`no file of release ${release.tag_name} matches ${mod.asset.source}. Available: ${all.map((a) => a.name).join(", ") || "none"}`);
    const odd = picked.find((a) => !ARCHIVE.test(a.name));
    if (odd) throw new Failure(`${odd.name} is not a supported archive`);
    return picked;
}

/** Streams a release file to disk and checks it against the size and SHA-256 GitHub lists for it */
async function download(asset, target) {
    if (!asset.browser_download_url.startsWith("https://") && !asset.browser_download_url.startsWith(API)) throw new Failure(`${asset.name} has no https address`);
    const save = (url, headers) => retry(async () => {
        const res = await get(url, headers, 15 * MINUTE);
        const hash = createHash("sha256");
        let size = 0;
        const check = new Transform({
            transform(chunk, _encoding, next) {
                size += chunk.length;
                hash.update(chunk);
                next(size > asset.size ? new Error("more data than announced") : null, chunk);
            },
        });
        await pipeline(res.body, check, fs.createWriteStream(target), { signal: stop.signal });
        if (size !== asset.size) throw new Error("incomplete download");
        if (asset.digest?.startsWith("sha256:") && asset.digest !== `sha256:${hash.digest("hex")}`) throw new Failure(`${asset.name} does not match its SHA-256 checksum`);
    });
    try {
        await save(asset.browser_download_url, {}); // no token: it is only for the API
    } catch (err) {
        // Files of a private repository are only there for the API. It forwards to a storage server, which never gets the token
        if (reason(err) !== "HTTP 404" || !token || !asset.url?.startsWith(`${API}/`)) throw err;
        await save(asset.url, { Accept: "application/octet-stream", Authorization: `Bearer ${token}` });
    }
}

// ── Installing ──────────────────────────────────────────────────────────────────────────────────────

const exists = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** Windows locks the exe of a running game, so it can't be opened for writing then */
function assertGameWritable() {
    try {
        fs.closeSync(fs.openSync(path.join(GAME_DIR, "bin/x64/Cyberpunk2077.exe"), "r+"));
    } catch (err) {
        if (err.code !== "ENOENT") throw new Failure("the game is running or its folder is write-protected");
    }
}

function sevenZip(archive, target) {
    const args = ["x", "-y", "-bd", "-bso0", `-o${target}`, "--", archive];
    return new Promise((resolve, reject) => {
        const child = execFile(SEVEN_ZIP, args, { signal: stop.signal, timeout: 15 * MINUTE }, (err) => {
            if (!err) resolve();
            else reject(err.code === "ENOENT" ? err : new Failure(`${path.basename(archive)} can't be unpacked`));
        });
        child.stdin.end(); // a password prompt must fail, not wait
    });
}

async function extract(archive, target) {
    fs.mkdirSync(target);
    await sevenZip(archive, target);
    if (!/\.(tar\.gz|tgz)$/i.test(archive)) return;
    for (const tar of fs.readdirSync(target)) {
        const file = path.join(target, tar);
        const packed = `${target}.tar`;
        fs.renameSync(file, packed);
        await sevenZip(packed, target);
        fs.rmSync(packed);
    }
}

/** Collects what goes where. Links could point anywhere on this machine, so an archive with one is refused */
function planCopy(from, to, plan) {
    for (const name of fs.readdirSync(from).sort()) {
        if (name === "__MACOSX" || (name.startsWith(".") && !name.endsWith(".cet"))) continue;
        const src = path.join(from, name);
        const dest = path.join(to, name);
        const stat = fs.lstatSync(src);
        if (stat.isDirectory()) {
            plan.dirs.push(dest);
            planCopy(src, dest, plan);
        } else if (stat.isFile()) plan.files.set(dest, src);
        else throw new Failure(`the archive contains a link: ${name}`);
    }
}

/**
 * All or nothing: first every file is copied next to its place, then all are swapped in by renaming.
 * If one can't be replaced, the previous files come back.
 */
function commit(plan) {
    const swapped = [];
    try {
        for (const d of plan.dirs) fs.mkdirSync(d, { recursive: true });
        for (const [dest, src] of plan.files) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest + NEW);
        }
        for (const dest of plan.files.keys()) {
            const old = exists(dest);
            if (old?.isDirectory()) throw new Failure(`${path.relative(GAME_DIR, dest).replaceAll("\\", "/")} is a folder in the game`);
            if (old) fs.renameSync(dest, dest + OLD);
            swapped.push({ dest, old });
            fs.renameSync(dest + NEW, dest);
        }
    } catch (err) {
        for (const { dest, old } of swapped.reverse()) {
            if (!old) remove(dest);
            else if (!renamed(dest + OLD, dest)) log(`Can't restore ${dest}: the previous file is ${dest + OLD}`);
        }
        for (const dest of plan.files.keys()) remove(dest + NEW);
        throw err instanceof Failure ? err : new Failure(`can't write to the game folder, is the game running? (${err.message})`);
    }
    for (const { dest } of swapped) remove(dest + OLD);
}

function renamed(from, to) {
    try {
        fs.renameSync(from, to);
        return true;
    } catch {
        return false;
    }
}

/** Best effort: a leftover is harmless and gets replaced by the next install */
function remove(target) {
    try {
        fs.rmSync(target, { recursive: true, force: true });
    } catch {}
}

/** Unpacks archives (in order) and merges them into the game folder in one step */
async function install(sub, work, archives) {
    const plan = { dirs: [], files: new Map() };
    for (const [i, archive] of archives.entries()) {
        const target = path.join(work, `content-${i}`);
        await extract(archive, target);
        planCopy(target, path.join(GAME_DIR, sub), plan);
    }
    if (!plan.files.size) throw new Failure("the archive is empty");
    commit(plan);
    return plan.files.size;
}

// ── State: one file per mod, first line = installed version (all that earlier updater versions wrote) ─

const stateFile = (name) => path.join(STATE_DIR, `${name}.version`);

function readState(name) {
    try {
        return fs.readFileSync(stateFile(name), "utf8").trim();
    } catch (err) {
        if (err.code === "ENOENT") return "";
        throw err;
    }
}

function writeState(name, text) {
    fs.writeFileSync(stateFile(name) + NEW, `${text}\n`);
    fs.renameSync(stateFile(name) + NEW, stateFile(name));
}

/** A record of an earlier updater version holds only the version: complete it instead of installing again */
function upToDate(name, version, details) {
    const state = readState(name);
    const full = `${version}\n${details}`;
    if (state === version) writeState(name, full);
    return state === version || state === full;
}

// ── One round ───────────────────────────────────────────────────────────────────────────────────────

/** Runs job in its own temporary folder, logs a failure and returns whether it worked */
async function attempt(name, job) {
    let work;
    try {
        work = fs.mkdtempSync(path.join(TMP_DIR, WORK));
        await job(work);
        return true;
    } catch (err) {
        if (!stop.signal.aborted) log(`FAILED ${name}: ${reason(err)}`);
        return false;
    } finally {
        if (work) remove(work);
    }
}

async function updateMod(mod, work, checked) {
    const release = await checked;
    const version = release.tag_name.trim().replace(/^v/i, "");
    const assets = pickAssets(mod, release);
    if (release.newest) log(`${mod.repo}: no file of the newest release ${release.newest} matches, using ${release.tag_name}`);
    const name = mod.repo.replace("/", "_");
    const details = [mod.sub, ...assets.map((a) => `${a.name} ${a.digest ?? a.size}`)].join("\n");
    if (upToDate(name, version, details)) return log(`Up to date: ${mod.repo} ${version}`);
    assertGameWritable();
    const archives = [];
    for (const asset of assets) {
        log(`Downloading ${asset.name}`);
        const target = path.join(work, path.basename(asset.name));
        await download(asset, target);
        archives.push(target);
    }
    const count = await install(mod.sub, work, archives);
    writeState(name, `${version}\n${details}`);
    log(`INSTALLED ${mod.repo} ${version} (files: ${count})`);
}

/** Archives in ZIPS_DIR, or only those matching LOCAL_ZIPS ("pattern,folder" per line) */
function localArchives() {
    if (!fs.existsSync(ZIPS_DIR)) return [];
    const names = fs.readdirSync(ZIPS_DIR).sort().filter((n) => ARCHIVE.test(n) && fs.statSync(path.join(ZIPS_DIR, n)).isFile());
    const lines = listLines(env("LOCAL_ZIPS", ""));
    if (!lines.length) return names.map((name) => ({ name, sub: "" }));
    const picked = [];
    for (const [line, regex, folder] of lines) {
        const sub = subfolder(folder);
        const wanted = pattern(regex);
        if (!wanted || sub === null) log(`Ignoring invalid LOCAL_ZIPS line: ${line}`);
        else picked.push(...names.filter((n) => wanted.test(n)).map((name) => ({ name, sub })));
    }
    return picked;
}

async function installLocal({ name, sub }, work) {
    const file = path.join(ZIPS_DIR, name);
    const stat = fs.statSync(file);
    const version = name.replace(ARCHIVE, "").replace(/^v/i, "");
    const details = `${sub}\n${stat.size} ${Math.floor(stat.mtimeMs / 1000)}`;
    if (upToDate(name, version, details)) return log(`Up to date: ${name}`);
    assertGameWritable();
    const count = await install(sub, work, [file]);
    writeState(name, `${version}\n${details}`);
    log(`INSTALLED ${name} (files: ${count})`);
}

async function runRound(mods) {
    // Ask GitHub about all mods at once, then install one after the other in the order of the list
    const checks = mods.map((mod) => findRelease(mod));
    for (const check of checks) check.catch(() => {}); // handled below, when its turn comes
    let ok = true;
    for (const [i, mod] of mods.entries()) {
        if (!(await attempt(mod.repo, (work) => updateMod(mod, work, checks[i])))) ok = false;
        if (stop.signal.aborted) return ok;
    }
    let archives = [];
    try {
        archives = localArchives();
    } catch (err) {
        log(`FAILED ${ZIPS_DIR}: ${reason(err)}`);
        ok = false;
    }
    for (const archive of archives) {
        if (!(await attempt(archive.name, (work) => installLocal(archive, work)))) ok = false;
        if (stop.signal.aborted) return ok;
    }
    return ok;
}

async function main() {
    for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => stop.abort());
    if (!fs.existsSync(GAME_DIR)) {
        log(`The game folder ${GAME_DIR} does not exist. Mount it, e.g. -v "C:\\Games\\Cyberpunk 2077:/game"`);
        return 2;
    }
    for (const folder of [STATE_DIR, TMP_DIR]) {
        try {
            fs.mkdirSync(folder, { recursive: true });
            fs.rmdirSync(fs.mkdtempSync(path.join(folder, WORK)));
        } catch {
            log(`No permission to write to ${folder}. On Linux, run the container as the folder's owner: --user 1000:1000`);
            return 2;
        }
    }
    for (const name of fs.readdirSync(TMP_DIR)) if (name.startsWith(WORK)) remove(path.join(TMP_DIR, name));
    const mods = parseMods(env("MODS", ""));
    const seconds = pollSeconds();
    log(`Started: mods ${mods.length}, GitHub token ${token ? "set" : "not set"}, ${RUN_ONCE ? "one run" : `every ${seconds} s`}`);
    while (true) {
        const ok = await runRound(mods);
        if (stop.signal.aborted) break;
        log(ok ? "Done" : "Done, with failures");
        if (RUN_ONCE) return ok ? 0 : 1;
        await wait(seconds * 1000, undefined, { signal: stop.signal }).catch(() => {});
        if (stop.signal.aborted) break;
    }
    log("Stopped");
    return 0;
}

main().then((code) => process.exit(code));
