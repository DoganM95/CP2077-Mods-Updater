// The contract of the updater: every scenario runs in both images, and besides the checks here both must leave the
// same files, the same exit code and the same log. Needs Docker and Node, no packages.
//
//   docker build --target go -t cpmu:go . && docker build --target node -t cpmu:node .
//   node --test test/updater.test.js            (other images: IMAGES="a b" node --test test/updater.test.js)
const assert = require("node:assert/strict");
const { execFile, execFileSync, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { rar, tgz, zip } = require("./archives");

const IMAGES = (process.env.IMAGES || "cpmu:go cpmu:node").split(" ");
const FOLDERS = ["game", "state", "zips"];
// The way the README recommends to run it: nothing writable but the mounted folders and /tmp
const HARDENED = ["--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--add-host", "host.docker.internal:host-gateway", "--add-host", "storage.test:host-gateway"];

// ── A small stand-in for GitHub ─────────────────────────────────────────────────────────────────────
let server, base, releases, requests;

before(async () => {
    server = http.createServer((req, res) => {
        requests.push({ url: req.url, auth: req.headers.authorization });
        const [, repo, list] = /^\/repos\/(.+)\/releases(?:\/latest|(\?per_page=100))$/.exec(req.url) ?? [];
        const [, owner, name, file] = /^\/dl\/([^/]+)\/([^/]+)\/(.+)$/.exec(req.url) ?? [];
        const [, privateRepo, privateFile] = /^\/repos\/(.+)\/releases\/assets\/(.+)$/.exec(req.url) ?? [];
        const release = releases[repo ?? privateRepo ?? `${owner}/${name}`];
        if (release?.private && req.headers.authorization !== "Bearer secret") return res.writeHead(404).end("{}");
        if (privateFile) {
            if (req.headers.accept !== "application/octet-stream") return res.end("{}");
            // Another host name, like GitHub's storage server: the token must not follow
            return res.writeHead(302, { location: `${base.replace("host.docker.internal", "storage.test")}/signed/${privateRepo}/${privateFile}` }).end();
        }
        const [, signedRepo, signedFile] = /^\/signed\/(.+)\/([^/]+)$/.exec(req.url) ?? [];
        if (signedFile) return res.end(releases[signedRepo].files[decodeURIComponent(signedFile)]);
        if (release?.badToken && req.headers.authorization) return res.writeHead(401).end("{}");
        if (release?.limited) return res.writeHead(403, { "x-ratelimit-remaining": "0" }).end("{}");
        if (release?.errors > 0) return release.errors--, res.writeHead(502).end();
        if (!release) return res.writeHead(404).end("{}");
        const every = [release, ...(release.older ?? [])];
        if (file) return res.end(release.served?.[decodeURIComponent(file)] ?? every.map((r) => r.files[decodeURIComponent(file)]).find(Boolean));
        const assets = (files) => Object.entries(files).map(([n, data]) => ({
            name: n,
            size: data.length,
            digest: release.digest === null ? null : "sha256:" + createHash("sha256").update(data).digest("hex"),
            url: `${base}/repos/${repo}/releases/assets/${encodeURIComponent(n)}`,
            browser_download_url: `${base}/dl/${repo}/${encodeURIComponent(n)}`,
        }));
        const answers = every.map((r) => ({ tag_name: r.tag, draft: false, prerelease: !!r.prerelease, zipball_url: `${base}/source`, assets: assets(r.files) }));
        res.end(JSON.stringify(list ? answers : answers[0]));
    });
    await new Promise((ready) => server.listen(0, "0.0.0.0", ready));
    base = `http://host.docker.internal:${server.address().port}`;
});
after(() => server.close());

// ── Running the images ──────────────────────────────────────────────────────────────────────────────
const put = (root, files) => {
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        fs.utimesSync(file, 1.7e9, 1.7e9); // the same for every image
    }
};
const tree = (root, prefix = "") =>
    Object.assign({}, ...fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).map((e) => {
        const name = prefix ? `${prefix}/${e.name}` : e.name;
        return e.isDirectory() ? { [`${name}/`]: "", ...tree(root, name) } : { [name]: fs.readFileSync(path.join(root, name), "utf8") };
    }));

function sandbox() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cpmu-test-"));
    for (const f of FOLDERS) fs.mkdirSync(path.join(root, f), { recursive: true });
    return root;
}

