'use strict';

// The two scripts of the release job: a stand-in `gh` keeps a pretend release in a temporary folder, nothing reaches GitHub.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const { expectedFiles, isNewer, releaseProblems } = require('../../scripts/check-release-files.js');

const FAKE_GH = `#!/usr/bin/env bash
set -eu
echo "$*" >> "$FAKE/calls"
case "$1 $2" in
  "api "*)
    # As GitHub does: the short form does not find an annotated tag.
    case "$2" in */commits/refs/tags/*) ;; *) [ -z "\${ANNOTATED:-}" ] || { echo "gh: No commit found for SHA (HTTP 422)" >&2; exit 1; } ;; esac
    if [ -n "\${MOVED:-}" ] && grep -q "^release upload" "$FAKE/calls"; then echo moved; else echo "\${TAGGED:-built}"; fi ;;
  "release list") echo "\${LATEST:-}" ;;
  "release view")
    [ -z "\${DOWN:-}" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    [ -f "$FAKE/state" ] || { echo "release not found" >&2; exit 1; }
    case "$*" in
      *isDraft*) case "$(cat "$FAKE/state")" in draft) echo true ;; public) echo false ;; *) echo odd ;; esac ;;
      *assets*) [ -z "\${UNREAD:-}" ] || { echo "HTTP 502" >&2; exit 1; }
        for f in "$FAKE"/assets/*; do [ ! -f "$f" ] || [ "$(cat "$f")" = cut ] || echo "$(($(wc -c < "$f"))) $(basename "$f")"; done ;;
    esac ;;
  "release create") echo draft > "$FAKE/state" ;;
  "release upload")
    for f in "$@"; do
      if [ -f "$f" ] && [ "$(basename "$f")" != "\${LOSE:-}" ]; then
        to="$FAKE/assets/$(basename "$f" | tr ' ' '.')"
        case "$*" in *--clobber*) ;; *) [ ! -f "$to" ] || { echo "asset under the same name already exists" >&2; exit 1; } ;; esac
        cp "$f" "$to"
      fi
    done ;;
  "release edit") case "$*" in *--draft=false*) echo public > "$FAKE/state" ;; esac ;;
esac
`;

function tempFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const onGitHub = expectedFiles('9.9.9').map((name) => name.replaceAll(' ', '.')).sort();

