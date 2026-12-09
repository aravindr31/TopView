import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const RELEASE_PREFIX = 'chore(release):';

export function parseCommit(subject, body = '') {
  const trimmed = subject.trim();
  const breaking =
    /(?:^|\n)BREAKING[ -]CHANGE:/i.test(body) || /^[a-z]+(?:\([^)]+\))?!:/i.test(trimmed);

  // Supports both Conventional Commits (`feat: ...`, `feat(ui): ...`) and slash prefixes (`feat/...`)
  const m = trimmed.match(/^([a-z]+)(?:\(([^)]+)\))?!?[:/]\s*(.+)$/i);
  if (m) {
    return {
      type: m[1].toLowerCase(),
      scope: m[2] || null,
      description: m[3].trim(),
      breaking,
      raw: trimmed,
    };
  }
  return {
    type: 'other',
    scope: null,
    description: trimmed,
    breaking,
    raw: trimmed,
  };
}

export function determineBump(commits) {
  let bump = null;
  for (const c of commits) {
    const parsed = typeof c.subject === 'string' ? parseCommit(c.subject, c.body ?? '') : c;
    if (parsed.breaking) return 'major';
    if (parsed.type === 'feat') bump = 'minor';
    else if (!bump) bump = 'patch';
  }
  return bump;
}

export function bumpSemver(version, bump) {
  const m = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`Invalid semver version: ${version}`);
  let major = Number(m[1]);
  let minor = Number(m[2]);
  let patch = Number(m[3]);

  if (bump === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (bump === 'minor') {
    minor += 1;
    patch = 0;
  } else if (bump === 'patch') {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

export function formatChangelogSection(version, dateStr, commits) {
  const breaking = [];
  const features = [];
  const fixes = [];
  const other = [];

  for (const c of commits) {
    const parsed = parseCommit(c.subject, c.body ?? '');
    const short = c.hash ? ` (\`${c.hash.slice(0, 7)}\`)` : '';
    const scope = parsed.scope ? `**${parsed.scope}:** ` : '';
    const line = `- ${scope}${parsed.description}${short}`;
    if (parsed.breaking) breaking.push(line);
    if (parsed.type === 'feat') features.push(line);
    else if (parsed.type === 'fix') fixes.push(line);
    else other.push(line);
  }

  const lines = [`## v${version} (${dateStr})`, ''];
  if (breaking.length) lines.push('### Breaking Changes', '', ...breaking, '');
  if (features.length) lines.push('### Features', '', ...features, '');
  if (fixes.length) lines.push('### Fixes', '', ...fixes, '');
  if (other.length) lines.push('### Maintenance & Other', '', ...other, '');
  return lines.join('\n').trimEnd() + '\n';
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function getLastTag(cwd) {
  try {
    const out = git(cwd, ['tag', '--merged', 'HEAD', '--list', 'v*', '--sort=-v:refname']);
    return out.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

function compareSemver(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function getCommitsSince(cwd, lastTag) {
  const range = lastTag ? `${lastTag}..HEAD` : 'HEAD';
  const raw = git(cwd, ['log', range, '--format=%H%x1f%s%x1f%b%x1e']);
  const commits = [];
  for (const entry of raw.split('\x1e')) {
    const clean = entry.trim();
    if (!clean) continue;
    const [hash, subject, body = ''] = clean.split('\x1f');
    if (!subject || subject.startsWith(RELEASE_PREFIX)) continue;
    commits.push({ hash: hash.trim(), subject: subject.trim(), body: body.trim() });
  }
  return commits;
}

export function runRelease({ cwd = process.cwd(), date = new Date(), dryRun = false } = {}) {
  const pkgPath = path.join(cwd, 'package.json');
  const lockPath = path.join(cwd, 'package-lock.json');
  const changelogPath = path.join(cwd, 'CHANGELOG.md');
  const notesPath = path.join(cwd, 'release-notes.md');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const lastTag = getLastTag(cwd);
  const commits = getCommitsSince(cwd, lastTag);

  if (!commits.length) {
    return { released: false, reason: 'No unreleased commits since last tag', lastTag };
  }

  const bump = determineBump(commits);
  const tagVersion = lastTag ? lastTag.replace(/^v/, '') : null;
  const previousVersion =
    tagVersion && /^\d+\.\d+\.\d+$/.test(tagVersion) && compareSemver(tagVersion, pkg.version) > 0
      ? tagVersion
      : pkg.version;
  const nextVersion = bumpSemver(previousVersion, bump);
  const dateStr = date.toISOString().slice(0, 10);
  const section = formatChangelogSection(nextVersion, dateStr, commits);

  if (!dryRun) {
    pkg.version = nextVersion;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

    if (fs.existsSync(lockPath)) {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      lock.version = nextVersion;
      if (lock.packages && lock.packages['']) {
        lock.packages[''].version = nextVersion;
      }
      fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
    }

    const header = '# Changelog\n\nAll notable changes to TopView are documented here.\n\n';
    let nextChangelog;
    if (fs.existsSync(changelogPath)) {
      const existing = fs.readFileSync(changelogPath, 'utf8');
      const firstSection = existing.indexOf('\n## ');
      if (firstSection !== -1) {
        nextChangelog = existing.slice(0, firstSection + 1) + section + '\n' + existing.slice(firstSection + 1);
      } else {
        nextChangelog = header + section;
      }
    } else {
      nextChangelog = header + section;
    }
    fs.writeFileSync(changelogPath, nextChangelog);
    fs.writeFileSync(notesPath, section);
  }

  return {
    released: true,
    bump,
    previousVersion,
    version: nextVersion,
    tag: `v${nextVersion}`,
    lastTag,
    commitCount: commits.length,
    section,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  const result = runRelease({ dryRun });
  if (process.env.GITHUB_OUTPUT) {
    const out = [
      `released=${result.released}`,
      `version=${result.version ?? ''}`,
      `tag=${result.tag ?? ''}`,
      `bump=${result.bump ?? ''}`,
      'notes_file=release-notes.md',
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, out + '\n');
  }
  console.log(JSON.stringify(result, null, 2));
}