function dockerArgs(image, root, env, options = []) {
    const settings = { RUN_ONCE: "true", GITHUB_API_URL: base, ...env };
    return [
        "run", "--rm", ...HARDENED, ...(process.getuid ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
        ...FOLDERS.flatMap((f) => ["-v", `${path.join(root, f)}:/${f}`]),
        ...Object.entries(settings).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        ...options, image,
    ];
}

const run = (image, root, env, options) =>
    new Promise((resolve) => {
        execFile("docker", dockerArgs(image, root, env, options), (err, stdout, stderr) => resolve({ code: err ? err.code : 0, log: clean(stdout), stderr }));
    });

// Timestamps and system error details (in brackets at the end) may differ between the languages
const clean = (text) => text.trim().split("\n").map((l) => l.replace(/^\S+Z /, "").replace(/ \((?!files)[^()]*(\([^()]*\)[^()]*)*\)$/, "")).join("\n");

/** Runs a scenario in every image and compares the outcomes */
function scenario(name, { setup = () => {}, releases: offered = {}, env = {}, check, runs = 1, between = () => {} }) {
    test(name, async (t) => {
        const outcomes = [];
        for (const image of IMAGES) {
            await t.test(image, async () => {
                const root = sandbox();
                try {
                    releases = structuredCloneBuffers(offered);
                    setup(root);
                    const results = [];
                    for (let i = 0; i < runs; i++) {
                        if (i) between(root, i);
                        requests = [];
                        const r = await run(image, root, env);
                        assert.equal(r.stderr, "", "nothing on stderr");
                        results.push({ ...r, requests: requests.slice() });
                    }
                    const files = Object.fromEntries(FOLDERS.map((f) => [f, tree(path.join(root, f))]));
                    check(results, files);
                    outcomes.push({ files: { ...files, zips: null }, runs: results.map((r) => ({ code: r.code, log: r.log, urls: r.requests.map((q) => `${q.url} ${q.auth}`).sort() })) });
                } finally {
                    fs.rmSync(root, { recursive: true, force: true });
                }
            });
        }
        for (const o of outcomes.slice(1)) assert.deepEqual(o, outcomes[0], "both images must behave the same");
    });
}
const structuredCloneBuffers = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { ...v }]));
const state = (files, name) => files.state[`${name}.version`]?.split("\n")[0];

// ── Scenarios ───────────────────────────────────────────────────────────────────────────────────────
scenario("installs, skips debug symbols, keeps other files, and is idempotent", {
    releases: {
        "a/one": { tag: "v1.2.0", files: { "One-1.2.0.zip": zip({ "red4ext/one.dll": "new", "__MACOSX/x": "x", ".git": "x", "mods/.cet": "keep" }), "One-1.2.0-pdb.zip": zip({ "red4ext/one.pdb": "big" }) } },
        "a/two": { tag: "2.0", files: { "two.tar.gz": tgz({ "two/deep/a.txt": "2" }), "notes.txt": Buffer.from("no") } },
        "a/three": { tag: "3", files: { "x1.rar": rar({ "three/r.txt": "rar" }), "x2.zip": zip({ "three/z.txt": "zip" }) }, digest: null },
    },
    env: { MODS: "\n# comment\na/one,.,^One-.*\\.zip$\n  a/two , Extra\\My Folder/ ,\na/three,.,^x\\d{1,2}\\.(zip|rar)$\n", GITHUB_TOKEN: "secret" },
    setup: (root) => put(root, { "game/red4ext/one.dll": "old", "game/red4ext/config.ini": "mine" }),
    runs: 2,
    check([first, second], { game, state: states, ...rest }) {
        assert.equal(first.code, 0);
        assert.deepEqual(game, {
            "red4ext/": "", "red4ext/one.dll": "new", "red4ext/config.ini": "mine", "mods/": "", "mods/.cet": "keep",
            "Extra/": "", "Extra/My Folder/": "", "Extra/My Folder/two/": "", "Extra/My Folder/two/deep/": "", "Extra/My Folder/two/deep/a.txt": "2",
            "three/": "", "three/r.txt": "rar", "three/z.txt": "zip",
        });
        assert.equal(state({ state: states, ...rest }, "a_one"), "1.2.0");
        for (const q of first.requests) assert.equal(q.auth, q.url.startsWith("/repos/") ? "Bearer secret" : undefined, "the token only goes to the API");
        assert.equal(second.code, 0);
        assert.equal(second.log, "Started: mods 3, GitHub token set, one run\nUp to date: a/one 1.2.0\nUp to date: a/two 2.0\nUp to date: a/three 3\nDone");
        assert.equal(second.requests.length, 3, "no second download");
    },
});

