import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bumpSemver, determineBump, formatChangelogSection, runRelease } from '../scripts/release.mjs';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  ✓', name);
}

test('determineBump selects patch for chore/fix, minor for feat:/feat/, major for breaking', () => {
  assert.equal(determineBump([{ subject: 'chore: update deps' }, { subject: 'fix: crash' }]), 'patch');
  assert.equal(determineBump([{ subject: 'chore: tidy' }, { subject: 'feat: branch compare' }]), 'minor');
  assert.equal(determineBump([{ subject: 'feat/plan-overlay' }]), 'minor');
  assert.equal(determineBump([{ subject: 'feat!: drop old api' }, { subject: 'feat: add ui' }]), 'major');
  assert.equal(
    determineBump([{ subject: 'refactor: rewrite', body: 'BREAKING CHANGE: schema changed' }]),
    'major',
  );
  assert.equal(determineBump([]), null);
});

test('bumpSemver increments major, minor, and patch correctly', () => {
  assert.equal(bumpSemver('0.0.1', 'patch'), '0.0.2');
  assert.equal(bumpSemver('0.0.1', 'minor'), '0.1.0');
  assert.equal(bumpSemver('0.1.5', 'minor'), '0.2.0');
  assert.equal(bumpSemver('0.1.5', 'major'), '1.0.0');
});

test('formatChangelogSection groups commits cleanly', () => {
  const md = formatChangelogSection('0.1.0', '2026-12-09', [
    { hash: '1234567890', subject: 'feat(ui): add compare bar' },
    { hash: 'abcdef1234', subject: 'fix: handle empty repo' },
    { hash: 'fedcba9876', subject: 'chore: clean up styles' },
  ]);
  assert.match(md, /^## v0\.1\.0 \(2026-12-09\)/);
  assert.match(md, /### Features[\s\S]*\*\*ui:\*\* add compare bar \(`1234567`\)/);
  assert.match(md, /### Fixes[\s\S]*handle empty repo \(`abcdef1`\)/);
  assert.match(md, /### Maintenance & Other[\s\S]*clean up styles \(`fedcba9`\)/);
});

test('runRelease bumps package.json, package-lock.json, and prepends CHANGELOG.md across releases', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'topview-release-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: tmp,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });

  try {
    git(['init', '-b', 'main']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'topview', version: '0.0.1' }, null, 2));
    fs.writeFileSync(
      path.join(tmp, 'package-lock.json'),
      JSON.stringify({ name: 'topview', version: '0.0.1', packages: { '': { name: 'topview', version: '0.0.1' } } }, null, 2),
    );
    git(['add', '.']);
    git(['commit', '-m', 'feat: initial graph viewer']);

    const r1 = runRelease({ cwd: tmp, date: new Date('2026-12-09T00:00:00Z') });
    assert.equal(r1.released, true);
    assert.equal(r1.bump, 'minor');
    assert.equal(r1.version, '0.1.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).version, '0.1.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8')).packages[''].version, '0.1.0');

    git(['add', '.']);
    git(['commit', '-m', 'chore(release): v0.1.0 [skip ci]']);
    git(['tag', '-a', 'v0.1.0', '-m', 'v0.1.0']);

    fs.writeFileSync(path.join(tmp, 'file.txt'), 'change');
    git(['add', '.']);
    git(['commit', '-m', 'chore: small cleanup']);

    const r2 = runRelease({ cwd: tmp, date: new Date('2026-12-10T00:00:00Z') });
    assert.equal(r2.released, true);
    assert.equal(r2.bump, 'patch');
    assert.equal(r2.version, '0.1.1');

    const changelog = fs.readFileSync(path.join(tmp, 'CHANGELOG.md'), 'utf8');
    assert.ok(changelog.indexOf('## v0.1.1') < changelog.indexOf('## v0.1.0'), 'newest release should be first');

    // Also verify tag-based versioning when package.json on main stays behind (PR-protected main)
    git(['tag', '-a', 'v0.1.1', '-m', 'v0.1.1']);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'topview', version: '0.0.1' }, null, 2));
    fs.writeFileSync(path.join(tmp, 'feat.txt'), 'new feature');
    git(['add', '.']);
    git(['commit', '-m', 'feat: add tag-based version test']);
    const r3 = runRelease({ cwd: tmp, date: new Date('2026-12-11T00:00:00Z') });
    assert.equal(r3.released, true);
    assert.equal(r3.previousVersion, '0.1.1');
    assert.equal(r3.version, '0.2.0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} tests passed`);