function publish(t, { state, lose, down, has = [], cut = [], tagged, latest, moved, unread, annotated } = {}) {
  const dir = tempFolder(t);
  for (const d of ['bin', 'assets', 'files']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'bin', 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'calls'), '');
  for (const name of has) fs.writeFileSync(path.join(dir, 'assets', name), 'published');
  for (const name of cut) fs.writeFileSync(path.join(dir, 'assets', name), 'cut');
  if (state) fs.writeFileSync(path.join(dir, 'state'), `${state}\n`);
  expectedFiles('9.9.9').forEach((name, i) => fs.writeFileSync(path.join(dir, 'files', name), 'x'.repeat(i + 1)));
  const run = spawnSync('bash', [path.join(root, 'scripts', 'publish-release.sh'), 'v9.9.9', path.join(dir, 'files'), 'built'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`, FAKE: dir, LOSE: lose || '', DOWN: down ? '1' : '', TAGGED: tagged || '', LATEST: latest || '', MOVED: moved ? '1' : '', UNREAD: unread ? '1' : '', ANNOTATED: annotated ? '1' : '', GITHUB_OUTPUT: path.join(dir, 'output'), GITHUB_REPOSITORY: 'some/repo' },
  });
  const stateFile = path.join(dir, 'state');
  return {
    ...run,
    state: fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : 'none',
    output: fs.existsSync(path.join(dir, 'output')) ? fs.readFileSync(path.join(dir, 'output'), 'utf8') : '',
    calls: fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'),
    assets: fs.readdirSync(path.join(dir, 'assets')).sort(),
    kept: has.every((name) => fs.readFileSync(path.join(dir, 'assets', name), 'utf8') === 'published'),
  };
}

test('a complete set of files has no problem; a missing, small, extra file or another tag is told', (t) => {
  const dir = tempFolder(t);
  const names = expectedFiles('1.2.3');
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), '');
    fs.truncateSync(path.join(dir, name), 11 * 1024 * 1024);
  }
  assert.deepEqual(releaseProblems(dir, '1.2.3', 'v1.2.3'), []);
  assert.deepEqual(releaseProblems(dir, '1.2.3', ''), []);
  assert.match(releaseProblems(dir, '1.2.3', 'v1.2.4').join(), /tag v1\.2\.4/);

  fs.rmSync(path.join(dir, names[0]));
  fs.truncateSync(path.join(dir, names[1]), 5);
  fs.writeFileSync(path.join(dir, 'other.txt'), '');
  const problems = releaseProblems(dir, '1.2.3', 'v1.2.3');
  assert.equal(problems.length, 3);
  assert.match(problems[0], /missing: Apilix-1\.2\.3-arm64\.dmg/);
  assert.match(problems[1], /too small/);
  assert.match(problems[2], /not expected: other\.txt/);
});

const posix = { skip: process.platform === 'win32' && 'the release job runs on Linux' };

test('the release becomes public last, with every file', posix, (t) => {
  const r = publish(t);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state, 'public');
  assert.deepEqual(r.assets, onGitHub);
  assert.match(r.calls.find((c) => c.startsWith('release create')), /--draft/);
  assert.match(r.calls.at(-1), /--draft=false --latest=true/);
});

test('an annotated tag is published like a simple one', posix, (t) => {
  const r = publish(t, { annotated: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state, 'public');
});

test('a file that GitHub did not receive leaves a draft', posix, (t) => {
  const r = publish(t, { lose: 'apilix-linux' });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'draft');
  assert.match(r.stderr, /did not receive[^]*apilix-linux/);
});

test('a draft left by an earlier try is completed', posix, (t) => {
  const r = publish(t, { state: 'draft' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state, 'public');
  assert.ok(!r.calls.some((c) => c.startsWith('release create')));
});

test('a published release that is complete is left as it is', posix, (t) => {
  const r = publish(t, { state: 'public', has: onGitHub, latest: 'v9.9.9' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.kept);
  assert.equal(r.output, 'newest=true\n');
  assert.ok(r.calls.every((c) => /^(api|release (view|list))/.test(c)));
});

test('a release published by hand gets the files it lacks, and keeps the others', posix, (t) => {
  const r = publish(t, { state: 'public', has: ['apilix-macos', 'Apilix.Setup.9.9.9.exe'], cut: ['apilix-linux'] });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.kept);
  assert.match(r.stdout, /::warning::apilix-macos/);
  assert.doesNotMatch(r.stdout, /::warning::apilix-linux/);
  assert.deepEqual(r.assets, onGitHub);
  assert.ok(!r.calls.some((c) => c.startsWith('release edit')));
});

test('an answer that is not understood stops everything', posix, (t) => {
  const r = publish(t, { state: 'odd' });
  assert.equal(r.status, 1);
  assert.ok(r.calls.every((c) => /^(api|release (view|list))/.test(c)));
});

test('nothing is created when GitHub cannot be read', posix, (t) => {
  const r = publish(t, { down: true });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'none');
  assert.ok(r.calls.every((c) => /^(api|release (view|list))/.test(c)));
});

test('a tag moved to another commit during the build publishes nothing', posix, (t) => {
  const r = publish(t, { tagged: 'other' });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'none');
  assert.match(r.stderr, /now points to other/);
});

test('a draft that holds a file from elsewhere stays a draft', posix, (t) => {
  const r = publish(t, { state: 'draft', has: ['Apilix-9.9.9-test.dmg'] });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'draft');
  assert.match(r.stderr, /Apilix-9\.9\.9-test\.dmg/);
});

test('a version published late does not hide a newer one', posix, (t) => {
  const r = publish(t, { latest: 'v9.9.10' });
  assert.equal(r.state, 'public');
  assert.match(r.calls.at(-1), /--latest=false/);
  assert.equal(r.output, 'newest=false\n');
});

test('the order of the versions', () => {
  assert.ok(isNewer('v1.0.0-beta.41', 'v1.0.0-beta.9'));
  assert.ok(!isNewer('v1.0.0-beta.9', 'v1.0.0-beta.41'));
  assert.ok(isNewer('v1.0.0', 'v1.0.0-beta.41'));
  assert.ok(!isNewer('v1.0.0-beta.41', 'v1.0.0'));
  assert.ok(isNewer('v1.10.0-beta.1', 'v1.9.0'));
  assert.ok(!isNewer('v1.0.0', 'v1.0.0'));
  assert.ok(isNewer('v1.0.0', ''));
});

test('a tag moved during the upload leaves a draft', posix, (t) => {
  const r = publish(t, { moved: true });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'draft');
  assert.match(r.stderr, /now points to moved/);
});

test('a tag moved while a public release is completed is told', posix, (t) => {
  const r = publish(t, { state: 'public', has: ['apilix-macos'], moved: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /now points to moved/);
});

test('a list of files that cannot be read leaves a draft', posix, (t) => {
  const r = publish(t, { unread: true });
  assert.equal(r.status, 1);
  assert.equal(r.state, 'draft');
});