scenario("updates to a new release, and a record of an older updater version counts", {
    releases: { "a/one": { tag: "v1.1", files: { "one.zip": zip({ "one.txt": "1.1" }) } }, "a/custom": { tag: "v5", files: { "c.zip": zip({ "c.dll": "release" }) } } },
    env: { MODS: "a/one,.\na/custom,." },
    setup: (root) => put(root, { "state/a_one.version": "1.0", "state/a_custom.version": "5", "game/one.txt": "1.0", "game/c.dll": "own build" }),
    check([r], files) {
        assert.equal(r.code, 0);
        assert.deepEqual(files.game, { "one.txt": "1.1", "c.dll": "own build" });
        assert.equal(state(files, "a_one"), "1.1");
    },
});

scenario("a pattern can pin an older version, but never picks a preview", {
    releases: {
        "a/pinned": {
            tag: "v1.0.5", files: { "tool-v1.0.5-windows.zip": zip({ "t.txt": "1.0.5" }) },
            older: [
                { tag: "v0.5.32-preview", prerelease: true, files: { "tool-v0.5.32-windows.zip.zip": zip({ "t.txt": "p" }), "tool-v0.5.32-windows-p.zip": zip({ "t.txt": "preview" }) } },
                { tag: "v0.5.32", files: { "tool-v0.5.32-macos.zip": zip({ "t.txt": "mac" }), "tool-v0.5.32-windows.zip": zip({ "t.txt": "0.5.32" }) } },
                { tag: "v0.5.31", files: { "tool-v0.5.31-windows.zip": zip({ "t.txt": "0.5.31" }) } },
            ],
        },
    },
    env: { MODS: "a/pinned,.,tool-v0\\.5\\.\\d+-windows.*\\.zip$" },
    runs: 2,
    check([first, second], files) {
        assert.equal(first.code, 0);
        assert.deepEqual(files.game, { "t.txt": "0.5.32" });
        assert.equal(state(files, "a_pinned"), "0.5.32");
        assert.match(first.log, /a\/pinned: no file of the newest release v1\.0\.5 matches, using v0\.5\.32\nDownloading tool-v0\.5\.32-windows\.zip\nINSTALLED a\/pinned 0\.5\.32 /);
        assert.match(second.log, /using v0\.5\.32\nUp to date: a\/pinned 0\.5\.32\nDone/);
    },
});

const menu = { "a/private": { private: true, tag: "v1.1.0", files: { "Menu-1.1.0.zip": zip({ "mods/Menu/init.lua": "1.1.0" }) } } };
scenario("a private repository works with a token that may read it, and the token stays with the API", {
    releases: menu,
    env: { MODS: "a/private,.,^Menu-.*\\.zip$", GITHUB_TOKEN: "secret" },
    setup: (root) => put(root, { "game/mods/Menu/init.lua": "1.0.0", "game/mods/Menu/settings.json": "mine" }),
    check([r], files) {
        assert.equal(r.code, 0);
        assert.equal(files.game["mods/Menu/init.lua"], "1.1.0");
        assert.equal(files.game["mods/Menu/settings.json"], "mine");
        assert.ok(r.requests.some((q) => q.url.startsWith("/signed/")));
        for (const q of r.requests) assert.equal(q.auth, q.url.startsWith("/repos/") ? "Bearer secret" : undefined);
    },
});

scenario("a private repository without a token fails and changes nothing", {
    releases: menu,
    env: { MODS: "a/private,." },
    check([r], files) {
        assert.equal(r.code, 1);
        assert.match(r.log, /FAILED a\/private: HTTP 404/);
        assert.deepEqual(files.game, {});
    },
});

