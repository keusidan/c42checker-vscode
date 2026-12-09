import * as vscode from 'vscode';
import { diagLevel, NORM_SOURCES } from '../core/normseverity';
import type { Diag, DiagLevel } from '../core/types';
import { readSettings } from './config';

const SEVERITY: Record<DiagLevel, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

/** Problems パネルへの出力。実行のたびに丸ごと入れ替える。 */
export class Problems implements vscode.Disposable {
  private collection = vscode.languages.createDiagnosticCollection('c42checker');
  private byFile = new Map<string, vscode.Diagnostic[]>();

  clear(): void {
    this.collection.clear();
    this.byFile.clear();
  }

  add(diags: Diag[]): void {
    for (const [file, list] of this.convert(diags)) this.byFile.set(file, [...(this.byFile.get(file) ?? []), ...list]);
    for (const [file, list] of this.byFile) this.collection.set(vscode.Uri.file(file), list);
  }

  /**
   * 保存時の自動検査 (norminette / Norm (*) 規則) の結果で、そのファイルの norm 系の波線だけを入れ替える。
   * コンパイラなど、他の診断は残す。diags が空なら、そのファイルの norm 系の波線を消す。
   */
  replaceNorm(file: string, diags: Diag[], sources: readonly string[] = NORM_SOURCES): void {
    const others = (this.byFile.get(file) ?? []).filter((d) => !isSource(d.source, sources));
    const next = [...others, ...(this.convert(diags).get(file) ?? [])];
    if (next.length === 0) this.byFile.delete(file);
    else this.byFile.set(file, next);
    this.collection.set(vscode.Uri.file(file), next);
  }

  private convert(diags: Diag[]): Map<string, vscode.Diagnostic[]> {
    const settings = readSettings();
    const out = new Map<string, vscode.Diagnostic[]>();
    for (const d of diags) {
      const line = Math.max(0, d.line - 1);
      const col = Math.max(0, d.col - 1);
      const diag = new vscode.Diagnostic(new vscode.Range(line, col, line, col + 1), d.message, SEVERITY[diagLevel(d, settings)]);
      diag.source = `c42checker:${d.source}`;
      out.set(d.file, [...(out.get(d.file) ?? []), diag]);
    }
    return out;
  }

  dispose(): void {
    this.collection.dispose();
  }
}

function isSource(source: string | undefined, sources: readonly string[]): boolean {
  return source !== undefined && source.startsWith('c42checker:') && sources.includes(source.slice('c42checker:'.length));
}
