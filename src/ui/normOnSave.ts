import * as path from 'node:path';
import * as vscode from 'vscode';
import { createContext } from '../core/context';
import { analyzeNormOnSave } from '../core/normsave';
import { isFileDirty, readSettings, workspaceRoot } from './config';
import type { Problems } from './diagnostics';
import type { Outputs } from './output';
import type { Runner } from './runner';

const CHANNEL = 'norm (保存時)';
const SAVE_DEBOUNCE_MS = 300;

/**
 * .c / .h を保存したときに、そのファイルだけを norminette と Norm (*) 規則で自動検査し、波線を更新する (実行ボタンは不要)。
 * 静的解析だけで、ファイルは書き換えない。連続して保存したときは、前の検査を取り消して最後の保存だけを検査する。
 * 検証の実行中は何もしない (実行が終われば、その結果が波線になる)。
 */
export class NormOnSave implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly aborts = new Map<string, AbortController>();
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly outputs: Outputs,
    private readonly problems: Problems,
    private readonly runner: Runner,
  ) {}

  onSaved(doc: vscode.TextDocument): void {
    if (!/\.[ch]$/.test(doc.fileName) || this.runner.isRunning || !vscode.workspace.isTrusted) return;
    if (!readSettings().normOnSave || !workspaceRoot()) return;
    const file = doc.fileName;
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
      const ctx = createContext({ root, settings: readSettings(), signal: abort.signal, isFileDirty, io: { log: () => undefined } });
      const r = await analyzeNormOnSave(ctx, file);
      // 取り消された (同じファイルをまた保存した) / 実行が始まった (波線は実行が作り直す) ときは、結果を捨てる
      if (abort.signal.aborted || this.runner.isRunning) return;
      this.problems.replaceNorm(r.file, r.diags);
      const rel = path.relative(root, r.file);
      const out = this.outputs.get(CHANNEL);
      const count = (src: string) => r.diags.filter((d) => d.source === src).length;
      out.appendLine(
        `[保存時] ${rel}: ${r.diags.length === 0 ? '指摘なし' : `${r.diags.length} 件 (norminette ${count('norminette')} / Norm (*) ${count('norm-extra')})`}` +
          (r.notes.length ? ` — ${r.notes.join(' / ')}` : ''),
      );
    } finally {
      if (this.aborts.get(file) === abort) this.aborts.delete(file);
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    for (const a of this.aborts.values()) a.abort();
    this.timers.clear();
    this.aborts.clear();
  }
}