scenario("one bad mod never stops or damages the others", {
    releases: {
        "a/renamed": { tag: "1", files: { "other-1.zip": zip({ "x.txt": "x" }) } },
        "a/tampered": { tag: "1", files: { "t.zip": zip({ "t.txt": "good" }) }, served: { "t.zip": zip({ "t.txt": "evil" }) } },
        "a/link": { tag: "1", files: { "l.zip": zip({ "l.txt": "l" }, { "passwd.txt": "/etc/hosts" }) } },
        "a/broken": { tag: "1", files: { "b.zip": Buffer.from("not an archive") } },
        "a/empty": { tag: "1", files: { "e.zip": zip({ ".hidden": "x" }) } },
        "a/good": { tag: "1", files: { "g.zip": zip({ "g.txt": "g" }) } },
    },
    env: { MODS: "a/renamed,.,^renamed\na/tampered,.\na/link,.\na/broken,.\na/empty,.\na/missing,.\na/out,../..\nbad line\na/good,.,(\na/good,." },
    check([r], files) {
        assert.equal(r.code, 1);
        assert.deepEqual(files.game, { "g.txt": "g" });
        assert.deepEqual(Object.keys(files.state), ["a_good.version"]);
        assert.deepEqual(r.log.split("\n"), [
            "Ignoring invalid MODS line: a/out,../..", "Ignoring invalid MODS line: bad line", "Ignoring invalid MODS line: a/good,.,(",
            "Started: mods 7, GitHub token not set, one run",
            "FAILED a/renamed: no file of release 1 matches ^renamed. Available: other-1.zip",
            "Downloading t.zip", "FAILED a/tampered: t.zip does not match its SHA-256 checksum",
            "Downloading l.zip", "FAILED a/link: the archive contains a link: passwd.txt",
            "Downloading b.zip", "FAILED a/broken: b.zip can't be unpacked",
            "Downloading e.zip", "FAILED a/empty: the archive is empty",
            "FAILED a/missing: HTTP 404",
            "Downloading g.zip", "INSTALLED a/good 1 (files: 1)", "Done, with failures",
        ]);
        assert.ok(!r.requests.some((q) => q.url === "/source"), "source code is never a replacement for a missing file");
    },
});

scenario("files can't leave the game folder", {
    releases: { "a/evil": { tag: "1", files: { "evil.zip": zip({ "../../state/escaped.txt": "x", "/state/escaped.txt": "x", "..\\..\\state\\escaped.txt": "x", "ok.txt": "ok" }) } } },
    env: { MODS: "a/evil,." },
    check(_results, files) {
        assert.ok(!Object.keys(files.state).some((n) => n.includes("escaped")), "nothing next to the game folder");
        assert.ok(!Object.keys(files.zips).length);
    },
});

scenario("an update is all or nothing", {
    releases: { "a/one": { tag: "2", files: { "one.zip": zip({ "a.txt": "new", "b.txt": "new", "z.txt": "new" }) } } },
    env: { MODS: "a/one,." },
    setup: (root) => put(root, { "game/a.txt": "old", "game/z.txt/inside.txt": "a folder where the mod has a file" }),
    check([r], files) {
        assert.equal(r.code, 1);
        assert.match(r.log, /FAILED a\/one: z\.txt is a folder in the game/);
        assert.deepEqual(files.game, { "a.txt": "old", "z.txt/": "", "z.txt/inside.txt": "a folder where the mod has a file" });
        assert.deepEqual(files.state, {});
    },
});

