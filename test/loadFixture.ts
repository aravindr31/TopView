import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { buildGraph } from '../src/graph/build';
import { parseTerraform } from '../src/parser/hcl';

export const fixtureRoot = path.join(__dirname, '..', 'fixtures', 'sample');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tf') ? [p] : [];
  });
}

export function loadFixtureGraph() {
  const blocks = walk(fixtureRoot).flatMap((f) => {
    const rel = path.relative(fixtureRoot, f).split(path.sep).join('/');
    return parseTerraform(readFileSync(f, 'utf8'), rel, path.posix.dirname(rel));
  });
  return buildGraph(blocks);
}
