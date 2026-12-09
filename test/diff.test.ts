import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverGitRepo, listGitRefs, readFileAtRef, readTfFilesAtRef } from '../src/git/repo';
import { buildGraph } from '../src/graph/build';
import { diffGraphs } from '../src/graph/diff';
import { toMermaid, toPrImpactMarkdown, toSvg } from '../src/graph/export';
import { applyPlanOverlay } from '../src/graph/plan';
import { parseTerraform, parseTerraformFile } from '../src/parser/hcl';
import { parseTfvars } from '../src/parser/tfvars';
import { filterGraph, layoutGraph } from '../webview/graph';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log('  ✓', name);
}

function graphFromFiles(files: Record<string, string>) {
  const blocks = Object.entries(files).flatMap(([rel, content]) =>
    parseTerraform(content, rel, path.posix.dirname(rel)),
  );
  return buildGraph(blocks);
}

async function main() {
  await test('diffGraphs detects added, removed, modified, nested changes, and ignores comments/whitespace', () => {
    const base = graphFromFiles({
      'main.tf': `
        variable "env" { default = "prod" }
        resource "dynatrace_management_zone_v2" "mz" {
          name = "mz-\${var.env}"
        }
        resource "dynatrace_alerting" "alerts" {
          name = "alerts"
          management_zone = dynatrace_management_zone_v2.mz.id
          rules {
            rule {
              delay_in_minutes = 0
            }
          }
        }
        resource "dynatrace_slo_v2" "old_slo" {
          name = "old"
        }
        resource "dynatrace_service_anomalies_v2" "unrelated" {
          scope = "environment"
        }
      `,
    });

    const target = graphFromFiles({
      'main.tf': `
        variable "env" { default = "staging" }
        resource "dynatrace_management_zone_v2" "mz" {
          # comment-only change should not mark modified
          name   =   "mz-\${var.env}"
        }
        resource "dynatrace_alerting" "alerts" {
          name = "alerts"
          management_zone = dynatrace_management_zone_v2.mz.id
          rules {
            rule {
              delay_in_minutes = 5
            }
          }
        }
        resource "dynatrace_slack_notification" "slack" {
          profile = dynatrace_alerting.alerts.id
        }
        resource "dynatrace_service_anomalies_v2" "unrelated" {
          scope = "environment"
        }
      `,
    });

    const diff = diffGraphs(base, target, 'main', 'feature');
    const byId = new Map(diff.nodes.map((n) => [n.id, n]));

    assert.equal(byId.get('.|var.env')?.diff?.status, 'modified');
    assert.deepEqual(byId.get('.|var.env')?.diff?.attrDiffs, [
      { key: 'default', kind: 'changed', before: '"prod"', after: '"staging"' },
    ]);

    // mz has only whitespace/comment change, so it is impacted by var.env, not modified
    assert.equal(byId.get('.|dynatrace_management_zone_v2.mz')?.diff?.status, 'impacted');
    assert.deepEqual(byId.get('.|dynatrace_management_zone_v2.mz')?.diff?.impactedBy, ['.|var.env']);

    // alerts changed inside a nested block (delay_in_minutes 0 -> 5)
    assert.equal(byId.get('.|dynatrace_alerting.alerts')?.diff?.status, 'modified');
    assert.deepEqual(byId.get('.|dynatrace_alerting.alerts')?.diff?.attrDiffs, [
      { key: 'rules.rule.delay_in_minutes', kind: 'changed', before: '0', after: '5' },
    ]);

    assert.equal(byId.get('.|dynatrace_slack_notification.slack')?.diff?.status, 'added');
    assert.equal(byId.get('.|dynatrace_slo_v2.old_slo')?.diff?.status, 'removed');
    assert.equal(byId.get('.|dynatrace_service_anomalies_v2.unrelated')?.diff?.status, 'unchanged');

    const addedEdge = diff.edges.find(
      (e) => e.id === '.|dynatrace_alerting.alerts>.|dynatrace_slack_notification.slack',
    );
    assert.equal(addedEdge?.diffStatus, 'added');

    assert.deepEqual(diff.compare?.counts, {
      added: 1,
      removed: 1,
      modified: 2,
      impacted: 1,
      unchanged: 1,
    });

    // filterGraph with onlyChanged=true and Variables & locals hidden still surfaces mz, alerts, slack, old_slo
    const vis = filterGraph(diff, new Set(['Variables & locals']), '*', true);
    assert.equal(vis.nodes.some((n) => n.id === '.|dynatrace_service_anomalies_v2.unrelated'), false);
    assert.equal(vis.nodes.some((n) => n.id === '.|var.env'), false);
    assert.equal(vis.nodes.some((n) => n.id === '.|dynatrace_management_zone_v2.mz'), true);
    assert.equal(vis.nodes.some((n) => n.id === '.|dynatrace_alerting.alerts'), true);
  });

  await test('removed upstream node marks downstream consumers as impacted', () => {
    const base = graphFromFiles({
      'a.tf': `
        variable "x" { default = "1" }
        output "out" { value = var.x }
      `,
    });
    const target = graphFromFiles({
      'a.tf': `
        output "out" { value = var.x }
      `,
    });
    const diff = diffGraphs(base, target, 'main', 'feat');
    const byId = new Map(diff.nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('.|var.x')?.diff?.status, 'removed');
    assert.equal(byId.get('.|output.out')?.diff?.status, 'impacted');
    assert.deepEqual(byId.get('.|output.out')?.diff?.impactedBy, ['.|var.x']);
  });

  await test('git repo discovery, branch listing, and ref reading work for root and subdirectory workspaces', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teraview-git-'));
    const git = (args: string[]) =>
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
      fs.mkdirSync(path.join(tmp, 'infra', 'modules', 'm'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'infra', 'main.tf'),
        'variable "env" { default = "prod" }\nresource "dynatrace_alerting" "a" { name = var.env }\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'infra', 'modules', 'm', 'mod.tf'),
        'variable "x" { default = "1" }\n',
      );
      git(['add', '.']);
      git(['commit', '-m', 'init']);

      git(['checkout', '-b', 'feature/update']);
      fs.writeFileSync(
        path.join(tmp, 'infra', 'main.tf'),
        'variable "env" { default = "qa" }\nresource "dynatrace_alerting" "a" { name = var.env }\nresource "dynatrace_slo_v2" "s" { name = dynatrace_alerting.a.id }\n',
      );
      git(['add', '.']);
      git(['commit', '-m', 'feature change']);

      const rootRepo = await discoverGitRepo(tmp);
      assert.ok(rootRepo);
      assert.equal(rootRepo.scopePrefix, '');

      const subRepo = await discoverGitRepo(path.join(tmp, 'infra'));
      assert.ok(subRepo);
      assert.equal(subRepo.scopePrefix, 'infra');

      const refs = await listGitRefs(subRepo.gitRoot);
      assert.equal(refs.currentBranch, 'feature/update');
      assert.ok(refs.branches.some((b) => b.name === 'main' && !b.isCurrent));
      assert.ok(refs.branches.some((b) => b.name === 'feature/update' && b.isCurrent));

      const mainFiles = await readTfFilesAtRef(subRepo.gitRoot, subRepo.scopePrefix, 'main');
      const featFiles = await readTfFilesAtRef(subRepo.gitRoot, subRepo.scopePrefix, 'feature/update');
      assert.deepEqual(
        mainFiles.map((f) => f.rel).sort(),
        ['main.tf', 'modules/m/mod.tf'],
      );

      const mainGraph = buildGraph(
        mainFiles.flatMap((f) => parseTerraform(f.content, f.rel, path.posix.dirname(f.rel))),
      );
      const featGraph = buildGraph(
        featFiles.flatMap((f) => parseTerraform(f.content, f.rel, path.posix.dirname(f.rel))),
      );
      const diff = diffGraphs(mainGraph, featGraph, 'main', 'feature/update');
      const byId = new Map(diff.nodes.map((n) => [n.id, n]));
      assert.equal(byId.get('.|var.env')?.diff?.status, 'modified');
      assert.equal(byId.get('.|dynatrace_alerting.a')?.diff?.status, 'impacted');
      assert.equal(byId.get('.|dynatrace_slo_v2.s')?.diff?.status, 'added');

      const rawMain = await readFileAtRef(subRepo.gitRoot, 'infra/main.tf', 'main');
      assert.match(rawMain ?? '', /default = "prod"/);

      // Nested git repo inside a non-git parent workspace folder
      const parentWs = path.dirname(tmp);
      const nestedRepo = await discoverGitRepo(path.join(tmp, 'infra'), parentWs);
      assert.ok(nestedRepo);
      assert.equal(nestedRepo.scopePrefix, '');
      assert.equal(nestedRepo.wsPrefix, path.basename(tmp));
      const nestedFiles = await readTfFilesAtRef(
        nestedRepo.gitRoot,
        nestedRepo.scopePrefix,
        'main',
        nestedRepo.wsPrefix,
      );
      assert.ok(nestedFiles.some((f) => f.rel === `${path.basename(tmp)}/infra/main.tf`));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('cross-module inputs/outputs propagate impact across module boundaries', () => {
    const make = (envDefault: string) =>
      graphFromFiles({
        'main.tf': `
          variable "env" { default = "${envDefault}" }
          module "net" {
            source = "./modules/net"
            env    = var.env
          }
          resource "dynatrace_alerting" "main" {
            name = module.net.zone_id
          }
        `,
        'modules/net/main.tf': `
          variable "env" {}
          resource "dynatrace_management_zone_v2" "zone" {
            name = var.env
          }
          output "zone_id" {
            value = dynatrace_management_zone_v2.zone.id
          }
        `,
      });

    const diff = diffGraphs(make('dev'), make('prod'), 'main', 'feat');
    const byId = new Map(diff.nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('.|var.env')?.diff?.status, 'modified');
    assert.equal(byId.get('.|module.net')?.diff?.status, 'impacted');
    assert.equal(byId.get('modules/net|var.env')?.diff?.status, 'impacted');
    assert.equal(byId.get('modules/net|dynatrace_management_zone_v2.zone')?.diff?.status, 'impacted');
    assert.equal(byId.get('modules/net|output.zone_id')?.diff?.status, 'impacted');
    assert.equal(byId.get('.|dynatrace_alerting.main')?.diff?.status, 'impacted');
  });

  await test('tfvars parser, static diagnostics, plan overlay, and exports work together', () => {
    const parsed = parseTerraformFile(
      `
      provider "dynatrace" { dt_env_url = var.provider_url }
      variable "provider_url" {}
      variable "unused_var" {}
      resource "dynatrace_alerting" "a" {
        for_each        = toset(["one", "two"])
        name            = "a"
        management_zone = dynatrace_management_zone_v2.missing.id
      }
      resource "dynatrace_slack_notification" "s" {
        profile = dynatrace_alerting.a.id
      }
      `,
      'main.tf',
      '.',
    );
    const configRefsByDir = new Map<string, string[]>([['.', parsed.configRefs]]);
    const hclVars = parseTfvars('provider_url = "https://env.example.com"\n', 'prod.tfvars');
    const jsonVars = parseTfvars('{"unused_var": "x"}', 'extra.tfvars.json');
    assert.equal(hclVars.provider_url, '"https://env.example.com"');
    assert.equal(jsonVars.unused_var, '"x"');

    const g = buildGraph(parsed.blocks, {
      configRefsByDir,
      tfvars: {
        '.|var.provider_url': [{ file: 'prod.tfvars', value: hclVars.provider_url }],
      },
    });
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    // provider_url is used in provider block so NOT marked unused
    assert.equal(byId.get('.|var.provider_url')?.diagnostics, undefined);
    assert.equal(byId.get('.|var.unused_var')?.diagnostics?.[0]?.kind, 'unused');
    assert.equal(byId.get('.|dynatrace_alerting.a')?.diagnostics?.[0]?.kind, 'brokenRef');
    assert.equal(g.diagnosticsSummary?.unused, 1);
    assert.equal(g.diagnosticsSummary?.brokenRef, 1);

    const planJson = JSON.stringify({
      resource_changes: [
        {
          address: 'dynatrace_alerting.a["one"]',
          module_address: '',
          mode: 'managed',
          type: 'dynatrace_alerting',
          name: 'a',
          change: { actions: ['update'], before: { name: 'a' }, after: { name: 'b' } },
        },
        {
          address: 'dynatrace_alerting.a["two"]',
          module_address: '',
          mode: 'managed',
          type: 'dynatrace_alerting',
          name: 'a',
          change: { actions: ['delete', 'create'], before: { name: 'a' }, after: { name: 'b' } },
        },
      ],
    });
    const planned = applyPlanOverlay(g, planJson, 'tfplan.json');
    const pById = new Map(planned.nodes.map((n) => [n.id, n]));
    assert.equal(pById.get('.|dynatrace_alerting.a')?.plan?.action, 'replace');
    assert.equal(pById.get('.|dynatrace_alerting.a')?.plan?.instances, 2);
    assert.equal(pById.get('.|dynatrace_slack_notification.s')?.plan?.action, 'impacted');

    const md = toPrImpactMarkdown(planned);
    assert.match(md, /Terraform Plan Impact/);
    assert.match(md, /flowchart LR/);
    const vis = filterGraph(planned, new Set(['Variables & locals']), '*');
    const lay = layoutGraph(vis, planned.groups.map((x) => x.name));
    const mermaid = toMermaid(vis.nodes, vis.edges);
    assert.match(mermaid, /flowchart LR/);
    const svg = toSvg(vis, lay, new Map(planned.groups.map((x) => [x.name, x.color])), false, true);
    assert.match(svg, /^<svg /);
  });

  console.log(`\n${passed} tests passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
