// 保存時の自動検査 (norminette + Norm (*) 規則) と、ソースごとの波線の色。
// norminette はこの環境に無いことがあるため、偽の実行ファイル (決まった出力を返す) で呼び出し方と結果の反映を確かめる (実物の norminette は未検証)。
// 波線が VS Code の画面でどう見えるかは、stub では検証できない (診断の重大度の割り当てまで)。
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { createContext } from '../src/core/context';
import { diagLevel, isNormDiag } from '../src/core/normseverity';
import { analyzeNormOnSave } from '../src/core/normsave';
import { DEFAULT_SETTINGS, type Context, type Diag, type Settings } from '../src/core/types';
import { detectTools } from '../src/core/tools';
import { Problems } from '../src/ui/diagnostics';
import { NormOnSave } from '../src/ui/normOnSave';
import { Outputs } from '../src/ui/output';
import { Runner } from '../src/ui/runner';

const state = (vscode as unknown as { state: { folders: unknown[]; config: Record<string, unknown>; trusted: boolean; messages: string[]; edits: number } }).state;

const OK_C = '#include <unistd.h>\n\nint\tmain_a(void)\n{\n\treturn (write(1, "a", 1));\n}\n';

function project(overrides: Partial<Settings> = {}, norminetteBody?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-normsave-'));
  fs.writeFileSync(path.join(dir, 'a.c'), OK_C);
  fs.writeFileSync(path.join(dir, 'b.c'), OK_C.replace('main_a', 'main_b'));
  fs.writeFileSync(path.join(dir, 'main.c'), 'int main(void) { return 0; }\n');
  const bin = path.join(dir, '.fakebin');
  fs.mkdirSync(bin);
  const argsFile = path.join(dir, '.norminette-args');
  let norminette: string | undefined;
  if (norminetteBody !== undefined) {
    norminette = path.join(bin, 'norminette');
    fs.writeFileSync(norminette, `#!/bin/sh\necho "$@" >> '${argsFile}'\n${norminetteBody}\n`, { mode: 0o755 });
  }
  const settings: Settings = { ...DEFAULT_SETTINGS, normExclude: ['main.c'], ...overrides, checks: { ...DEFAULT_SETTINGS.checks, ...overrides.checks } };
  const tools = { ...detectTools(), norminette };
  const ctx: Context = createContext({ root: dir, settings, tools, io: { log: () => undefined } });
  return { ctx, dir, argsFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** 渡されたファイルごとに 1 件ずつ norminette の指摘を出す偽物 */
const NORMINETTE_NG = `for f; do
echo "$f: Error!"
echo "Error: TOO_MANY_LINES       (line:   3, col:   1):	Function has more than 25 lines"
done
exit 1`;

test('既定: 保存時の自動検査は ON。色は norminette = error / Norm (*) error = warning / review = information。package.json と一致する', () => {
  assert.equal(DEFAULT_SETTINGS.normOnSave, true);
  assert.deepEqual(
    [DEFAULT_SETTINGS.normSeverityNorminette, DEFAULT_SETTINGS.normSeverityNormExtraError, DEFAULT_SETTINGS.normSeverityNormExtraReview],
    ['error', 'warning', 'information'],
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
    contributes: { configuration: { properties: Record<string, { default: unknown; enum?: string[] }> } };
  };
  const p = pkg.contributes.configuration.properties;
  assert.equal(p['c42checker.norm.onSave'].default, DEFAULT_SETTINGS.normOnSave);
  assert.equal(p['c42checker.norm.severity.norminette'].default, DEFAULT_SETTINGS.normSeverityNorminette);
  assert.equal(p['c42checker.norm.severity.normExtraError'].default, DEFAULT_SETTINGS.normSeverityNormExtraError);
  assert.equal(p['c42checker.norm.severity.normExtraReview'].default, DEFAULT_SETTINGS.normSeverityNormExtraReview);
  for (const k of ['norminette', 'normExtraError', 'normExtraReview']) {
    assert.deepEqual(p[`c42checker.norm.severity.${k}`].enum, ['error', 'warning', 'information', 'hint']);
  }
});

test('diagLevel: norm 系はソースごと (norminette / Norm (*) の error / review) に設定の色。それ以外 (コンパイラなど) は重大度のまま', () => {
  const s = { normSeverityNorminette: 'hint', normSeverityNormExtraError: 'information', normSeverityNormExtraReview: 'error' } as const;
  assert.equal(diagLevel({ source: 'norminette', severity: 'error' }, s), 'hint');
  assert.equal(diagLevel({ source: 'norm-extra', severity: 'error' }, s), 'information');
  assert.equal(diagLevel({ source: 'norm-extra', severity: 'warning' }, s), 'error');
  assert.equal(diagLevel({ source: 'clang', severity: 'error' }, s), 'error');
  assert.equal(diagLevel({ source: 'clang', severity: 'warning' }, s), 'warning');
  assert.equal(diagLevel({ source: 'clang', severity: 'info' }, s), 'information');
  assert.ok(isNormDiag({ source: 'norminette' }) && isNormDiag({ source: 'norm-extra' }) && !isNormDiag({ source: 'clang' }));
});

test('保存したファイルだけを検査する: norminette にはそのファイルだけを渡し、指摘もそのファイルのものだけ。Norm (*) も同様', async () => {
  const { ctx, dir, argsFile, cleanup } = project({}, NORMINETTE_NG);
  try {
    const r = await analyzeNormOnSave(ctx, path.join(dir, 'a.c'));
    assert.deepEqual(r.ran, ['norminette', 'normExtra']);
    assert.equal(fs.readFileSync(argsFile, 'utf8').trim(), 'a.c', 'norminette には保存したファイルだけを渡す');
    const nor = r.diags.filter((d) => d.source === 'norminette');
    assert.equal(nor.length, 1);
    assert.deepEqual([nor[0].file, nor[0].line, nor[0].col], [path.join(dir, 'a.c'), 3, 1]);
    assert.ok(r.diags.some((d) => d.source === 'norm-extra'), '42 ヘッダが無いので Norm (*) の指摘が出る');
    assert.ok(r.diags.every((d) => d.file === path.join(dir, 'a.c')), '他のファイルの指摘は混ざらない');
  } finally {
    cleanup();
  }
});

test('対象外のファイル (normExclude / targetDir の外) は検査しない。norminette が無い / ビューでチェックが外れている検査は、理由を残して実行しない', async () => {
  const p = project({}, NORMINETTE_NG);
  try {
    const excluded = await analyzeNormOnSave(p.ctx, path.join(p.dir, 'main.c'));
    assert.deepEqual([excluded.diags.length, excluded.ran.length], [0, 0]);
    assert.match(excluded.notes[0], /対象外/);
    assert.equal(fs.existsSync(p.argsFile), false, '対象外なら norminette を起動しない');
  } finally {
    p.cleanup();
  }

  const none = project({}, undefined);
  try {
    const r = await analyzeNormOnSave(none.ctx, path.join(none.dir, 'a.c'));
    assert.deepEqual(r.ran, ['normExtra']);
    assert.ok(r.notes.some((n) => n.startsWith('norminette: 見つからない')));
  } finally {
    none.cleanup();
  }

  const off = project({ checks: { ...DEFAULT_SETTINGS.checks, norminette: false, normExtra: false } }, NORMINETTE_NG);
  try {
    const r = await analyzeNormOnSave(off.ctx, path.join(off.dir, 'a.c'));
    assert.deepEqual([r.ran.length, r.diags.length, r.notes.length], [0, 0, 2]);
    assert.equal(fs.existsSync(off.argsFile), false);
  } finally {
    off.cleanup();
  }
});

test('保存時はファイルを書き換えない: normExtra.removeUnusedIncludes が ON でも、使っていない include を消さない', async () => {
  const { ctx, dir, cleanup } = project({ normExtraRemoveUnusedIncludes: true }, 'exit 0');
  try {
    const file = path.join(dir, 'a.c');
    const text = '#include <stdio.h>\n#include <unistd.h>\n\nint\tmain_a(void)\n{\n\treturn (write(1, "a", 1));\n}\n';
    fs.writeFileSync(file, text);
    const r = await analyzeNormOnSave(ctx, file);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.ok(r.diags.some((d) => d.message.includes('unused-include')), '未使用の include は指摘する (消さない)');
  } finally {
    cleanup();
  }
});

type Collection = { entries: Map<string, vscode.Diagnostic[]> };
const entries = (p: Problems) => (p as unknown as { collection: Collection }).collection.entries;

test('Problems: norm 系の波線は、ソースごとに設定の重大度になる。replaceNorm は norm 系だけを入れ替え、コンパイラの診断は残す', () => {
  state.config = { 'c42checker.norm.severity.norminette': 'information', 'c42checker.norm.severity.normExtraError': 'error', 'c42checker.norm.severity.normExtraReview': 'hint' };
  const p = new Problems();
  const f = '/p/a.c';
  const d = (source: string, severity: Diag['severity'], line: number): Diag => ({ file: f, line, col: 1, severity, message: `${source}:${line}`, source });
  p.add([d('clang', 'warning', 1), d('norminette', 'error', 2), d('norm-extra', 'error', 3), d('norm-extra', 'warning', 4)]);
  const sev = () => entries(p).get(f)!.map((x) => [x.source, x.severity]);
  const S = vscode.DiagnosticSeverity;
  assert.deepEqual(sev(), [
    ['c42checker:clang', S.Warning],
    ['c42checker:norminette', S.Information],
    ['c42checker:norm-extra', S.Error],
    ['c42checker:norm-extra', S.Hint],
  ]);

  p.replaceNorm(f, [d('norminette', 'error', 9)]);
  assert.deepEqual(sev(), [
    ['c42checker:clang', S.Warning],
    ['c42checker:norminette', S.Information],
  ]);
  assert.equal((entries(p).get(f)![1].range as unknown as { sl: number }).sl, 8);

  p.replaceNorm(f, []);
  assert.deepEqual(sev(), [['c42checker:clang', S.Warning]], '指摘が無くなれば norm 系の波線だけが消える');
  p.dispose();
});

test('NormOnSave: 保存すると波線が更新され、直して保存し直すと消える。設定 OFF・対象外・未信頼のワークスペースでは何もしない', async () => {
  const { dir, cleanup } = project({}, undefined);
  const bin = path.join(dir, '.fakebin');
  const argsFile = path.join(dir, '.args2');
  // 保存のたびに内容で出力を変える偽 norminette: ファイルに BAD があれば指摘する
  fs.writeFileSync(
    path.join(bin, 'norminette'),
    `#!/bin/sh\necho "$@" >> '${argsFile}'\nfor f; do\nif grep -q BAD "$f"; then echo "$f: Error!"; echo "Error: TOO_MANY_LINES       (line:   2, col:   1):	x"; exit 1; fi\necho "$f: OK!"\ndone\nexit 0`,
    { mode: 0o755 },
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  state.folders = [{ uri: { fsPath: dir } }];
  state.config = { 'c42checker.normExclude': ['main.c'], 'c42checker.checks': { normExtra: false }, 'c42checker.header.autoAdd': false };
  const outputs = new Outputs();
  const problems = new Problems();
  const runner = new Runner(outputs, problems, { text: '' } as unknown as vscode.StatusBarItem);
  const sut = new NormOnSave(outputs, problems, runner);
  const file = path.join(dir, 'a.c');
  const settle = () => new Promise((r) => setTimeout(r, 900));
  try {
    fs.writeFileSync(file, `${OK_C}/* BAD */\n`);
    sut.onSaved({ fileName: file } as vscode.TextDocument);
    await settle();
    assert.equal(entries(problems).get(file)?.length, 1, '指摘が波線になる');
    assert.equal(entries(problems).get(file)![0].source, 'c42checker:norminette');

    fs.writeFileSync(file, OK_C);
    sut.onSaved({ fileName: file } as vscode.TextDocument);
    await settle();
    assert.equal(entries(problems).get(file)?.length, 0, '直して保存し直せば消える');

    // 設定で OFF / .c .h 以外 / 対象外のファイル: norminette を起動しない
    const calls = () => fs.readFileSync(argsFile, 'utf8').trim().split('\n').length;
    const before = calls();
    state.config['c42checker.norm.onSave'] = false;
    sut.onSaved({ fileName: file } as vscode.TextDocument);
    state.config['c42checker.norm.onSave'] = true;
    sut.onSaved({ fileName: path.join(dir, 'README.md') } as vscode.TextDocument);
    state.trusted = false;
    sut.onSaved({ fileName: file } as vscode.TextDocument);
    state.trusted = true;
    await settle();
    assert.equal(calls(), before);
    assert.match((outputs.get("norm (保存時)") as unknown as { text: string }).text, /a\.c: 指摘なし/);
  } finally {
    sut.dispose();
    state.trusted = true;
    process.env.PATH = savedPath;
    cleanup();
  }
});
