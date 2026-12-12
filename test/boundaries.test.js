// test/boundaries.test.js — architectural module boundary and dependency isolation checks
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Single list of domain modules — update when adding or removing domains
const TERRITORIES = ['polls'];

function collectJs(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) out.push(...collectJs(path.relative(ROOT, p)));
    else if (entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function assertClean(dir, forbiddenPatterns, label) {
  const hits = [];
  for (const file of collectJs(dir)) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(code)) hits.push(`${path.relative(ROOT, file)} violated ${pattern}`);
    }
  }
  assert.deepEqual(hits, [], `${label}: boundary violations found`);
}

test('frame/ does not depend on domain modules, transport, Date, or setTimeout', () => {
  const domainRe = new RegExp(`require\\(['"][^'"]*(${TERRITORIES.join('|')})`, 'i');
  assertClean('frame', [
    domainRe,
    /require\(['"][^'"]*transport/,
    /\bnew Date\b|\bDate\.now\b|\bsetTimeout\b|\bsetInterval\b/,
  ], 'frame/');
});

test('domain modules do not depend on process-tree, transport, world/, Date, Math.random, process.env, or fetch', () => {
  for (const dir of TERRITORIES) {
    assertClean(dir, [
      /frame\/process-tree/,
      /require\(['"][^'"]*(transport|world)\//,
      /\bnew Date\b|\bDate\.now\b|\bMath\.random\b|\bprocess\.env\b|\bfetch\(/,
    ], dir);
  }
});

test('domain modules do not import each other directly', () => {
  for (const dir of TERRITORIES) {
    const others = TERRITORIES.filter(t => t !== dir);
    if (!others.length) continue;
    const re = new RegExp(`require\\(['"][^'"]*(${others.join('|')})`);
    assertClean(dir, [re], `${dir} -> sibling`);
  }
});

test('transport/ does not depend on domain modules or process-tree', () => {
  const re = new RegExp(`require\\(['"][^'"]*(${TERRITORIES.join('|')}|frame\\/process-tree)`);
  assertClean('transport', [re], 'transport/');
});

test('world/ does not depend on domain modules', () => {
  const re = new RegExp(`require\\(['"][^'"]*(${TERRITORIES.join('|')})`);
  assertClean('world', [re], 'world/');
});

test('components/ does not depend on domain modules, transport, world/, Date, or setTimeout', () => {
  const domainRe = new RegExp(`require\\(['"][^'"]*(${TERRITORIES.join('|')})`, 'i');
  assertClean('components', [
    domainRe,
    /require\(['"][^'"]*(transport|world)\//,
    /\bnew Date\b|\bDate\.now\b|\bsetTimeout\b|\bsetInterval\b/,
  ], 'components/');
});
