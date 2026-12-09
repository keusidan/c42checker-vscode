// 足りないツールの導入手順の案内 (標準の出力 = ログ と、ウィンドウ = 通知)。コマンドの中身は、この環境では実行して確かめていない。
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { createContext } from '../src/core/context';
import { installGuide, missingForChecks, missingTools, TOOL_GUIDES } from '../src/core/guide';
import { runStep } from '../src/core/pipeline';
import { stepById } from '../src/core/steps';
import { INSTALL_HINTS } from '../src/core/tools';
import { DEFAULT_SETTINGS, type Tools } from '../src/core/types';
import { Problems } from '../src/ui/diagnostics';
import { NormOnSave } from '../src/ui/normOnSave';
import { Outputs } from '../src/ui/output';
import { Runner } from '../src/ui/runner';

type Stub = { folders: unknown[]; config: Record<string, unknown>; messages: string[]; trusted: boolean; warnChoice?: string };
const state = (vscode as unknown as { state: Stub }).state;
const text = (o: Outputs, name: string) => (o.get(name) as unknown as { text: string }).text;

const BODY = '#include <unistd.h>\n\nint\tmain_a(void)\n{\n\treturn (write(1, "a", 1));\n}\n';

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-guide-'));
  fs.writeFileSync(path.join(dir, 'a.c'), BODY);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('全てのツールに導入手順がある (INSTALL_HINTS と同じ一覧)。pipx のツールは pipx で入れる', () => {
  assert.deepEqual(Object.keys(TOOL_GUIDES).sort(), Object.keys(INSTALL_HINTS).sort());
  for (const k of ['norminette', 'cFormatter', 'flake8', 'mypy', 'autotyping'] as const) assert.ok(TOOL_GUIDES[k].pipx, k);
  assert.ok(!TOOL_GUIDES.cc.pipx);
});

test('installGuide: OS ごとのコマンドを番号つきで出す。pipx のツールがあるときだけ pipx の手順を添える。空なら無いと伝える', () => {
  const linux = installGuide(['norminette', 'cc', 'norminette'], 'linux');
  assert.match(linux, /導入手順 \(Linux\)/);
  assert.match(linux, /次の 2 個のツール/, '重複は除く');
  assert.match(linux, /1\. norminette/);
  assert.match(linux, /\$ pipx install norminette/);
  assert.match(linux, /2\. clang/);
  assert.match(linux, /sudo apt install clang/);
  assert.match(linux, /\[pipx が無い場合\]/);
  assert.match(linux, /pipx ensurepath/);
  assert.match(linux, /もう一度 c42checker を実行/);

  const mac = installGuide(['cc', 'tidy'], 'darwin');
  assert.match(mac, /導入手順 \(macOS\)/);
  assert.match(mac, /xcode-select --install/);
  assert.match(mac, /brew install llvm/);
  assert.doesNotMatch(mac, /apt install/);
  assert.doesNotMatch(mac, /pipx/, 'pipx のツールが無ければ pipx の手順は出さない');

  assert.match(installGuide([], 'linux'), /ありません/);
});

