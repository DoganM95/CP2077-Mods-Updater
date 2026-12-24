// Keeps Cyberpunk 2077 mods up to date from GitHub releases and local archives.
// Twin of ../node/updater.js: same functions in the same order, same log lines. Change both, then run ../test.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/dlclark/regexp2" // JavaScript's pattern syntax, so MODS means the same in both versions
)

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func dir(name, fallback string) string { return strings.ReplaceAll(env(name, fallback), `\`, "/") }

var (
	gameDir  = dir("GAME_DIR", "/game")
	stateDir = dir("STATE_DIR", "/state")
	tmpDir   = dir("TMP_DIR", "/tmp")
	zipsDir  = dir("ZIPS_DIR", "/zips")
	api      = env("GITHUB_API_URL", "https://api.github.com")
	sevenZ   = env("SEVEN_ZIP", "7zz")
	runOnce  = env("RUN_ONCE", "") == "true"

	token     = env("GITHUB_TOKEN", "")
	tokenLock sync.Mutex
)

var (
	archiveName = pattern(`\.(zip|rar|7z|tar\.gz|gz|tgz)$`)
	tarName     = pattern(`\.(tar\.gz|tgz)$`)
	symbols     = pattern(`[-_.](pdb|symbols?|debug)\b`) // debug files that match a mod's pattern by accident
	repoName    = pattern(`^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9._-]+$`)
	leadingV    = pattern(`^v`)
)

const (
	newSuffix = ".updater-new"
	oldSuffix = ".updater-old"
	work      = "cp77-updater-" // temporary folders, also what a killed run left behind
	attempts  = 3
)

var ctx, _ = signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)

func stopped() bool { return ctx.Err() != nil }

func log(format string, args ...any) {
	fmt.Println(time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + " " + fmt.Sprintf(format, args...))
}

// failure is an error with a known reason. Anything else is reported as "unexpected error (details)"
type failure string

func (f failure) Error() string { return string(f) }

func fail(format string, args ...any) error { return failure(fmt.Sprintf(format, args...)) }

func known(err error) bool {
	var f failure
	return errors.As(err, &f)
}

func reason(err error) string {
	if known(err) {
		return err.Error()
	}
	return fmt.Sprintf("unexpected error (%v)", err)
}

// ── Settings ────────────────────────────────────────────────────────────────────────────────────────

// subfolder: "Mods\My Folder/" → "Mods/My Folder", "." → "", not ok when it would leave the game folder
func subfolder(text string) (string, bool) {
	var parts []string
	for _, p := range strings.Split(strings.ReplaceAll(text, `\`, "/"), "/") {
		p = strings.TrimSpace(p)
		if p == ".." {
			return "", false
		}
		if p != "" && p != "." {
			parts = append(parts, p)
		}
	}
	return strings.Join(parts, "/"), true
}

type listLine struct{ line, first, second, rest string }

// listLines: lines of a list setting, without comments. The rest is a pattern and may contain commas
func listLines(text string) []listLine {
	var lines []listLine
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		parts := append(strings.SplitN(l, ",", 3), "", "")
		lines = append(lines, listLine{l, strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1]), strings.TrimSpace(parts[2])})
	}
	return lines
}

func pattern(text string) *regexp2.Regexp {
	re, err := regexp2.Compile(text, regexp2.ECMAScript|regexp2.IgnoreCase)
	if err != nil {
		return nil
	}
	return re
}

func matches(re *regexp2.Regexp, text string) bool {
	ok, _ := re.MatchString(text)
	return ok
}

func without(re *regexp2.Regexp, text string) string {
	s, _ := re.Replace(text, "", -1, 1)
	return s
}

type mod struct {
	repo, sub string
	asset     *regexp2.Regexp
}

// parseMods: "owner/repo,folder,pattern" per line
func parseMods(text string) []mod {
	var mods []mod
	for _, l := range listLines(text) {
		sub, ok := subfolder(l.second)
		regex := l.rest
		if regex == "" {
			regex = archiveName.String()
			if l.first == "jac3km4/redscript" {
				regex = `redscript.*-windows\.zip$`
			}
		}
		asset := pattern(regex)
		if !matches(repoName, l.first) || !ok || asset == nil {
			log("Ignoring invalid MODS line: %s", l.line)
			continue
		}
		mods = append(mods, mod{l.first, sub, asset})
	}
	return mods
}

func pollSeconds() int {
	seconds, err := strconv.Atoi(strings.TrimSpace(env("POLL_INTERVAL", "3600")))
	if err == nil && seconds >= 60 {
		return seconds
	}
	if !runOnce {
		log("POLL_INTERVAL must be a whole number of at least 60 seconds, using 60")
	}
	return 60
}

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────────────

type asset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
	URL    string `json:"browser_download_url"`
	APIURL string `json:"url"`
}

type release struct {
	Tag        string  `json:"tag_name"`
	Draft      bool    `json:"draft"`
	Prerelease bool    `json:"prerelease"`
	Assets     []asset `json:"assets"`
	newest     string  // set when this is an older release: the newest one's tag
}

func wait(d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// retry runs fn up to 3 times. Known failures are final, network trouble is worth another try
func retry(fn func() error) error {
	for attempt := 1; ; attempt++ {
		err := fn()
		if err == nil || known(err) || stopped() {
			return err
		}
		if attempt == attempts {
			return fail("no luck after %d attempts (%v)", attempts, err)
		}
		wait(time.Duration(attempt) * time.Second)
	}
}

// get: GET with a time limit, the body goes to read. Server trouble is retried, other bad answers are known failures
func get(url string, headers map[string]string, limit time.Duration, read func(io.Reader) error) error {
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	req, err := http.NewRequestWithContext(limited, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "cp2077-mod-updater")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode >= 200 && res.StatusCode < 300:
		return read(res.Body)
	case res.StatusCode >= 500:
		return fmt.Errorf("HTTP %d", res.StatusCode)
	case res.StatusCode == http.StatusTooManyRequests || res.Header.Get("X-Ratelimit-Remaining") == "0":
		return fail("GitHub's request limit is reached: set GITHUB_TOKEN or raise POLL_INTERVAL")
	}
	return fail("HTTP %d", res.StatusCode)
}

// github: GET from GitHub's API into answer, with the token as long as it works
func github(address string, answer any) error {
	ask := func(used string) error {
		headers := map[string]string{"Accept": "application/vnd.github+json"}
		if used != "" {
			headers["Authorization"] = "Bearer " + used
		}
		return retry(func() error {
			return get(api+"/"+address, headers, time.Minute, func(body io.Reader) error {
				return json.NewDecoder(body).Decode(answer)
			})
		})
	}
	tokenLock.Lock()
	used := token
	tokenLock.Unlock()
	err := ask(used)
	if err == nil || used == "" || reason(err) != "HTTP 401" {
		return err
	}
	// An expired token must not stop the updates: public releases work without one
	tokenLock.Lock()
	if token != "" {
		log("GITHUB_TOKEN is invalid or expired, continuing without it")
	}
	token = ""
	tokenLock.Unlock()
	return ask("")
}

// findRelease: the newest release. If it has no file for the pattern, the newest one that has: that is how a pattern pins a version
func findRelease(m mod) (release, error) {
	var latest release
	if err := github("repos/"+m.repo+"/releases/latest", &latest); err != nil {
		return release{}, err
	}
	fits := func(r release) bool {
		for _, a := range r.Assets {
			if matches(m.asset, a.Name) {
				return true
			}
		}
		return false
	}
	if fits(latest) {
		return latest, nil
	}
	var all []release
	if err := github("repos/"+m.repo+"/releases?per_page=100", &all); err != nil {
		return release{}, err
	}
	for _, r := range all {
		if !r.Draft && !r.Prerelease && fits(r) {
			r.newest = latest.Tag
			return r, nil
		}
	}
	return latest, nil
}

// pickAssets: the release files to install, those matching the mod's pattern, without debug symbols when there are others
func pickAssets(m mod, r release) ([]asset, error) {
	var names []string
	var matching, useful []asset
	for _, a := range r.Assets {
		names = append(names, a.Name)
		if matches(m.asset, a.Name) {
			matching = append(matching, a)
			if !matches(symbols, a.Name) {
				useful = append(useful, a)
			}
		}
	}
	picked := useful
	if len(picked) == 0 {
		picked = matching
	}
	if len(picked) == 0 {
		available := strings.Join(names, ", ")
		if available == "" {
			available = "none"
		}
		return nil, fail("no file of release %s matches %s. Available: %s", r.Tag, m.asset.String(), available)
	}
	for _, a := range picked {
		if !matches(archiveName, a.Name) {
			return nil, fail("%s is not a supported archive", a.Name)
		}
	}
	return picked, nil
}

// download streams a release file to disk and checks it against the size and SHA-256 GitHub lists for it
func download(a asset, target string) error {
	if !strings.HasPrefix(a.URL, "https://") && !strings.HasPrefix(a.URL, api) {
		return fail("%s has no https address", a.Name)
	}
	save := func(url string, headers map[string]string) error {
		return retry(func() error {
			return get(url, headers, 15*time.Minute, func(body io.Reader) error {
				file, err := os.Create(target)
				if err != nil {
					return err
				}
				defer file.Close()
				hash := sha256.New()
				size, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(body, a.Size+1))
				if err != nil {
					return err
				}
				if size > a.Size {
					return errors.New("more data than announced")
				}
				if size != a.Size {
					return errors.New("incomplete download")
				}
				if strings.HasPrefix(a.Digest, "sha256:") && a.Digest != "sha256:"+hex.EncodeToString(hash.Sum(nil)) {
					return fail("%s does not match its SHA-256 checksum", a.Name)
				}
				return file.Close()
			})
		})
	}
	err := save(a.URL, nil) // no token: it is only for the API
	tokenLock.Lock()
	used := token
	tokenLock.Unlock()
	// Files of a private repository are only there for the API. It forwards to a storage server, which never gets the token
	if err == nil || reason(err) != "HTTP 404" || used == "" || !strings.HasPrefix(a.APIURL, api+"/") {
		return err
	}
	return save(a.APIURL, map[string]string{"Accept": "application/octet-stream", "Authorization": "Bearer " + used})
}

// ── Installing ──────────────────────────────────────────────────────────────────────────────────────

// assertGameWritable: Windows locks the exe of a running game, so it can't be opened for writing then
func assertGameWritable() error {
	file, err := os.OpenFile(filepath.Join(gameDir, "bin/x64/Cyberpunk2077.exe"), os.O_RDWR, 0)
	if err == nil {
		file.Close()
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fail("the game is running or its folder is write-protected")
	}
	return nil
}

func sevenZip(archive, target string) error {
	limited, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	// No stdin: a password prompt must fail, not wait
	err := exec.CommandContext(limited, sevenZ, "x", "-y", "-bd", "-bso0", "-o"+target, "--", archive).Run()
	if err != nil && !errors.Is(err, exec.ErrNotFound) && !errors.Is(err, fs.ErrNotExist) {
		return fail("%s can't be unpacked", filepath.Base(archive))
	}
	return err
}

func extract(archive, target string) error {
	if err := os.Mkdir(target, 0o755); err != nil {
		return err
	}
	if err := sevenZip(archive, target); err != nil || !matches(tarName, archive) {
		return err
	}
	tars, err := os.ReadDir(target)
	if err != nil {
		return err
	}
	for _, tar := range tars {
		packed := target + ".tar"
		if err := os.Rename(filepath.Join(target, tar.Name()), packed); err != nil {
			return err
		}
		if err := sevenZip(packed, target); err != nil {
			return err
		}
		if err := os.Remove(packed); err != nil {
			return err
		}
	}
	return nil
}

type plan struct {
	dirs  []string
	files map[string]string // destination → source
	order []string          // destinations in the order they were found
}

// planCopy collects what goes where. Links could point anywhere on this machine, so an archive with one is refused
func planCopy(from, to string, p *plan) error {
	entries, err := os.ReadDir(from) // sorted by name
	if err != nil {
		return err
	}
	for _, e := range entries {
		name := e.Name()
		if name == "__MACOSX" || (strings.HasPrefix(name, ".") && !strings.HasSuffix(name, ".cet")) {
			continue
		}
		src, dest := filepath.Join(from, name), filepath.Join(to, name)
		switch {
		case e.IsDir():
			p.dirs = append(p.dirs, dest)
			if err := planCopy(src, dest, p); err != nil {
				return err
			}
		case e.Type().IsRegular():
			if _, seen := p.files[dest]; !seen {
				p.order = append(p.order, dest)
			}
			p.files[dest] = src
		default:
			return fail("the archive contains a link: %s", name)
		}
	}
	return nil
}

func copyFile(src, dest string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Close()
}

// commit, all or nothing: first every file is copied next to its place, then all are swapped in by renaming.
// If one can't be replaced, the previous files come back.
func commit(p *plan) error {
	type swap struct {
		dest string
		old  bool
	}
	var swapped []swap
	err := func() error {
		for _, d := range p.dirs {
			if err := os.MkdirAll(d, 0o755); err != nil {
				return err
			}
		}
		for _, dest := range p.order {
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return err
			}
			if err := copyFile(p.files[dest], dest+newSuffix); err != nil {
				return err
			}
		}
		for _, dest := range p.order {
			old, err := os.Lstat(dest)
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			if err == nil {
				if old.IsDir() {
					name, _ := filepath.Rel(gameDir, dest)
					return fail("%s is a folder in the game", filepath.ToSlash(name))
				}
				if err := os.Rename(dest, dest+oldSuffix); err != nil {
					return err
				}
			}
			swapped = append(swapped, swap{dest, err == nil})
			if err := os.Rename(dest+newSuffix, dest); err != nil {
				return err
			}
		}
		return nil
	}()
	if err != nil {
		for i := len(swapped) - 1; i >= 0; i-- {
			dest := swapped[i].dest
			if !swapped[i].old {
				remove(dest)
			} else if os.Rename(dest+oldSuffix, dest) != nil {
				log("Can't restore %s: the previous file is %s", dest, dest+oldSuffix)
			}
		}
		for _, dest := range p.order {
			remove(dest + newSuffix)
		}
		if known(err) {
			return err
		}
		return fail("can't write to the game folder, is the game running? (%v)", err)
	}
	for _, s := range swapped {
		remove(s.dest + oldSuffix)
	}
	return nil
}

// remove, best effort: a leftover is harmless and gets replaced by the next install
func remove(target string) { _ = os.RemoveAll(target) }

// install unpacks archives (in order) and merges them into the game folder in one step
func install(sub, workDir string, archives []string) (int, error) {
	p := &plan{files: map[string]string{}}
	for i, archive := range archives {
		target := filepath.Join(workDir, fmt.Sprintf("content-%d", i))
		if err := extract(archive, target); err != nil {
			return 0, err
		}
		if err := planCopy(target, filepath.Join(gameDir, sub), p); err != nil {
			return 0, err
		}
	}
	if len(p.files) == 0 {
		return 0, fail("the archive is empty")
	}
	return len(p.files), commit(p)
}

// ── State: one file per mod, first line = installed version (all that earlier updater versions wrote) ─

func stateFile(name string) string { return filepath.Join(stateDir, name+".version") }

func readState(name string) (string, error) {
	text, err := os.ReadFile(stateFile(name))
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	return strings.TrimSpace(string(text)), err
}

func writeState(name, text string) error {
	if err := os.WriteFile(stateFile(name)+newSuffix, []byte(text+"\n"), 0o644); err != nil {
		return err
	}
	return os.Rename(stateFile(name)+newSuffix, stateFile(name))
}

// upToDate: a record of an earlier updater version holds only the version, complete it instead of installing again
func upToDate(name, version, details string) (bool, error) {
	state, err := readState(name)
	if err != nil {
		return false, err
	}
	full := version + "\n" + details
	if state == version {
		return true, writeState(name, full)
	}
	return state == full, nil
}

// ── One round ───────────────────────────────────────────────────────────────────────────────────────

// attempt runs job in its own temporary folder, logs a failure and returns whether it worked
func attempt(name string, job func(workDir string) error) bool {
	workDir, err := os.MkdirTemp(tmpDir, work)
	if err == nil {
		defer remove(workDir)
		err = job(workDir)
	}
	if err != nil && !stopped() {
		log("FAILED %s: %s", name, reason(err))
	}
	return err == nil
}

type check struct {
	release release
	err     error
}

func updateMod(m mod, workDir string, checked <-chan check) error {
	c := <-checked
	if c.err != nil {
		return c.err
	}
	version := without(leadingV, strings.TrimSpace(c.release.Tag))
	assets, err := pickAssets(m, c.release)
	if err != nil {
		return err
	}
	if c.release.newest != "" {
		log("%s: no file of the newest release %s matches, using %s", m.repo, c.release.newest, c.release.Tag)
	}
	name := strings.Replace(m.repo, "/", "_", 1)
	details := m.sub
	for _, a := range assets {
		id := a.Digest
		if id == "" {
			id = strconv.FormatInt(a.Size, 10)
		}
		details += "\n" + a.Name + " " + id
	}
	if ok, err := upToDate(name, version, details); err != nil {
		return err
	} else if ok {
		log("Up to date: %s %s", m.repo, version)
		return nil
	}
	if err := assertGameWritable(); err != nil {
		return err
	}
	var archives []string
	for _, a := range assets {
		log("Downloading %s", a.Name)
		target := filepath.Join(workDir, filepath.Base(a.Name))
		if err := download(a, target); err != nil {
			return err
		}
		archives = append(archives, target)
	}
	count, err := install(m.sub, workDir, archives)
	if err != nil {
		return err
	}
	if err := writeState(name, version+"\n"+details); err != nil {
		return err
	}
	log("INSTALLED %s %s (files: %d)", m.repo, version, count)
	return nil
}

type local struct{ name, sub string }

// localArchives: archives in ZIPS_DIR, or only those matching LOCAL_ZIPS ("pattern,folder" per line)
func localArchives() ([]local, error) {
	entries, err := os.ReadDir(zipsDir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if !matches(archiveName, e.Name()) {
			continue
		}
		stat, err := os.Stat(filepath.Join(zipsDir, e.Name()))
		if err != nil {
			return nil, err
		}
		if stat.Mode().IsRegular() {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var picked []local
	lines := listLines(env("LOCAL_ZIPS", ""))
	if len(lines) == 0 {
		lines = []listLine{{first: archiveName.String()}}
	}
	for _, l := range lines {
		sub, ok := subfolder(l.second)
		wanted := pattern(l.first)
		if wanted == nil || !ok {
			log("Ignoring invalid LOCAL_ZIPS line: %s", l.line)
			continue
		}
		for _, n := range names {
			if matches(wanted, n) {
				picked = append(picked, local{n, sub})
			}
		}
	}
	return picked, nil
}

func installLocal(l local, workDir string) error {
	file := filepath.Join(zipsDir, l.name)
	stat, err := os.Stat(file)
	if err != nil {
		return err
	}
	version := without(leadingV, without(archiveName, l.name))
	details := fmt.Sprintf("%s\n%d %d", l.sub, stat.Size(), stat.ModTime().Unix())
	if ok, err := upToDate(l.name, version, details); err != nil {
		return err
	} else if ok {
		log("Up to date: %s", l.name)
		return nil
	}
	if err := assertGameWritable(); err != nil {
		return err
	}
	count, err := install(l.sub, workDir, []string{file})
	if err != nil {
		return err
	}
	if err := writeState(l.name, version+"\n"+details); err != nil {
		return err
	}
	log("INSTALLED %s (files: %d)", l.name, count)
	return nil
}

func runRound(mods []mod) bool {
	// Ask GitHub about all mods at once, then install one after the other in the order of the list
	checks := make([]chan check, len(mods))
	for i, m := range mods {
		checks[i] = make(chan check, 1)
		go func() {
			r, err := findRelease(m)
			checks[i] <- check{r, err}
		}()
	}
	ok := true
	for i, m := range mods {
		ok = attempt(m.repo, func(workDir string) error { return updateMod(m, workDir, checks[i]) }) && ok
		if stopped() {
			return ok
		}
	}
	archives, err := localArchives()
	if err != nil {
		log("FAILED %s: %s", zipsDir, reason(err))
		ok = false
	}
	for _, l := range archives {
		ok = attempt(l.name, func(workDir string) error { return installLocal(l, workDir) }) && ok
		if stopped() {
			return ok
		}
	}
	return ok
}

func writable(folder string) bool {
	if os.MkdirAll(folder, 0o755) != nil {
		return false
	}
	probe, err := os.CreateTemp(folder, work)
	if err != nil {
		return false
	}
	probe.Close()
	remove(probe.Name())
	return true
}

func run() int {
	if _, err := os.Stat(gameDir); err != nil {
		log(`The game folder %s does not exist. Mount it, e.g. -v "C:\Games\Cyberpunk 2077:/game"`, gameDir)
		return 2
	}
	for _, folder := range []string{stateDir, tmpDir} {
		if !writable(folder) {
			log("No permission to write to %s. On Linux, run the container as the folder's owner: --user 1000:1000", folder)
			return 2
		}
	}
	leftovers, _ := filepath.Glob(filepath.Join(tmpDir, work+"*"))
	for _, l := range leftovers {
		remove(l)
	}
	mods := parseMods(env("MODS", ""))
	seconds := pollSeconds()
	tokenState, mode := "not set", fmt.Sprintf("every %d s", seconds)
	if token != "" {
		tokenState = "set"
	}
	if runOnce {
		mode = "one run"
	}
	log("Started: mods %d, GitHub token %s, %s", len(mods), tokenState, mode)
	for {
		ok := runRound(mods)
		if stopped() {
			break
		}
		if ok {
			log("Done")
		} else {
			log("Done, with failures")
		}
		if runOnce {
			if ok {
				return 0
			}
			return 1
		}
		wait(time.Duration(seconds) * time.Second)
		if stopped() {
			break
		}
	}
	log("Stopped")
	return 0
}

func main() { os.Exit(run()) }
