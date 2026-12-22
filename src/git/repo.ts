import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_TF_FILES = 5000;
const IGNORED_SEGMENT = /(^|\/)(\.terraform|\.terragrunt-cache|node_modules|\.git)(\/|$)/;

export const WORKING_TREE_REF = '__WORKING__';

let configuredGitBin: string | undefined;
let resolvedGitBin: string | undefined;

export function setGitBinary(bin?: string) {
  const next = bin?.trim() || undefined;
  if (next !== configuredGitBin) {
    configuredGitBin = next;
    resolvedGitBin = undefined;
  }
}

async function getGitBin(): Promise<string> {
  if (resolvedGitBin) return resolvedGitBin;
  const candidates = [
    configuredGitBin,
    'git',
    '/opt/homebrew/bin/git',
    '/usr/local/bin/git',
    '/usr/bin/git',
  ].filter((x): x is string => !!x);

  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['--version'], { encoding: 'utf8' });
      resolvedGitBin = bin;
      return bin;
    } catch {
      // try next candidate
    }
  }
  return configuredGitBin ?? 'git';
}

export interface GitRepoInfo {
  gitRoot: string;
  /** Posix path from gitRoot to workspace folder (when workspace is at or inside gitRoot). */
  scopePrefix: string;
  /** Posix path from workspace folder to gitRoot (when gitRoot is nested inside workspace). */
  wsPrefix: string;
}

export interface GitBranchInfo {
  name: string;
  kind: 'local' | 'remote';
  isCurrent: boolean;
}

export interface GitTfFile {
  /** Workspace-relative posix path (matches vscode.workspace.asRelativePath). */
  rel: string;
  /** Git-root-relative posix path. */
  gitPath: string;
  content: string;
}

const toPosix = (p: string) => p.replace(/\\/g, '/');

function assertValidRef(ref: string) {
  if (!ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const git = await getGitBin();
  const { stdout } = await execFileAsync(git, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function gitBatchCatFile(cwd: string, specs: string[]): Promise<Buffer> {
  const git = await getGitBin();
  return new Promise((resolve, reject) => {
    const child = spawn(git, ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => errChunks.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(Buffer.concat(errChunks).toString('utf8') || `git cat-file exited with code ${code}`));
    });
    child.stdin.end(specs.map((s) => `${s}\n`).join(''), 'utf8');
  });
}

export async function discoverGitRepo(probePath: string, wsPath: string = probePath): Promise<GitRepoInfo | null> {
  try {
    const top = (await gitText(probePath, ['rev-parse', '--show-toplevel'])).trim();
    if (!top) return null;
    const [realTop, realWs] = await Promise.all([fs.realpath(top), fs.realpath(wsPath)]);
    const topToWs = toPosix(path.relative(realTop, realWs)).replace(/^\/+|\/+$/g, '');
    if (topToWs === '' || topToWs === '.') {
      return { gitRoot: realTop, scopePrefix: '', wsPrefix: '' };
    }
    if (!topToWs.startsWith('..')) {
      return { gitRoot: realTop, scopePrefix: topToWs, wsPrefix: '' };
    }
    const wsToTop = toPosix(path.relative(realWs, realTop)).replace(/^\/+|\/+$/g, '');
    if (!wsToTop.startsWith('..')) {
      return { gitRoot: realTop, scopePrefix: '', wsPrefix: wsToTop };
    }
    return { gitRoot: realTop, scopePrefix: '', wsPrefix: '' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not a git repository/i.test(msg)) {
      console.warn('[topview] git discovery error:', msg);
    }
    return null;
  }
}

export async function listGitRefs(gitRoot: string): Promise<{ currentBranch: string | null; branches: GitBranchInfo[] }> {
  let currentBranch: string | null = null;
  try {
    const head = (await gitText(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (head && head !== 'HEAD') {
      currentBranch = head;
    } else if (head === 'HEAD') {
      currentBranch = (await gitText(gitRoot, ['rev-parse', '--short', 'HEAD'])).trim() || 'HEAD';
    }
  } catch {
    // Repo with no commits yet
    return { currentBranch: null, branches: [] };
  }

  const raw = await gitText(gitRoot, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:short)%09%(refname)%09%(HEAD)%09%(symref)',
    'refs/heads',
    'refs/remotes',
  ]);

  const branches: GitBranchInfo[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [name, fullRef, headFlag, symref] = line.split('\t');
    if (!name || symref) continue;
    branches.push({
      name,
      kind: fullRef.startsWith('refs/heads/') ? 'local' : 'remote',
      isCurrent: headFlag === '*',
    });
  }

  return { currentBranch, branches };
}

const isTfOrVars = (p: string, includeTfvars: boolean) =>
  p.endsWith('.tf') || (includeTfvars && (p.endsWith('.tfvars') || p.endsWith('.tfvars.json')));

export async function readTfFilesAtRef(
  gitRoot: string,
  scopePrefix: string,
  ref: string,
  wsPrefix = '',
  includeTfvars = false,
): Promise<GitTfFile[]> {
  assertValidRef(ref);
  const git = await getGitBin();
  const args = ['ls-tree', '-r', '-z', '--full-tree', '--name-only', ref];
  if (scopePrefix) args.push('--', scopePrefix);

  const rawTree = await execFileAsync(git, args, {
    cwd: gitRoot,
    encoding: 'buffer',
    maxBuffer: 16 * 1024 * 1024,
  });

  const prefixSlash = scopePrefix ? `${scopePrefix}/` : '';
  const wsPrefixSlash = wsPrefix ? `${wsPrefix}/` : '';
  const entries: { rel: string; gitPath: string }[] = [];

  for (const rawPath of rawTree.stdout.toString('utf8').split('\0')) {
    if (!rawPath || !isTfOrVars(rawPath, includeTfvars)) continue;
    if (IGNORED_SEGMENT.test(rawPath)) continue;
    let rel = rawPath;
    if (prefixSlash) {
      if (!rawPath.startsWith(prefixSlash)) continue;
      rel = rawPath.slice(prefixSlash.length);
    } else if (wsPrefixSlash) {
      rel = `${wsPrefixSlash}${rawPath}`;
    }
    entries.push({ rel, gitPath: rawPath });
    if (entries.length >= MAX_TF_FILES) break;
  }

  if (!entries.length) return [];

  const specs = entries.map((e) => `${ref}:${e.gitPath}`);
  const batch = await gitBatchCatFile(gitRoot, specs);
  const out: GitTfFile[] = [];

  let offset = 0;
  for (const entry of entries) {
    if (offset >= batch.length) break;
    const nl = batch.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = batch.subarray(offset, nl).toString('utf8');
    offset = nl + 1;

    if (header.endsWith(' missing')) continue;
    const parts = header.split(' ');
    const size = Number(parts[parts.length - 1]);
    if (!Number.isFinite(size) || size < 0) break;

    const content = batch.subarray(offset, offset + size).toString('utf8');
    offset += size + 1; // skip trailing LF after object payload
    out.push({ rel: entry.rel, gitPath: entry.gitPath, content });
  }

  return out;
}

export async function readFileAtRef(gitRoot: string, gitPath: string, ref: string): Promise<string | null> {
  assertValidRef(ref);
  try {
    return await gitText(gitRoot, ['cat-file', '-p', `${ref}:${gitPath}`]);
  } catch {
    return null;
  }
}