test('未インストールで skip した項目は、どのツールかを結果に持つ。ソースが無いなどの別の理由の skip は持たない', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-guide-step-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.c'), BODY);
    const tools: Tools = {};
    const ctx = createContext({ root: dir, settings: { ...DEFAULT_SETTINGS, normExclude: [] }, tools, io: { log: () => undefined } });
    const r = await runStep(ctx, stepById('norminette'));
    assert.deepEqual([r.status, r.missingTool], ['skip', 'norminette']);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'c42-guide-empty-'));
    try {
      const c2 = createContext({ root: empty, settings: DEFAULT_SETTINGS, tools: { norminette: '/bin/true' }, io: { log: () => undefined } });
      const r2 = await runStep(c2, stepById('norminette'));
      assert.deepEqual([r2.status, r2.missingTool], ['skip', undefined]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
    assert.deepEqual(missingTools([r, { status: 'pass' }, { status: 'skip', missingTool: 'norminette' }, { status: 'skip', missingTool: 'cc' }]), ['norminette', 'cc']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missingForChecks: チェックを入れた項目が使うツールのうち、見つかっていないものだけ', () => {
  const checks = { ...DEFAULT_SETTINGS.checks, norminette: true, flake8: false, cFormatter: false };
  const keys = missingForChecks({ checks }, { cc: '/usr/bin/clang' });
  assert.ok(keys.includes('norminette'));
  assert.ok(!keys.includes('cc'), '見つかっているツールは入れない');
  assert.ok(!keys.includes('flake8'), 'チェックが外れた項目のツールは入れない');
  assert.equal(new Set(keys).size, keys.length);
});

test('保存時: norminette が無ければ、導入手順をログに書き、ウィンドウで知らせる (同じ案内は 1 セッションに 1 回)。.gitignore に .c42checker/ も追記する', async () => {
  const p = project();
  const file = path.join(p.dir, 'a.c');
  const savedPath = process.env.PATH;
  const savedHome = process.env.HOME;
  process.env.PATH = p.dir; // norminette が見つからない状態
  process.env.HOME = p.dir; // macOS は PATH に ~/.local/bin などを足して探すため、そこも空にする
  state.folders = [{ uri: { fsPath: p.dir } }];
  state.config = { 'c42checker.header.autoAdd': false, 'c42checker.checks': { normExtra: false } };
  state.messages = [];
  state.warnChoice = undefined;
  const outputs = new Outputs();
  const problems = new Problems();
  const sut = new NormOnSave(outputs, problems, new Runner(outputs, problems, { text: '' } as unknown as vscode.StatusBarItem));
  const settle = () => new Promise((r) => setTimeout(r, 900));
  try {
    const doc = { fileName: file, uri: vscode.Uri.file(file), isDirty: false, save: async () => true } as unknown as vscode.TextDocument;
    sut.onSaved(doc);
    await settle();
    assert.equal(state.messages.length, 1);
    assert.match(state.messages[0], /保存時の検査のために必要なツールが見つかりません: norminette/);
    const log = text(outputs, 'norm (保存時)');
    assert.match(log, /\$ pipx install norminette/);
    assert.match(log, /\.gitignore に \.c42checker\/ を追記しました/);
    assert.match(fs.readFileSync(path.join(p.dir, '.gitignore'), 'utf8'), /^\.c42checker\/$/m);

    sut.onSaved(doc);
    await settle();
    assert.equal(state.messages.length, 1, '2 回目の保存では、同じ案内を出さない');
    assert.equal((fs.readFileSync(path.join(p.dir, '.gitignore'), 'utf8').match(/\.c42checker/g) ?? []).length, 1);
  } finally {
    sut.dispose();
    process.env.PATH = savedPath;
    process.env.HOME = savedHome;
    p.cleanup();
  }
});

test('実行: 未インストールのツールで skip した項目があれば、導入手順をログに書き、ウィンドウで知らせる。「導入手順を表示」で専用の Output を開く', async () => {
  const p = project();
  const savedPath = process.env.PATH;
  const savedHome = process.env.HOME;
  process.env.PATH = p.dir;
  process.env.HOME = p.dir; // macOS は PATH に ~/.local/bin などを足して探すため、そこも空にする
  state.folders = [{ uri: { fsPath: p.dir } }];
  state.config = { 'c42checker.normExclude': [] };
  state.messages = [];
  state.warnChoice = '導入手順を表示';
  const outputs = new Outputs();
  const runner = new Runner(outputs, new Problems(), { text: '' } as unknown as vscode.StatusBarItem);
  try {
    await runner.run('check', undefined, ['norminette']);
    assert.ok(state.messages.some((m) => /必要なツールが見つかりません: norminette/.test(m)), state.messages.join('\n'));
    assert.match(text(outputs, 'main'), /必要なツールの導入手順/);
    assert.match(text(outputs, 'main'), /\$ pipx install norminette/);
    await new Promise((r) => setTimeout(r, 50));
    assert.match(text(outputs, 'ツールの導入手順'), /1\. norminette/, '通知のボタンで、導入手順の Output に出る');
  } finally {
    process.env.PATH = savedPath;
    process.env.HOME = savedHome;
    state.warnChoice = undefined;
    p.cleanup();
  }
});
