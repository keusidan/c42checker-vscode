// 42 ヘッダの自動追加 (保存時)。形式は 42 公式の stdheader と同じ (80 桁・11 行)。
// 実機の VS Code での編集・保存の動き (元に戻せる、カーソル位置など) は、stub では検証できない。
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { createContext } from '../src/core/context';
import { buildHeader, hasHeader, HEADER_LINES, planFileHeader, planHeader, validateHeaderIdentity } from '../src/core/header';
import { normExtra } from '../src/core/normextra';
import { DEFAULT_SETTINGS, type Settings } from '../src/core/types';
import { Problems } from '../src/ui/diagnostics';
import { NormOnSave } from '../src/ui/normOnSave';
import { Outputs } from '../src/ui/output';
import { Runner } from '../src/ui/runner';

type Stub = { folders: unknown[]; config: Record<string, unknown>; messages: string[]; edits: number; trusted: boolean };
const state = (vscode as unknown as { state: Stub }).state;

const NOW = new Date(2026, 11, 9, 7, 5, 3);
const USER = 'jdoe';
const MAIL = 'jdoe@student.42tokyo.jp';
const BODY = '#include <unistd.h>\n\nint\tmain_a(void)\n{\n\treturn (write(1, "a", 1));\n}\n';

test('buildHeader: 42 公式 (stdheader) と同じ 11 行・各 80 桁。ファイル名・By・Created・Updated の位置', () => {
  const h = buildHeader('main.c', USER, MAIL, NOW);
  const lines = h.split('\n');
  assert.equal(lines.length, HEADER_LINES + 1);
  assert.ok(lines.slice(0, HEADER_LINES).every((l) => l.length === 80 && l.startsWith('/*') && l.endsWith('*/')));
  assert.equal(lines[0], '/* ' + '*'.repeat(74) + ' */');
  assert.equal(lines[10], lines[0]);
  assert.equal(lines[2], '/*' + ' '.repeat(56) + ':::      ::::::::   */');
  assert.equal(lines[3], '/*   main.c' + ' '.repeat(45) + ':+:      :+:    :+:   */');
  assert.match(lines[5], /^\/\*   By: jdoe <jdoe@student\.42tokyo\.jp>\s+\+#\+  \+:\+       \+#\+        \*\/$/);
  assert.match(lines[7], /^\/\*   Created: 2026\/12\/09 07:05:03 by jdoe\s+#\+#    #\+#\s+\*\/$/);
  assert.match(lines[8], /^\/\*   Updated: 2026\/12\/09 07:05:03 by jdoe\s+###   ########\.fr\s+\*\/$/);
  assert.ok(hasHeader(h + BODY));
});

test('生成したヘッダは、Norm (*) の 42header 規則で指摘されない (By / Created / Updated を読め、学生メールで、日時が正しい)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-hdr-'));
  try {
    const file = path.join(dir, 'a.c');
    fs.writeFileSync(file, buildHeader('a.c', USER, MAIL, new Date()) + '\n' + BODY);
    const findings = normExtra({
      root: dir,
      files: [file],
      allSources: [file],
      allHeaders: [],
      includeDirs: [],
      disabled: new Set(),
      shortNames: new Set(),
    });
    assert.deepEqual(findings.filter((f) => f.rule === '42header'), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateHeaderIdentity: 未設定・形式不正は理由を返す。正しければ undefined', () => {
  assert.equal(validateHeaderIdentity(USER, MAIL), undefined);
  assert.match(validateHeaderIdentity('', MAIL)!, /c42checker\.header\.user が設定されていません/);
  assert.match(validateHeaderIdentity('', '')!, /header\.user \/ c42checker\.header\.mail/);
  assert.match(validateHeaderIdentity('JDoe', MAIL)!, /login "JDoe" の形式が不正/);
  assert.match(validateHeaderIdentity('j doe', MAIL)!, /形式が不正/);
  assert.match(validateHeaderIdentity('marvin', 'marvin@42.fr')!, /marvin/);
  assert.match(validateHeaderIdentity(USER, 'jdoe@gmail.com')!, /学生メール/);
  assert.match(validateHeaderIdentity(USER, 'jdoe@student.42tokyo.jp ')!, /学生メール/);
  assert.match(validateHeaderIdentity('a'.repeat(30), 'a'.repeat(20) + '@student.42tokyo.jp')!, /収まる長さ/);
});

test('planHeader: ヘッダがあれば何もしない (日時も更新しない)。無ければ追加。設定が不正なら error (何も返さない)', () => {
  const withHeader = buildHeader('a.c', USER, MAIL, NOW) + BODY;
  assert.deepEqual(planHeader(withHeader, '/p/a.c', USER, MAIL, new Date()), { status: 'present' });
  const add = planHeader(BODY, '/p/a.c', USER, MAIL, NOW);
  assert.equal(add.status, 'add');
  assert.equal(add.status === 'add' && add.header, buildHeader('a.c', USER, MAIL, NOW));
  const err = planHeader(BODY, '/p/a.c', '', '', NOW);
  assert.equal(err.status, 'error');
  assert.match(err.status === 'error' ? err.message : '', /42 ヘッダを追加できません/);
  // ヘッダがあれば、設定が空でもエラーにしない (追加しないため)
  assert.equal(planHeader(withHeader, '/p/a.c', '', '', NOW).status, 'present');
});

function project(settings: Partial<Settings>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-hdrfile-'));
  fs.writeFileSync(path.join(dir, 'a.c'), BODY);
  fs.writeFileSync(path.join(dir, 'main.c'), 'int main(void) { return 0; }\n');
  const ctx = createContext({ root: dir, settings: { ...DEFAULT_SETTINGS, normExclude: ['main.c'], headerUser: USER, headerMail: MAIL, ...settings }, io: { log: () => undefined } });
  return { ctx, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('planFileHeader: header.autoAdd が OFF / 対象外 (main.c) は skip。対象のファイルだけ計画する', () => {
  const p = project({});
  try {
    assert.equal(planFileHeader(p.ctx, path.join(p.dir, 'a.c'), NOW).status, 'add');
    assert.equal(planFileHeader(p.ctx, path.join(p.dir, 'main.c'), NOW).status, 'skip');
    const off = project({ headerAutoAdd: false });
    try {
      assert.equal(planFileHeader(off.ctx, path.join(off.dir, 'a.c'), NOW).status, 'skip');
    } finally {
      off.cleanup();
    }
    const bad = project({ headerUser: '' });
    try {
      assert.equal(planFileHeader(bad.ctx, path.join(bad.dir, 'a.c'), NOW).status, 'error');
    } finally {
      bad.cleanup();
    }
  } finally {
    p.cleanup();
  }
});

type Collection = { entries: Map<string, vscode.Diagnostic[]> };
const entries = (p: Problems) => (p as unknown as { collection: Collection }).collection.entries;
const text = (o: Outputs, name: string) => (o.get(name) as unknown as { text: string }).text;

function setupUi(dir: string, config: Record<string, unknown>) {
  state.folders = [{ uri: { fsPath: dir } }];
  state.config = { 'c42checker.normExclude': ['main.c'], 'c42checker.norm.onSave': false, ...config };
  state.messages = [];
  state.edits = 0;
  const outputs = new Outputs();
  const problems = new Problems();
  const runner = new Runner(outputs, problems, { text: '' } as unknown as vscode.StatusBarItem);
  const sut = new NormOnSave(outputs, problems, runner);
  return { outputs, problems, sut };
}
const settle = () => new Promise((r) => setTimeout(r, 900));

test('保存時: ヘッダが無ければ先頭に追加して保存し直す (保存し直しのイベントでは、もう追加しない)。既存のヘッダは触らない', async () => {
  const p = project({});
  const file = path.join(p.dir, 'a.c');
  const { sut, outputs } = setupUi(p.dir, { 'c42checker.header.user': USER, 'c42checker.header.mail': MAIL });
  try {
    const doc: Record<string, unknown> = { fileName: file, uri: vscode.Uri.file(file), isDirty: false };
    let saves = 0;
    doc.save = async () => {
      saves++;
      sut.onSaved(doc as unknown as vscode.TextDocument); // 保存すると、保存のイベントがまた来る
      return true;
    };
    sut.onSaved(doc as unknown as vscode.TextDocument);
    await settle();
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.endsWith(BODY));
    assert.match(after, /^\/\* \*{74} \*\/\n/);
    assert.match(after, /By: jdoe <jdoe@student\.42tokyo\.jp>/);
    assert.deepEqual([state.edits, saves], [1, 1], '追加は 1 回だけ (2 回目の保存イベントでは、ヘッダがあるので何もしない)');
    assert.match(text(outputs, 'norm (保存時)'), /42 ヘッダを追加しました/);
    assert.deepEqual(state.messages, []);

    // 除外されたファイル (main.c) には追加しない
    const main = path.join(p.dir, 'main.c');
    sut.onSaved({ fileName: main, uri: vscode.Uri.file(main), isDirty: false, save: async () => true } as unknown as vscode.TextDocument);
    await settle();
    assert.equal(fs.readFileSync(main, 'utf8'), 'int main(void) { return 0; }\n');
    assert.equal(state.edits, 1);
  } finally {
    sut.dispose();
    p.cleanup();
  }
});

test('保存時: login / メールが未設定・不正なら、何も書かず、エラー通知と 1 行目の波線を出す。設定して保存し直せば消える', async () => {
  const p = project({});
  const file = path.join(p.dir, 'a.c');
  const { sut, problems, outputs } = setupUi(p.dir, { 'c42checker.header.user': '', 'c42checker.header.mail': MAIL });
  try {
    const doc = { fileName: file, uri: vscode.Uri.file(file), isDirty: false, save: async () => true } as unknown as vscode.TextDocument;
    sut.onSaved(doc);
    await settle();
    assert.equal(fs.readFileSync(file, 'utf8'), BODY, '何も書かない');
    assert.equal(state.edits, 0);
    assert.equal(state.messages.length, 1);
    assert.match(state.messages[0], /a\.c: 42 ヘッダを追加できません: c42checker\.header\.user が設定されていません/);
    const d = entries(problems).get(file)!;
    assert.equal(d.length, 1);
    assert.deepEqual([d[0].source, d[0].severity, (d[0].range as unknown as { sl: number }).sl], ['c42checker:header', vscode.DiagnosticSeverity.Error, 0]);
    assert.match(text(outputs, 'norm (保存時)'), /42 ヘッダを追加できません/);

    // メールの形式が不正でも同じ
    state.config['c42checker.header.user'] = USER;
    state.config['c42checker.header.mail'] = 'jdoe@gmail.com';
    state.messages = [];
    sut.onSaved(doc);
    await settle();
    assert.equal(fs.readFileSync(file, 'utf8'), BODY);
    assert.match(state.messages[0], /学生メール/);

    // 直せば、波線が消えて、ヘッダが追加される
    state.config['c42checker.header.mail'] = MAIL;
    const live = { ...(doc as unknown as Record<string, unknown>) };
    live.save = async () => {
      sut.onSaved(live as unknown as vscode.TextDocument);
      return true;
    };
    sut.onSaved(live as unknown as vscode.TextDocument);
    await settle();
    assert.ok(hasHeader(fs.readFileSync(file, 'utf8')));
    assert.equal(entries(problems).get(file)?.length, 0, 'header の波線が消える');
  } finally {
    sut.dispose();
    p.cleanup();
  }
});

test('保存時: 保存後に編集中 (isDirty) なら追加しない (未保存の編集を、勝手に保存しない)。header.autoAdd が OFF なら、何もしない', async () => {
  const p = project({});
  const file = path.join(p.dir, 'a.c');
  const { sut } = setupUi(p.dir, { 'c42checker.header.user': USER, 'c42checker.header.mail': MAIL });
  try {
    let saved = false;
    sut.onSaved({ fileName: file, uri: vscode.Uri.file(file), isDirty: true, save: async () => ((saved = true), true) } as unknown as vscode.TextDocument);
    await settle();
    assert.deepEqual([state.edits, saved, fs.readFileSync(file, 'utf8')], [0, false, BODY]);

    state.config['c42checker.header.autoAdd'] = false;
    sut.onSaved({ fileName: file, uri: vscode.Uri.file(file), isDirty: false, save: async () => true } as unknown as vscode.TextDocument);
    await settle();
    assert.equal(state.edits, 0);
  } finally {
    sut.dispose();
    p.cleanup();
  }
});
