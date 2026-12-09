import * as vscode from 'vscode';
import { installGuide } from '../core/guide';
import type { Tools } from '../core/types';
import type { Outputs } from './output';

const CHANNEL = 'ツールの導入手順';

/** 導入手順を、専用の Output に出して開く。 */
export function showInstallGuide(outputs: Outputs, keys: readonly (keyof Tools)[]): void {
  const ch = outputs.get(CHANNEL);
  ch.clear();
  ch.appendLine(installGuide(keys));
  ch.show(true);
}

/**
 * 未インストールのツールがあることを、ウィンドウ (通知) で知らせる。「導入手順を表示」で手順を開く。
 * 手順そのものは、呼び出し側が標準の出力 (ログ) にも書く。
 */
export function offerInstallGuide(outputs: Outputs, keys: readonly (keyof Tools)[], what: string): void {
  if (keys.length === 0) return;
  void vscode.window
    .showWarningMessage(`c42checker: ${what}のために必要なツールが見つかりません: ${keys.join(', ')}。導入手順を表示しますか?`, '導入手順を表示')
    .then((pick) => {
      if (pick === '導入手順を表示') showInstallGuide(outputs, keys);
    });
}
