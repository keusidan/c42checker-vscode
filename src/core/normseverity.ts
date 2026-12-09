import type { Diag, DiagLevel, Settings } from './types';

/** 保存時の自動検査・通常の実行のどちらでも、norm 系として色を分ける diag の source。 */
export const NORM_SOURCES: readonly string[] = ['norminette', 'norm-extra', 'header'];

export function isNormDiag(d: Pick<Diag, 'source'>): boolean {
  return NORM_SOURCES.includes(d.source);
}

/**
 * 波線の色の段階。norm 系はソースごとに設定で決め (norminette / Norm (*) の error / Norm (*) の review)、
 * それ以外 (コンパイラなど) は、診断の重大度のまま (error / warning / information)。
 */
export function diagLevel(d: Pick<Diag, 'source' | 'severity'>, s: Pick<Settings, 'normSeverityNorminette' | 'normSeverityNormExtraError' | 'normSeverityNormExtraReview'>): DiagLevel {
  if (d.source === 'norminette') return s.normSeverityNorminette;
  if (d.source === 'norm-extra') return d.severity === 'error' ? s.normSeverityNormExtraError : s.normSeverityNormExtraReview;
  return d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'information';
}
