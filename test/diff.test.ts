import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverGitRepo, listGitRefs, readFileAtRef, readTfFilesAtRef } from '../src/git/repo';
import { buildGraph } from '../src/graph/build';
import { diffGraphs } from '../src/graph/diff';
import { applyPlanOverlay } from '../src/graph/plan';
import { parseTerraform, parseTerraformFile } from '../src/parser/hcl';
import { parseTfvars } from '../src/parser/tfvars';
import { filterGraph } from '../webview/graph';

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
    assert.equal(byId.get('.|dynatrace_management_zone_v2.mz')?.diff?.status, 'impacted');
    assert.deepEqual(byId.get('.|dynatrace_management_zone_v2.mz')?.diff?.impactedBy, ['.|var.env']);
    assert.equal(byId.get('.|dynatrace_alerting.alerts')?.diff?.status, 'modified');
    assert.deepEqual(byId.get('.|dynatrace_alerting.alerts')?.diff?.attrDiffs, [
      { key: 'rules.rule.delay_in_minutes', kind: 'changed', before: '0', after: '5' },
    ]);
    assert.equal(byId.get('.|dynatrace_slack_notification.slack')?.diff?.status, 'added');
    assert.equal(byId.get('.|dynatrace_slo_v2.old_slo')?.diff?.status, 'removed');
    assert.equal(byId.get('.|dynatrace_service_anomalies_v2.unrelated')?.diff?.status, 'unchanged');

    const vis = filterGraph(diff, new Set(['Variables & locals']), '*', true);
    assert.equal(vis.nodes.some((n) => n.id === '.|dynatrace_service_anomalies_v2.unrelated'), false);
    assert.equal(vis.nodes.some((n) => n.id === '.|dynatrace_management_zone_v2.mz'), true);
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

  await test('git repo discovery, branch listing, and ref reading work for root, subdirectory, and nested workspaces', async () => {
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

      const subRepo = await discoverGitRepo(path.join(tmp, 'infra'));
      assert.ok(subRepo);
      assert.equal(subRepo.scopePrefix, 'infra');

      const refs = await listGitRefs(subRepo.gitRoot);
      assert.equal(refs.currentBranch, 'feature/update');
      assert.ok(refs.branches.some((b) => b.name === 'main' && !b.isCurrent));

      const mainFiles = await readTfFilesAtRef(subRepo.gitRoot, subRepo.scopePrefix, 'main');
      assert.deepEqual(mainFiles.map((f) => f.rel).sort(), ['main.tf', 'modules/m/mod.tf']);

      const rawMain = await readFileAtRef(subRepo.gitRoot, 'infra/main.tf', 'main');
      assert.match(rawMain ?? '', /default = "prod"/);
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

  await test('tfvars parser and static diagnostics work together', () => {
    const parsed = parseTerraformFile(
      `
      provider "dynatrace" { dt_env_url = var.provider_url }
      variable "provider_url" {}
      variable "unused_var" {}
      resource "dynatrace_alerting" "a" {
        name            = "a"
        management_zone = dynatrace_management_zone_v2.missing.id
      }
      `,
      'main.tf',
      '.',
    );
    const configRefsByDir = new Map<string, string[]>([['.', parsed.configRefs]]);
    const hclVars = parseTfvars('provider_url = "https://env.example.com"\n', 'prod.tfvars');
    assert.equal(hclVars.provider_url, '"https://env.example.com"');

    const g = buildGraph(parsed.blocks, {
      configRefsByDir,
      tfvars: { '.|var.provider_url': [{ file: 'prod.tfvars', value: hclVars.provider_url }] },
    });
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('.|var.provider_url')?.diagnostics, undefined);
    assert.equal(byId.get('.|var.unused_var')?.diagnostics?.[0]?.kind, 'unused');
    assert.equal(byId.get('.|dynatrace_alerting.a')?.diagnostics?.[0]?.kind, 'brokenRef');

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
  });

  console.log(`\n${passed} tests passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
