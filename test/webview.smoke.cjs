// Loads the built webview in jsdom with a VS Code API stub that behaves like the real one
// (setState RETURNS the state) and exercises the controls that previously crashed.
const { JSDOM, VirtualConsole } = require('jsdom');
const fs = require('fs');
const path = require('path');
require('tsx/cjs/api').register();
const { loadFixtureGraph } = require('./loadFixture.ts');
const { diffGraphs } = require('../src/graph/diff.ts');

const errors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => errors.push(String(e.message || e)));
vc.on('error', (...a) => errors.push(a.join(' ')));

const dom = new JSDOM('<!DOCTYPE html><body class="vscode-dark"><div id="root"></div></body>', {
  runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc, url: 'http://localhost/',
});
const w = dom.window;
w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
w.DOMMatrixReadOnly = class { constructor() { this.m11 = 1; this.m22 = 1; this.m41 = 0; this.m42 = 0; } };
let state;
w.acquireVsCodeApi = () => ({
  postMessage: () => {},
  getState: () => state,
  setState: (s) => (state = s), // real VS Code returns the state
});
w.eval(fs.readFileSync(path.join(__dirname, '..', 'dist', 'webview.js'), 'utf8'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = () => w.document.querySelectorAll('.tf-node').length;
const fail = (msg) => { console.error('FAIL:', msg, errors.slice(0, 2)); process.exit(1); };

(async () => {
  await wait(50);
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'graph', graph: loadFixtureGraph() } }));
  await wait(300);
  const doc = w.document;
  if (!alive()) fail('nothing rendered after graph message');

  for (const chip of [...doc.querySelectorAll('.chip')]) {
    chip.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await wait(80);
    if (!doc.querySelector('.shell')) fail(`UI unmounted after clicking chip "${chip.textContent.trim()}"`);
  }
  console.log('  ✓ every group chip toggles without crashing');

  const select = doc.querySelector('select');
  for (const opt of [...select.options]) {
    const setter = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, opt.value);
    select.dispatchEvent(new w.Event('change', { bubbles: true }));
    await wait(80);
    if (!doc.querySelector('.shell')) fail(`UI unmounted after selecting directory "${opt.value}"`);
  }
  console.log('  ✓ every directory selection works without crashing');

  // Reset directory back to '*' and toggle chips back on before testing compare mode
  const setter = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value').set;
  setter.call(select, '*');
  select.dispatchEvent(new w.Event('change', { bubbles: true }));
  for (const chip of [...doc.querySelectorAll('.chip.off')]) {
    chip.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  }
  await wait(80);

  // Exercise branch compare mode
  const baseGraph = loadFixtureGraph();
  const targetGraph = loadFixtureGraph();
  const varEnv = targetGraph.nodes.find((n) => n.id === '.|var.environment');
  if (varEnv) varEnv.attrs = { ...varEnv.attrs, default: '"staging"' };
  if (varEnv) varEnv.bodyHash = 'changed-hash';
  const diffGraph = diffGraphs(baseGraph, targetGraph, 'main', 'feature/staging');

  w.dispatchEvent(new w.MessageEvent('message', {
    data: {
      type: 'branches',
      isRepo: true,
      currentBranch: 'feature/staging',
      branches: [
        { name: 'main', kind: 'local', isCurrent: false },
        { name: 'feature/staging', kind: 'local', isCurrent: true },
      ],
    },
  }));
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'graph', graph: diffGraph } }));
  await wait(150);
  if (!doc.querySelector('.compare-bar')) fail('compare bar did not render');
  if (!doc.querySelector('.tf-node.diff-impacted')) fail('impacted nodes did not render in compare mode');

  const filterBtn = doc.querySelector('.filter-diff-btn');
  filterBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await wait(80);
  if (!doc.querySelector('.shell')) fail('UI unmounted after toggling Changes & impact only');
  console.log('  ✓ branch compare bar and impact filtering work without crashing');

  // Exercise plan overlay bar & export menu
  const { applyPlanOverlay } = require('../src/graph/plan.ts');
  const planGraph = applyPlanOverlay(
    loadFixtureGraph(),
    JSON.stringify({
      resource_changes: [
        {
          address: 'dynatrace_alerting.payments',
          module_address: '',
          mode: 'managed',
          type: 'dynatrace_alerting',
          name: 'payments',
          change: { actions: ['update'], before: { name: 'old' }, after: { name: 'new' } },
        },
      ],
    }),
    'tfplan.json',
  );
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'graph', graph: planGraph } }));
  await wait(120);
  if (!doc.querySelector('.plan-bar')) fail('plan overlay bar did not render');
  if (!doc.querySelector('.tf-node.plan-update')) fail('plan-update node did not render');
  doc.querySelector('.export-btn').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await wait(50);
  if (!doc.querySelector('.export-menu')) fail('export menu did not open');
  console.log('  ✓ plan overlay and export menu work without crashing');

  // Exercise search: works even when a node is selected, matches full address/file/attr keys, shows count & hidden matches
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'graph', graph: loadFixtureGraph() } }));
  await wait(120);
  // Pre-select a node via click so search-overrides-selection is tested without jsdom's 0×0 viewport NaN transform in rf.setCenter
  const firstNode = doc.querySelector('.tf-node');
  if (firstNode) firstNode.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await wait(50);
  const searchInput = doc.querySelector('input[type="search"]');
  const inputSetter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
  searchInput.focus();
  inputSetter.call(searchInput, 'dynatrace_alerting.payments');
  searchInput.dispatchEvent(new w.Event('input', { bubbles: true }));
  await wait(200);
  const meta = doc.querySelector('.search-meta');
  if (!meta || !meta.textContent.includes('1/')) fail(`expected search count starting with 1/, got: ${meta?.textContent}`);
  const firstLabel = doc.querySelector('.search-menu .search-item-label');
  if (!firstLabel || firstLabel.textContent !== 'payments') fail(`expected exact address match "payments" ranked first, got: ${firstLabel?.textContent}`);
  if (!doc.querySelector('.search-menu')) fail('search dropdown did not render');
  // Hidden match check: click "Variables & locals" chip to hide it, then search for var.environment
  const varsChip = [...doc.querySelectorAll('.chip')].find((c) => c.textContent.includes('Variables & locals'));
  if (varsChip && !varsChip.classList.contains('off')) varsChip.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await wait(80);
  inputSetter.call(searchInput, 'var.environment');
  searchInput.dispatchEvent(new w.Event('input', { bubbles: true }));
  await wait(200);
  const hiddenSection = doc.querySelector('.search-section')?.textContent;
  if (!hiddenSection || !hiddenSection.includes('Hidden by group/directory filter')) fail(`expected hidden search section for var.environment, got: ${hiddenSection}`);
  console.log('  ✓ search matches address, ranks exact match first, overrides selection, and reports hidden matches');

  if (errors.length) fail('console errors');
  console.log('\nwebview smoke test passed');
  process.exit(0);
})();
