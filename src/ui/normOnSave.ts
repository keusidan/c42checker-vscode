import * as path from 'node:path';
import * as vscode from 'vscode';
import { createContext } from '../core/context';
import { ensureGitignore } from '../core/workdir';
import { installGuide } from '../core/guide';
import { planFileHeader } from '../core/header';
import { analyzeNormOnSave } from '../core/normsave';
import type { Diag } from '../core/types';
import { isFileDirty, readSettings, workspaceRoot } from './config';
import type { Problems } from './diagnostics';
import { offerInstallGuide } from './installGuide';
import type { Outputs } from './output';
import type { Runner } from './runner';

const CHANNEL = 'norm (保存時)';
const SAVE_DEBOUNCE_MS = 300;

/**
 * .c / .h を保存したときの自動処理。
 * 1. 42 ヘッダが無ければ、先頭に追加して保存し直す (設定 header.autoAdd。login / メールは header.user / header.mail。
 *    未設定・形式が不正なら、エラー通知と波線を出すだけで、何も書かない)。
 * 2. そのファイルだけを norminette と Norm (*) 規則で自動検査し、波線を更新する (実行ボタンは不要)。静的解析だけで、ファイルは書き換えない。
 * 連続して保存したときは、前の検査を取り消して最後の保存だけを検査する。
 * 検証の実行中は何もしない (実行が終われば、その結果が波線になる)。
 */
export class NormOnSave implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly docs = new Map<string, vscode.TextDocument>();
  /** 導入手順を案内済みのツール (同じ案内を、保存のたびに出さない) */
  private readonly offered = new Set<string>();
  private gitignoreChecked = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly outputs: Outputs,
    private readonly problems: Problems,
    private readonly runner: Runner,
  ) {}

  onSaved(doc: vscode.TextDocument): void {
    if (!/\.[ch]$/.test(doc.fileName) || this.runner.isRunning || !vscode.workspace.isTrusted) return;
    const s = readSettings();
    if (!(s.normOnSave || s.headerAutoAdd) || !workspaceRoot()) return;
    const file = doc.fileName;
    this.docs.set(file, doc);
    clearTimeout(this.timers.get(file));
    this.aborts.get(file)?.abort();
    this.timers.set(
      file,
      setTimeout(() => {
        this.timers.delete(file);
        this.chain = this.chain.then(() => this.analyze(file)).catch(() => undefined);
      }, SAVE_DEBOUNCE_MS),
    );
  }

  private async analyze(file: string): Promise<void> {
    const root = workspaceRoot();
    if (!root || this.runner.isRunning) return;
    const abort = new AbortController();
    this.aborts.set(file, abort);
    try {
      const settings = readSettings();
      const ctx = createContext({ root, settings, signal: abort.signal, isFileDirty, io: { log: () => undefined } });
      const rel = path.relative(root, file);
      const out = this.outputs.get(CHANNEL);
      // 保存時の自動処理 (ヘッダ・検査) を行うプロジェクトでは、実行しなくても .c42checker/ を .gitignore に入れる (1 セッションに 1 回確かめる)
      if (!this.gitignoreChecked) {
        this.gitignoreChecked = true;
        try {
          if (ensureGitignore(root)) out.appendLine('.gitignore に .c42checker/ を追記しました');
        } catch (e) {
          out.appendLine(`.gitignore に .c42checker/ を追記できませんでした: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const notes: string[] = [];
      const headerDiags: Diag[] = [];

      const plan = planFileHeader(ctx, file);
      if (plan.status === 'add') {
        if (await this.insertHeader(this.docs.get(file), plan.header)) {
          // 追加して保存し直すと、もう一度保存のイベントが来る。検査は、そのときに行う
          out.appendLine(`[保存時] ${rel}: 42 ヘッダを追加しました`);
          return;
        }
        notes.push('未保存の変更があるため、42 ヘッダを追加しませんでした (保存し直すと追加します)');
      } else if (plan.status === 'error') {
        headerDiags.push({ file, line: 1, col: 1, severity: 'error', message: plan.message, source: 'header' });
        notes.push(plan.message);
        void vscode.window.showErrorMessage(`c42checker: ${rel}: ${plan.message}`);
      }

      if (!settings.normOnSave) {
        if (!abort.signal.aborted && !this.runner.isRunning) this.problems.replaceNorm(file, headerDiags, ['header']);
        if (notes.length) out.appendLine(`[保存時] ${rel}: ${notes.join(' / ')}`);
        return;
      }
      const r = await analyzeNormOnSave(ctx, file);
      // 取り消された (同じファイルをまた保存した) / 実行が始まった (波線は実行が作り直す) ときは、結果を捨てる
      if (abort.signal.aborted || this.runner.isRunning) return;
      const diags = [...headerDiags, ...r.diags];
      this.problems.replaceNorm(r.file, diags);
      const count = (src: string) => r.diags.filter((d) => d.source === src).length;
      notes.push(...r.notes);
      const fresh = r.missingTools.filter((t) => !this.offered.has(t));
      if (fresh.length > 0) {
        fresh.forEach((t) => this.offered.add(t));
        out.appendLine(installGuide(fresh));
        offerInstallGuide(this.outputs, fresh, '保存時の検査');
      }
      out.appendLine(
        `[保存時] ${rel}: ${diags.length === 0 ? '指摘なし' : `${diags.length} 件 (norminette ${count('norminette')} / Norm (*) ${count('norm-extra')}${headerDiags.length ? ' / 42 ヘッダ 1' : ''})`}` +
          (notes.length ? ` — ${notes.join(' / ')}` : ''),
      );
    } finally {
      if (this.aborts.get(file) === abort) this.aborts.delete(file);
    }
  }

  /** 先頭に 42 ヘッダを挿入して保存する (エディタの編集として行うので、元に戻せる)。保存後に編集されているときは、何もしない。 */
  private async insertHeader(doc: vscode.TextDocument | undefined, header: string): Promise<boolean> {
    if (!doc || doc.isDirty) return false;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), header);
    if (!(await vscode.workspace.applyEdit(edit))) return false;
    return doc.save();
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    for (const a of this.aborts.values()) a.abort();
    this.timers.clear();
    this.aborts.clear();
    this.docs.clear();
  }
}
