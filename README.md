# Cyberpunk 2077 mods updater

Keeps Cyberpunk 2077 tools and mods up to date, from GitHub releases and from archives you put in a folder.

- Runs as a Docker container, once or as a background service
- Picks the right release file by a pattern and checks it against GitHub's SHA-256 checksum
- Installs local archives too: zip, 7z, rar, tar.gz
- All or nothing: if a file can't be replaced, the mod stays as it was and is tried again later. While the game runs, nothing is installed
- Works with any version of the game, and reinstalls all your mods after a fresh install

## Images

| Tag | Written in | Download | Unpacked |
|---|---|---|---|
| `latest`, `go` | Go | 5 MB | 11 MB |
| `node` | Node.js | 30 MB | 76 MB |

Both do exactly the same: every change runs through one test suite that compares them, and they are only published together. Neither contains a shell or a package manager, and neither runs as root.

## Setup

1. Make a list of the mods you want, one GitHub repository per line:

   ```
   owner/repository,folder,pattern
   ```

   - **folder**: where to unpack it, relative to the game folder. `.` is the game folder itself, which is right for most mods.
   - **pattern**: a JavaScript regular expression for the release file. Without one, every archive of the release is installed. Debug symbols (`-pdb`, `-symbols`) are skipped. If the newest release has no matching file, the newest older release with one is used (previews don't count). So a pattern can keep a mod on one version, e.g. `^redscript-v0\.5\.32-windows\.zip$`.

   Private repositories work too, with a `GITHUB_TOKEN` that may read them: a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for that repository with "Contents: Read-only".

2. Optional: create a [classic GitHub token](https://github.com/settings/tokens) without any permissions. It raises GitHub's limit from 60 to 5000 requests per hour, which matters with many mods or a short interval.

Try it on an empty folder first, e.g. `C:\Test`, to see what gets installed.

### As a background service

```powershell
docker run -d `
  --name cyberpunk-mods-updater `
  --pull always `
  --restart unless-stopped `
  -e POLL_INTERVAL=3600 `
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges `
  -e GITHUB_TOKEN=ghp_abc123 `
  -e MODS="
    jac3km4/redscript,.,redscript.*-windows\.zip$
    wopss/RED4ext,.,^red4ext-\d[^-]*\.zip$
    maximegmd/CyberEngineTweaks,.,^cet_.*\.zip$
    psiberx/cp2077-codeware,.,^Codeware-.*\.zip$
    psiberx/cp2077-archive-xl,.,^ArchiveXL-.*\.zip$
    psiberx/cp2077-tweak-xl,.,^TweakXL-.*\.zip$
  " `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077:/game" `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077\updater\state:/state" `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077\mod-zips:/zips:ro" `
  ghcr.io/doganm95/cyberpunk-mods-updater:latest
```

### Once

The container removes itself when it's done. The exit code is 0 if everything worked.

```powershell
docker run -d `
  --name cyberpunk-mods-updater `
  --pull always `
  --rm `
  -e RUN_ONCE=true `
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges `
  -e GITHUB_TOKEN=ghp_abc123 `
  -e MODS="
    jac3km4/redscript,.,redscript.*-windows\.zip$
    wopss/RED4ext,.,^red4ext-\d[^-]*\.zip$
    maximegmd/CyberEngineTweaks,.,^cet_.*\.zip$
    psiberx/cp2077-codeware,.,^Codeware-.*\.zip$
    psiberx/cp2077-archive-xl,.,^ArchiveXL-.*\.zip$
    psiberx/cp2077-tweak-xl,.,^TweakXL-.*\.zip$
  " `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077:/game" `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077\updater\state:/state" `
  -v "C:\Program Files (x86)\Steam\steamapps\common\Cyberpunk 2077\mod-zips:/zips:ro" `
  ghcr.io/doganm95/cyberpunk-mods-updater:latest
```

See what it does with `docker logs -f cyberpunk-mods-updater`.

## Settings

| Setting | Default | |
|---|---|---|
| `MODS` | | the list above |
| `GITHUB_TOKEN` | | optional, only ever sent to api.github.com |
| `POLL_INTERVAL` | `3600` | seconds between two checks, at least 60 |
| `RUN_ONCE` | `false` | `true`: one check, then exit |
| `LOCAL_ZIPS` | | which local archives to install and where, one `pattern,folder` per line. Without it, all go to the game folder |

| Folder | |
|---|---|
| `/game` | the game folder |
| `/state` | remembers what is installed. Delete a file there to install that mod again |
| `/zips` | optional: your own archives, e.g. from Nexus Mods |
| `/tmp` | downloads in progress. `--tmpfs /tmp` keeps them in memory, so no need to mount a folder |

**On Linux** the container runs as user 1000. If the game belongs to someone else, add `--user "$(id -u):$(id -g)"`.

## Coming from version 1

Your settings and the state folder keep working. Worth changing:

- **RED4ext** renamed its files. The pattern `^red4ext_[^_]+?\.zip$` finds nothing anymore, use `^red4ext-\d[^-]*\.zip$`.
- The `/tmp` mount is no longer needed. Version 1 never cleaned up there after a failure, so delete that folder.
- Version 1 also installed debug symbols: `.pdb` files in `red4ext\plugins` can be deleted.
- `POLL_INTERVAL` below 60 counts as 60.

## Development

```shell
docker build --target go -t cpmu:go .
docker build --target node -t cpmu:node .
node --test test/updater.test.js
```
