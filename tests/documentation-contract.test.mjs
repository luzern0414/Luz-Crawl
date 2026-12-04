import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));

test('skill instructions describe social search routes and evidence rules', async () => {
  const [skill, github, workflows] = await Promise.all(['SKILL.md', 'references/github-search.md', 'references/workflows.md']
    .map(file => fs.readFile(path.join(root, file), 'utf8')));
  assert.match(skill, /小红书|xhs/);
  assert.match(skill, /抖音|douyin/);
  assert.match(skill, /references\/github-search\.md/);
  assert.match(github, /GitCN/);
  assert.match(skill, /评论/);
  assert.match(skill, /公开页面/);
  assert.match(workflows, /详情/);
});

test('the skill groups multi-query requests and points to full evidence after one receipt', async () => {
  const [skill, workflows, preflight] = await Promise.all(['SKILL.md', 'references/workflows.md', 'references/preflight.md']
    .map(file => fs.readFile(path.join(root, file), 'utf8')));
  assert.match(skill, /一次 `crawl_preflight\.py run`.*`--query`.*`--url`/);
  assert.match(workflows, /batch --file .*--compact/);
  assert.match(workflows, /batch_file/);
  assert.match(preflight, /一份结果.*批次归档/);
});

test('the skill routes requested visible visits to the extension and requires original pages for evidence', async () => {
  const skill = await fs.readFile(path.join(root, 'SKILL.md'), 'utf8');
  const live = await fs.readFile(path.join(root, 'references/browser-live.md'), 'utf8');
  assert.match(skill, /`live open URL --headed`/);
  assert.match(skill, /`--read 0`.*候选.*原页/);
  assert.match(live, /`405：异常访问`.*`access_denied`/);
});

async function markdownFiles(directory = root) {
  const found = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (['data', 'node_modules', 'browser-extension', '.git'].includes(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await markdownFiles(file));
    else if (entry.name.endsWith('.md')) found.push(file);
  }
  return found;
}

