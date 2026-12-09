import * as path from 'node:path';
import { runNormExtra, runNorminette, normTargets } from './steps';
import type { Context, Diag, Tools } from './types';

export interface NormSaveResult {
  file: string;
  /** そのファイルについての指摘 (norminette と Norm (*) 規則)。無ければ空 = 波線を消す */
  diags: Diag[];
  /** 実行した検査 */
  ran: ('norminette' | 'normExtra')[];
  /** 検査できなかった理由 (ログ用)。対象外・ツール無し・タイムアウトなど */
  notes: string[];
  /** 未インストールのために実行できなかったツール (導入手順の案内に使う) */
  missingTools: (keyof Tools)[];
}

/**
 * ファイルを保存したときの自動検査。保存したファイル 1 つだけを、norminette と Norm (*) 規則で検査する (静的解析のみ。コンパイルや実行はしない)。
 * 通常の実行と同じ対象 (c42checker.normExclude を除いた .c / .h) で、同じ検査を使う。ファイルは書き換えない
 * (設定 normExtra.removeUnusedIncludes があっても、保存のたびに include を消すことはしない)。
 * ビューでチェックを外している検査は実行しない。
 */
export async function analyzeNormOnSave(ctx: Context, file: string): Promise<NormSaveResult> {
  const abs = path.resolve(file);
  const result: NormSaveResult = { file: abs, diags: [], ran: [], notes: [], missingTools: [] };
  if (!normTargets(ctx).some((f) => path.resolve(f) === abs)) {
    result.notes.push('検査の対象外です (targetDir の外、または c42checker.normExclude で除外)');
    return result;
  }
  const keep = (diags: Diag[]) => diags.filter((d) => path.resolve(d.file) === abs);

  if (!ctx.settings.checks.norminette) {
    result.notes.push('norminette: ビューでチェックが外れているため、実行しません');
  } else if (!ctx.tools.norminette) {
    result.notes.push('norminette: 見つからないため、実行しません');
    result.missingTools.push('norminette');
  } else {
    const r = await runNorminette(ctx, [abs]);
    result.ran.push('norminette');
    result.diags.push(...keep(r.diags));
    if (r.diags.length === 0 && r.status === 'fail') result.notes.push(`norminette: ${r.reason ?? '失敗しました'}`);
  }

  if (!ctx.settings.checks.normExtra) {
    result.notes.push('Norm (*): ビューでチェックが外れているため、実行しません');
  } else if (!ctx.signal?.aborted) {
    const r = await runNormExtra(ctx, [abs], { fix: false });
    result.ran.push('normExtra');
    result.diags.push(...keep(r.diags));
  }
  return result;
}