scenario("recovers from server errors and an expired token, gives up on lasting ones", {
    releases: {
        "a/shaky": { tag: "1", errors: 2, files: { "s.zip": zip({ "s.txt": "s" }) } },
        "a/token": { tag: "1", badToken: true, files: { "t.zip": zip({ "t.txt": "t" }) } },
        "a/limited": { tag: "1", limited: true, files: {} },
        "a/down": { tag: "1", errors: 99, files: {} },
    },
    env: { MODS: "a/shaky,.\na/token,.\na/limited,.\na/down,.", GITHUB_TOKEN: "expired" },
    check([r], files) {
        assert.equal(r.code, 1);
        assert.deepEqual(files.game, { "s.txt": "s", "t.txt": "t" });
        assert.match(r.log, /GITHUB_TOKEN is invalid or expired, continuing without it/);
        assert.match(r.log, /FAILED a\/limited: GitHub's request limit is reached/);
        assert.match(r.log, /FAILED a\/down: no luck after 3 attempts/);
    },
});

scenario("local archives: installed once, again when replaced, known ones untouched", {
    setup: (root) => put(root, { "zips/vMod 1.0.zip": zip({ "m.txt": "1" }), "zips/Old-2.zip": zip({ "old.txt": "x" }), "state/Old-2.zip.version": "Old-2", "zips/readme.txt": "no", "zips/skip/s.zip": zip({ "s.txt": "s" }) }),
    runs: 3,
    between: (root, i) => i === 2 && put(root, { "zips/vMod 1.0.zip": zip({ "m.txt": "1 fixed" }) }),
    check([first, second, third], files) {
        assert.match(first.log, /Up to date: Old-2\.zip\nINSTALLED vMod 1\.0\.zip \(files: 1\)/);
        assert.match(second.log, /Up to date: vMod 1\.0\.zip/);
        assert.match(third.log, /INSTALLED vMod 1\.0\.zip/);
        assert.deepEqual(files.game, { "m.txt": "1 fixed" });
        assert.equal(state(files, "vMod 1.0.zip"), "Mod 1.0");
    },
});

scenario("LOCAL_ZIPS picks archives and their folder", {
    env: { LOCAL_ZIPS: "^car.*\\.zip$,archive/pc/mod\n^other,../x" },
    setup: (root) => put(root, { "zips/Car-1.zip": zip({ "car.archive": "c" }), "zips/other.zip": zip({ "o.txt": "o" }) }),
    check([r], files) {
        assert.equal(r.code, 0);
        assert.equal(files.game["archive/pc/mod/car.archive"], "c");
        assert.match(r.log, /Ignoring invalid LOCAL_ZIPS line: \^other,\.\.\/x/);
    },
});

test("7z archives", async (t) => {
    for (const image of IMAGES) {
        await t.test(image, async () => {
            const root = sandbox();
            try {
                put(root, { "game/pack/seven.txt": "7" });
                execFileSync("docker", ["run", "--rm", "--user", "0", "-v", `${root}:/w`, "-w", "/w/game/pack", "--entrypoint", "/bin/7zz", image, "a", "/w/zips/s.7z", "seven.txt"]);
                requests = [];
                const r = await run(image, root, {});
                assert.equal(r.code, 0, r.log);
                assert.equal(fs.readFileSync(path.join(root, "game/seven.txt"), "utf8"), "7");
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("stops at once when asked to, and explains a missing game folder", async (t) => {
    for (const image of IMAGES) {
        await t.test(image, async () => {
            const root = sandbox();
            const name = `cpmu-stop-${process.pid}`;
            try {
                releases = { "a/one": { tag: "1", files: { "one.zip": zip({ "one.txt": "1" }) } } };
                requests = [];
                const child = spawn("docker", dockerArgs(image, root, { RUN_ONCE: "", POLL_INTERVAL: "5", MODS: "a/one,." }, ["--name", name]));
                let out = "";
                child.stdout.on("data", (d) => (out += d));
                const exited = new Promise((done) => child.on("close", done));
                for (let i = 0; i < 100 && !out.includes("Done"); i++) await wait(200);
                const started = Date.now();
                execFileSync("docker", ["stop", "-t", "10", name]);
                assert.equal(await exited, 0);
                assert.ok(Date.now() - started < 5000, "no waiting for the kill");
                assert.equal(clean(out), "POLL_INTERVAL must be a whole number of at least 60 seconds, using 60\nStarted: mods 1, GitHub token not set, every 60 s\nDownloading one.zip\nINSTALLED a/one 1 (files: 1)\nDone\nStopped");

                const missing = await run(image, root, { GAME_DIR: "C:\\nowhere" });
                assert.equal(missing.code, 2);
                assert.match(missing.log, /The game folder C:\/nowhere does not exist/);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("reaches the real GitHub over HTTPS", async (t) => {
    for (const image of IMAGES) {
        await t.test(image, async () => {
            const root = sandbox();
            try {
                const r = await run(image, root, { GITHUB_API_URL: "", MODS: "DoganM95/CP2077-Mod-Updater,." });
                // That repository has no releases. A used-up request limit is an answer from GitHub, too
                assert.match(r.log, /FAILED DoganM95\/CP2077-Mod-Updater: (HTTP 404|GitHub's request limit)/);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});