test('every command and option the docs show exists in the CLI', async () => {
  const usage = await new Promise((resolve, reject) => execFile(process.execPath, [path.join(root, 'scripts', 'luz-crawl.mjs'), '--help'], { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  const preflight = await new Promise((resolve, reject) => execFile('python', ['-X', 'utf8', path.join(root, 'scripts', 'crawl_preflight.py'), 'run', '--help'], { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  const missing = [];
  for (const file of await markdownFiles()) {
    const text = await fs.readFile(file, 'utf8');
    for (const [, command] of text.matchAll(/luz-crawl\.mjs\s+([a-z][a-z-]*)/g)) if (!new RegExp(`luz-crawl\\.mjs ${command}\\b`).test(usage)) missing.push(`${path.relative(root, file)}: ${command}`);
    for (const [, flag] of text.matchAll(/crawl_preflight\.py[^\n`]*?\s(--[a-z]+)/g)) if (!preflight.includes(flag)) missing.push(`${path.relative(root, file)}: ${flag}`);
  }
  assert.deepEqual(missing, []);
});

test('relative links in the markdown docs point at files that exist', async () => {
  const broken = [];
  for (const file of await markdownFiles()) {
    const text = await fs.readFile(file, 'utf8');
    for (const [, target] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      const resolved = path.resolve(path.dirname(file), target);
      // Links into a sibling Luz skill resolve only when that skill sits next to this one.
      const exists = (target) => fs.access(target).then(() => true, () => false);
      if (path.relative(root, resolved).startsWith('..') && !(await exists(path.resolve(root, '..', 'Luz-Project')))) continue;
      if (!(await exists(resolved))) broken.push(`${path.relative(root, file)}: ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('the conclusion page and summary share one font stack and the Markdown type block', async () => {
  const css = (await fs.readFile(path.join(root, 'lib', 'formal-report.css'), 'utf8')).replace(/\r\n/g, '\n');
  const block = css.match(/\/\* luz-md-type:start[\s\S]*?\/\* luz-md-type:end \*\//);
  assert.ok(block, 'the stylesheet carries the luz-md-type block');
  // Phone first, then desktop from 768: body 16 and 18, h1 28 and 36, h2 24 and 28, tables 14 and 16.
  assert.match(block[0], /:root \{\s*--md-body: 16px;[^}]*--md-h1: 28px;\s*--md-h2: 24px;[^}]*--md-table: 14px;/);
  assert.match(block[0], /@media \(min-width: 768px\) \{\s*:root \{\s*--md-body: 18px;[^}]*--md-h1: 36px;\s*--md-h2: 28px;[^}]*--md-table: 16px;/);
  const rest = css.replace(block[0], '');
  // Outside the block: one text face on body, no size, line height or font shorthand of its own, no decoration.
  assert.equal((rest.match(/font-family:/g) || []).length, 1);
  assert.doesNotMatch(rest, /font:|font-size:|line-height:/);
  assert.deepEqual([...new Set(css.match(/font-weight:\s*\d+/g).map((value) => value.replace(/\D/g, '')))].sort(), ['400', '600', '700']);
  assert.doesNotMatch(css, /italic|oblique/);
  assert.doesNotMatch(rest, /box-shadow|border-radius|gradient/);
  // Next to a checkout of the shared master, the block is the master byte for byte.
  const master = await fs.readFile(path.join(root, '..', 'Luz-Design', 'references', 'md-type.css'), 'utf8').catch(() => '');
  const copy = master.replace(/\r\n/g, '\n').match(/\/\* luz-md-type:start[\s\S]*?\/\* luz-md-type:end \*\//);
  if (copy) assert.equal(block[0], copy[0]);
});

test('user-facing docs stay focused on function, purpose and operation', async () => {
  const [readme, help] = await Promise.all([
    fs.readFile(path.join(root, 'README.md'), 'utf8'),
    fs.readFile(path.join(root, 'browser-extension', 'help.html'), 'utf8'),
  ]);
  for (const text of [readme, help]) {
    assert.match(text, /功能|作用|能帮你做什么/);
    assert.match(text, /操作|使用|可以这样开口/);
    assert.doesNotMatch(text, /作者：|作者单位|Author:|来源统计|调研来源/);
  }
});

test('the docs describe one output layout: 序号-主题 task folders holding raw/ and the summary html', async () => {
  for (const name of ['SKILL.md', path.join('references', 'evidence.md'), path.join('references', 'workflows.md')]) {
    const text = await fs.readFile(path.join(root, name), 'utf8');
    assert.match(text, /序号-主题|NNN-主题/, name);
    assert.match(text, /raw/, name);
    assert.doesNotMatch(text, /三层|sibling_raw|raw[\/]NNN|raw[\/]爬取总结|散落文件归档/, name);
  }
  // The underscore form is only ever named as the older one that stays readable; it is never the current format.
  for (const name of ['SKILL.md', 'README.md', 'CONTRIBUTING.md', 'CHANGELOG.md', path.join('references', 'evidence.md'), path.join('references', 'workflows.md'), path.join('references', 'preflight.md'), path.join('references', 'install.md'), path.join('agents', 'openai.yaml')]) {
    const text = await fs.readFile(path.join(root, name), 'utf8');
    assert.doesNotMatch(text, /序号_主题/, name);
    for (const line of text.split('\n').filter((line) => /NNN_主题|\d{3}_主题/.test(line))) assert.match(line, /旧|下划线|older|不改名/, `${name}: ${line.slice(0, 80)}`);
  }
  const [evidence, install] = await Promise.all(['references/evidence.md', 'references/install.md'].map(file => fs.readFile(path.join(root, file), 'utf8')));
  assert.match(evidence, /migrate_layout\.py/);
  assert.match(evidence, /序号-主题\.html/);
  assert.match(install, /E:\\Skill输出\\Luz-Crawl/);
});

test('the docs say a project keeps no crawled content: its records go to the state root, its crawl task stays in the Crawl output root', async () => {
  const skill = await fs.readFile(path.join(root, 'SKILL.md'), 'utf8');
  const preflight = await fs.readFile(path.join(root, 'references', 'preflight.md'), 'utf8');
  for (const text of [skill, preflight]) {
    assert.match(text, /状态根/);
    assert.match(text, /crawl\.task_root/);
    assert.doesNotMatch(text, /保存在项目的 `?raw/);
  }
  assert.match(preflight, /00-crawl/);
  assert.match(skill, /状态根登记依据.*页面归档放在.*crawl\.task_root/);
});
