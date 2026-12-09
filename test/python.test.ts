// Python 対応 (autotyping / flake8 / mypy)。flake8 / mypy は実物を使う。autotyping はこの環境に無いことがあるため、
// 偽の実行ファイルで「書き換え・退避・失敗時の復元・未保存の skip」の挙動だけを確かめる (実物の autotyping は未検証)。
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { createContext } from '../src/core/context';
import { parseFlake8, parseMypy } from '../src/core/parse';
import { runPipeline, runStep } from '../src/core/pipeline';
import { stepById } from '../src/core/steps';
import { detectTools, findOnPath } from '../src/core/tools';
import { DEFAULT_CHECKS, DEFAULT_SETTINGS, type Context, type Settings, type Tools } from '../src/core/types';

function project(files: Record<string, string>, overrides: Partial<Settings> = {}, tools?: Tools, isFileDirty?: (p: string) => boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-py-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const settings: Settings = { ...DEFAULT_SETTINGS, ...overrides, checks: { ...DEFAULT_SETTINGS.checks } };
  const ctx = createContext({ root: dir, settings, tools: tools ?? detectTools(), io: { log() {} }, isFileDirty });
  return { ctx, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function fakeTool(dir: string, name: string, body: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

test('Python の項目の既定: autotyping は OFF (ソースを書き換える)、flake8 / mypy は ON。package.json の既定と一致する', () => {
  assert.equal(DEFAULT_CHECKS.autotyping, false);
  assert.equal(DEFAULT_CHECKS.flake8, true);
  assert.equal(DEFAULT_CHECKS.mypy, true);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
    contributes: { configuration: { properties: Record<string, { default: unknown }> } };
  };
  assert.deepEqual(pkg.contributes.configuration.properties['c42checker.checks'].default, DEFAULT_CHECKS);
  const p = pkg.contributes.configuration.properties;
  assert.equal(p['c42checker.python.strict'].default, DEFAULT_SETTINGS.pythonStrict);
  assert.deepEqual(p['c42checker.python.exclude'].default, DEFAULT_SETTINGS.pythonExclude);
  assert.equal(p['c42checker.python.autotypingProfile'].default, DEFAULT_SETTINGS.pythonAutotypingProfile);
  assert.equal(p['c42checker.python.autotypingGuessNames'].default, DEFAULT_SETTINGS.pythonAutotypingGuessNames);
});

test('parseFlake8: 全て error。相対パスは baseDir で解決する', () => {
  const d = parseFlake8("/p/a.py:3:1: F401 'os' imported but unused\n/p/a.py:9:80: E501 line too long\nnoise\n", '/p');
  assert.equal(d.length, 2);
  assert.deepEqual([d[0].file, d[0].line, d[0].col, d[0].severity], ['/p/a.py', 3, 1, 'error']);
  assert.ok(d[0].message.startsWith('F401'));
  assert.equal(parseFlake8('a.py:1:1: W391 blank line at end of file\n', '/p')[0].file, path.resolve('/p', 'a.py'));
});

test('parseMypy: error / note / 桁の無い行', () => {
  const out = 'a.py:3:5: error: Function is missing a return type annotation  [no-untyped-def]\na.py:3:5: note: Use "-> None"\nb.py:7: error: Incompatible types  [assignment]\nFound 2 errors\n';
  const d = parseMypy(out, '/p');
  assert.equal(d.length, 3);
  assert.deepEqual([d[0].line, d[0].col, d[0].severity], [3, 5, 'error']);
  assert.equal(d[1].severity, 'info');
  assert.deepEqual([d[2].line, d[2].col], [7, 1]);
});

test('Python のみのプロジェクト: C 向けの項目は skip、準備は通る。.py が無ければ Python の項目は skip', async () => {
  const { ctx, cleanup } = project({ 'a.py': 'x: int = 1\n' });
  assert.equal(ctx.pySources.length, 1);
  assert.equal((await runStep(ctx, stepById('valgrind'))).status, 'skip');
  assert.equal((await runStep(ctx, stepById('norminette'))).status, 'skip');
  cleanup();
  const empty = project({ 'README.md': 'x' });
  for (const id of ['autotyping', 'flake8', 'mypy'] as const) assert.equal((await runStep(empty.ctx, stepById(id))).status, 'skip', id);
  empty.cleanup();
});

test('flake8 / mypy (実物): 注釈の無い関数と未使用 import は fail。直せば pass。strict を切ると注釈なしでも mypy は pass。exclude で skip', async (t) => {
  if (!findOnPath('flake8') || !findOnPath('mypy')) return t.skip('flake8 / mypy が PATH に無い');
  const bad = 'import os\n\n\ndef add(a, b):\n    return a + b\n';
  const p = project({ 'bad.py': bad });
  const fl = await runStep(p.ctx, stepById('flake8'));
  assert.equal(fl.status, 'fail');
  assert.ok(fl.diags.some((d) => d.message.startsWith('F401') && d.line === 1));
  const my = await runStep(p.ctx, stepById('mypy'));
  assert.equal(my.status, 'fail');
  assert.ok(my.diags.some((d) => d.severity === 'error' && d.message.includes('no-untyped-def')));

  fs.writeFileSync(path.join(p.dir, 'bad.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n');
  const fixed = createContext({ root: p.dir, settings: { ...DEFAULT_SETTINGS }, tools: detectTools(), io: { log() {} } });
  assert.equal((await runStep(fixed, stepById('flake8'))).status, 'pass');
  assert.equal((await runStep(fixed, stepById('mypy'))).status, 'pass');

  fs.writeFileSync(path.join(p.dir, 'bad.py'), 'def add(a, b):\n    return a + b\n');
  const lax = createContext({ root: p.dir, settings: { ...DEFAULT_SETTINGS, pythonStrict: false }, tools: detectTools(), io: { log() {} } });
  assert.equal((await runStep(lax, stepById('mypy'))).status, 'pass');
  const excl = createContext({ root: p.dir, settings: { ...DEFAULT_SETTINGS, pythonExclude: ['bad.py'] }, tools: detectTools(), io: { log() {} } });
  assert.equal((await runStep(excl, stepById('flake8'))).status, 'skip');
  p.cleanup();
});

test('autotyping (偽の実行ファイル): 書き換えて退避し、失敗時は元に戻し、未保存のファイルは触らず skip', async () => {
  const src = 'def f():\n    pass\n';
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-pybin-'));
  const ok = fakeTool(bin, 'autotyping_ok', `for last; do :; done\nsed 's/def f():/def f() -> None:/' "$last" > "$last.tmp" && mv "$last.tmp" "$last"\necho "Finished codemodding 1 files!" >&2`);
  const ng = fakeTool(bin, 'autotyping_ng', `for last; do :; done\nsed 's/def f():/def f() -> BROKEN:/' "$last" > "$last.tmp" && mv "$last.tmp" "$last"\nexit 1`);

  const a = project({ 'a.py': src }, {}, { autotyping: ok });
  const r = await runStep(a.ctx, stepById('autotyping'));
  assert.equal(r.status, 'pass');
  assert.match(fs.readFileSync(path.join(a.dir, 'a.py'), 'utf8'), /-> None/);
  assert.equal(fs.readFileSync(path.join(a.dir, '.c42checker/autotyping-backup/a.py'), 'utf8'), src);
  a.cleanup();

  const b = project({ 'a.py': src }, {}, { autotyping: ng });
  assert.equal((await runStep(b.ctx, stepById('autotyping'))).status, 'fail');
  assert.equal(fs.readFileSync(path.join(b.dir, 'a.py'), 'utf8'), src, '失敗したら元に戻る');
  b.cleanup();

  const c = project({ 'a.py': src }, {}, { autotyping: ok }, () => true);
  assert.equal((await runStep(c.ctx, stepById('autotyping'))).status, 'skip');
  assert.equal(fs.readFileSync(path.join(c.dir, 'a.py'), 'utf8'), src, '未保存のファイルは触らない');
  c.cleanup();
  fs.rmSync(bin, { recursive: true, force: true });
});

test('パイプライン: autotyping → flake8 → mypy の順。注釈を挿入した後に strict の mypy が通る', async (t) => {
  if (!findOnPath('flake8') || !findOnPath('mypy')) return t.skip('flake8 / mypy が PATH に無い');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-pybin-'));
  const ok = fakeTool(bin, 'autotyping_ok', `for last; do :; done\nsed 's/def f():/def f() -> None:/' "$last" > "$last.tmp" && mv "$last.tmp" "$last"`);
  const p = project({ 'a.py': 'def f():\n    pass\n' }, {}, { ...detectTools(), autotyping: ok });
  const report = await runPipeline(p.ctx as Context, { selected: ['mypy', 'flake8', 'autotyping'] });
  assert.deepEqual(report.results.map((r) => r.id), ['prepare', 'autotyping', 'flake8', 'mypy']);
  assert.ok(report.ok, JSON.stringify(report.stoppedAt));
  p.cleanup();
  fs.rmSync(bin, { recursive: true, force: true });
});
