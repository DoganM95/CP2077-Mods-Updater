# Two versions, one behaviour

`go/main.go` and `node/updater.js` are twins and are published as separate images (`:go` = `:latest`, `:node`). The owner wants both kept in sync:

- Change both in the same commit. They have the same functions in the same order and log the same lines.
- `test/updater.test.js` is the contract. New behaviour needs a scenario there; it runs in both images and compares files, exit code, log and requests.
- Run it before finishing: `docker build --target go -t cpmu:go . && docker build --target node -t cpmu:node . && node --test test/updater.test.js`
- No npm packages. Go only has `regexp2` (JavaScript's pattern syntax, so `MODS` means the same in both).

Rules that came from real damage: never install a release's source code when no file matches, never mark a mod as installed unless every file was replaced, and never reinstall just because a version record is old (people run their own newer builds).
