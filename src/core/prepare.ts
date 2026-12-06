import * as fs from 'node:fs';
import { ensureGenerated, STATE_DIR } from './compdb';
import { buildInputs } from './build';
import { syncAuto } from './proto';
import { ensureGitignore, freeSpaceMB, isOnRcloneMount, resetWorkDir } from './workdir';
import type { Context, StepOutcome } from './types';

/**
 * 段階 0: 準備。
 *  1. rclone マウント上のワークスペースを警告 / 2. 空き容量の確認 (不足なら中断)
 *  3. .c42checker/ の作り直し / 4. ツールと対象の確認 / 5. compile_commands.json と .clangd の生成
 * compile_commands.json の生成失敗は clangd 用の補助なので警告に留め、検査自体は止めない。
 */
export async function prepare(ctx: Context): Promise<StepOutcome> {
  let log = '';
  const say = (s: string) => {
    log += s + '\n';
  };

  if (isOnRcloneMount(ctx.root)) {
    say('警告: ワークスペースが rclone のマウント上にあります。小さなファイルが大量にあると極端に遅くなり、ログアウトでマウントも消えます。home 配下 (非マウント) に置いてください。');
  }

  let free: number;
  try {
    free = freeSpaceMB(ctx.root);
  } catch (e) {
    return { status: 'fail', diags: [], log: log + `空き容量を取得できませんでした: ${String(e)}\n`, reason: '空き容量を確認できません' };
  }
  say(`空き容量: ${free}MB (閾値 ${ctx.settings.minFreeSpaceMB}MB)`);
  if (free < ctx.settings.minFreeSpaceMB) {
    return {
      status: 'fail',
      diags: [],
      log,
      reason: `空き容量が ${free}MB で、閾値 ${ctx.settings.minFreeSpaceMB}MB を下回っています`,
      hint: '`df -h ~` で確認し、不要なファイルを消すか、設定 `c42checker.minFreeSpaceMB` を見直してください',
    };
  }

  try {
    resetWorkDir(ctx.workDir, [STATE_DIR]); // 生成済みの記録 (state/) は残す
    if (ensureGitignore(ctx.root)) say('.gitignore に .c42checker/ を追記しました');
  } catch (e) {
    return { status: 'fail', diags: [], log: log + `.c42checker/ を準備できませんでした: ${String(e)}\n`, reason: '.c42checker/ を準備できません' };
  }

  if (ctx.sources.length === 0 && ctx.pySources.length > 0) {
    say(`対象: .py ${ctx.pySources.length} 件 (C のソースは無いため、compile_commands.json などの C 向けの準備は行いません)`);
    fs.mkdirSync(ctx.workDir, { recursive: true });
    return { status: 'pass', diags: [], log };
  }
  if (ctx.sources.length === 0) {
    return {
      status: 'fail',
      diags: [],
      log: log + `${ctx.targetRoot} に .c / .py ファイルがありません\n`,
      reason: '対象の .c / .py ファイルがありません',
      hint: '設定 `c42checker.targetDir` を確認してください',
    };
  }
  // 実行時のプロトタイプ同期 (既定 OFF)。結果が空 / ctags の失敗は、ヘッダに触らずエラーとして止める
  if (ctx.settings.protoSyncOnRun) {
    const r = await syncAuto(ctx);
    say(`プロトタイプ同期: [${r.status}] ${r.message}`);
    if (r.log) say(r.log.trimEnd());
    if (r.status === 'error') {
      return { status: 'fail', diags: r.norm?.diags ?? [], log, reason: `プロトタイプの同期に失敗しました: ${r.message}`, hint: r.hint };
    }
    if (r.status === 'skip' || r.status === 'needs-markers') {
      say(`  → 同期を飛ばしました (失敗ではありません)。${r.hint ?? ''}`);
    }
    if (r.norm?.status === 'fail') say('警告: 反映後のヘッダを norminette が指摘しています (段階 1 の norminette でも検出されます)');
  }
  say(`対象: .c ${ctx.sources.length} 件 / .h ${ctx.headers.length} 件 / include ${ctx.includeDirs.length} 件`);
  const inputs = buildInputs(ctx);
  say(
    ctx.hasMain
      ? 'main: 対象ソース内にあり'
      : ctx.mainFile
        ? `main: なし → mainFile (${ctx.mainFile}) を動的チェックに追加します`
        : 'main: なし (動的チェックは skip されます。mainFile を設定してください)',
  );
  if (inputs.note) say(`注意: ${inputs.note}`);
  if (ctx.settings.mainFile && !ctx.mainFile) {
    say(`警告: c42checker.mainFile (${ctx.settings.mainFile}) が見つかりません`);
  }
  say(
    'ツール: ' +
      Object.entries(ctx.tools)
        .map(([k, v]) => `${k}=${v}`)
        .join(' '),
  );

  try {
    // 実行のたびには書き直さない (clangd が、内容が同じなのに読み直してしまうため)。無いとき・対象や設定が変わったときだけ
    const g = await ensureGenerated(ctx);
    const r = g.compdb.result;
    switch (g.compdb.action) {
      case 'generated':
        say(`compile_commands.json を生成しました (初回: ${r!.method}, ${r!.entries} 件)${r!.note ? ` — ${r!.note}` : ''}`);
        break;
      case 'regenerated':
        say(`compile_commands.json を作り直しました (対象のファイルや設定が変わったため: ${r!.method}, ${r!.entries} 件)${r!.note ? ` — ${r!.note}` : ''}`);
        break;
      case 'unchanged':
        say('compile_commands.json: 生成済みで、対象のファイルや設定に変更がないため、そのままにしました');
        break;
      case 'foreign':
        say('compile_commands.json: 既にあるファイル (c42checker が作った記録がない) を上書きしませんでした。c42checker で作り直すには、コマンド「c42checker: compile_commands.json を再生成」を実行してください');
        break;
    }
    say(g.clangd.action === 'generated' ? '.clangd を生成しました' : g.clangd.reason ? `.clangd: ${g.clangd.reason}` : '.clangd: 既にあるため、そのままにしました');
  } catch (e) {
    say(`警告: compile_commands.json を生成できませんでした: ${String(e)}`);
  }
  if (ctx.signal?.aborted) return { status: 'fail', diags: [], log, reason: '中止されました' };
  fs.mkdirSync(ctx.workDir, { recursive: true });
  return { status: 'pass', diags: [], log };
}
