import * as fs from 'node:fs';
import * as path from 'node:path';
import { extraCflags, normalizeArgs, stepArgs } from './args';
import { isExcluded } from './exclude';
import { buildBinary, buildInputs, NO_MAIN_HINT, NO_MAIN_REASON } from './build';
import { resolveCtags, runCtagsSymbols } from './ctags';
import { exec } from './exec';
import { checkMakefile, toDiags as makefileDiags } from './makefile';
import { judgeIncludes } from './includecheck';
import { applyRemovals, shiftLine } from './includefix';
import { listIncludes, MANUAL_ITEMS, normExtra, resolveLocal, RULES, suspectIncludes, type Finding } from './normextra';
import {
  NORMINETTE_PARAMETER_CODES,
  dedupe,
  dropNorminetteErrors,
  parseCbmc,
  parseCompilerOutput,
  parseFlake8,
  parseFramaC,
  parseMypy,
  parseLeaks,
  parseNorminette,
  parseSanitizer,
  parseValgrind,
  stripAnsi,
} from './parse';
import { makeTargetExists, findMakefile } from './sources';
import { INSTALL_HINTS, detectMacOsSdkRoot, machineArch } from './tools';
import { copyProject } from './workdir';
import type { Context, Diag, Stage, StepId, StepOutcome, Tools } from './types';

export interface Skip {
  reason: string;
  hint?: string;
  /** 未インストールのために skip する場合の、そのツール */
  missingTool?: keyof Tools;
}

export interface StepDef {
  id: StepId;
  label: string;
  stage: Stage;
  /** View のツールチップに出す補足 */
  note?: string;
  /** 未インストールなど、実行できない理由があれば返す (skip 扱い) */
  prerequisite(ctx: Context): Skip | undefined;
  run(ctx: Context): Promise<StepOutcome>;
}

const NO_SOURCES: Skip = {
  reason: '対象の .c ファイルがありません',
  hint: '設定 `c42checker.targetDir` を確認してください',
};

function needTool(ctx: Context, key: keyof Tools, label: string): Skip | undefined {
  return ctx.tools[key] ? undefined : { reason: `${label} が見つかりません`, hint: INSTALL_HINTS[key], missingTool: key };
}

function first(...skips: (Skip | undefined)[]): Skip | undefined {
  return skips.find((s) => s);
}

function noSources(ctx: Context): Skip | undefined {
  return ctx.sources.length === 0 ? NO_SOURCES : undefined;
}

function needMain(ctx: Context): Skip | undefined {
  return buildInputs(ctx).usable ? undefined : { reason: NO_MAIN_REASON, hint: NO_MAIN_HINT };
}

/* ───────────── Python (autotyping / flake8 / mypy) ───────────── */

/** Python の対象 (.py)。設定 python.exclude に一致するファイルは除く。 */
export function pyTargets(ctx: Context): string[] {
  return ctx.pySources.filter((f) => !isExcluded(f, ctx.root, ctx.settings.pythonExclude));
}

const NO_PY: Skip = {
  reason: '対象の .py ファイルがありません',
  hint: '設定 `c42checker.targetDir` / `c42checker.python.exclude` を確認してください',
};

function noPy(ctx: Context): Skip | undefined {
  return pyTargets(ctx).length === 0 ? NO_PY : undefined;
}

/** norminette と c_formatter_42 の対象 (.c と .h)。設定 normExclude (既定: main.c) に一致するファイルは除く。 */
export function normTargets(ctx: Context): string[] {
  return [...ctx.sources, ...ctx.headers].filter((f) => !isExcluded(f, ctx.root, ctx.settings.normExclude));
}

const NO_NORM_TARGETS: Skip = {
  reason: '対象のファイルが全て c42checker.normExclude で除外されています',
  hint: '設定 `c42checker.normExclude` を確認してください',
};

const staticMs = (ctx: Context) => ctx.settings.staticTimeoutSec * 1000;
const incFlags = (ctx: Context) => ctx.includeDirs.map((d) => `-I${d}`);
const cmdline = (cmd: string, args: string[]) => `$ ${cmd} ${args.join(' ')}\n`;

function hasError(diags: Diag[]): boolean {
  return diags.some((d) => d.severity === 'error');
}

function verdict(code: number | null, diags: Diag[], output: string, extra?: { error?: string; timedOut?: boolean }): StepOutcome {
  if (extra?.timedOut) {
    return { status: 'fail', diags, log: output, reason: '制限時間 (c42checker.staticTimeoutSec) を超えました' };
  }
  if (extra?.error) return { status: 'fail', diags, log: output, reason: extra.error };
  const failed = code !== 0 || hasError(diags);
  return {
    status: failed ? 'fail' : 'pass',
    diags,
    log: output,
    reason: failed ? `終了コード ${code}${hasError(diags) ? `、error 診断 ${diags.filter((d) => d.severity === 'error').length} 件` : ''}` : undefined,
  };
}

/* ───────────── 段階 1 ───────────── */

/** c_formatter_42 が整形した結果。整形前の内容は format-backup/ に退避される。 */
const cFormatter: StepDef = {
  id: 'cFormatter',
  label: 'c_formatter_42 (整形)',
  stage: 1,
  note: 'norminette の前に、.c / .h を **その場で書き換えて** 整形します (`#include` の並び替えも行います)。変更前の内容は .c42checker/format-backup/ に退避されます。',
  prerequisite: (ctx) =>
    first(
      needTool(ctx, 'cFormatter', 'c_formatter_42'),
      ctx.sources.length + ctx.headers.length === 0 ? NO_SOURCES : undefined,
      ctx.sources.length + ctx.headers.length > 0 && normTargets(ctx).length === 0 ? NO_NORM_TARGETS : undefined,
    ),
  async run(ctx) {
    const bin = ctx.tools.cFormatter!;
    const files = normTargets(ctx); // c42checker.normExclude (既定: main.c) は整形しない
    // エディタに未保存の変更があるファイルは、ディスク上を書き換えると編集中の内容と食い違うので整形しない
    const dirty = files.filter((f) => ctx.isFileDirty?.(f));
    if (dirty.length > 0) {
      return {
        status: 'skip',
        diags: [],
        log: `未保存のファイル:\n${dirty.map((f) => `  ${path.relative(ctx.root, f)}`).join('\n')}\n`,
        reason: `未保存の変更があるファイルが ${dirty.length} 件あるため、整形しませんでした`,
        hint: '保存してから、もう一度実行してください',
      };
    }
    const before = new Map(files.map((f) => [f, fs.readFileSync(f)]));
    const rel = files.map((f) => path.relative(ctx.root, f));

    // c_formatter_42 は、80 桁を超える文字列リテラルの途中で改行するなど、コードを壊すことがある。
    // 整形の前に構文チェックが通っていたら、整形の後にも通ることを確かめ、通らなければ元に戻す。
    const baseline = await syntaxCheck(ctx);
    // c_formatter_42 は実行中、cwd の .clang-format を自分の設定へのシンボリックリンクに差し替え、終了時に元へ戻す。
    // 強制終了 (タイムアウト / 中止) されてもユーザーの .clang-format を失わないよう、空のディレクトリを cwd にして絶対パスで渡す。
    const cwd = path.join(ctx.workDir, 'format-cwd');
    fs.mkdirSync(cwd, { recursive: true });
    const r = await exec(bin, [...stepArgs(ctx, 'cFormatter'), ...files], { cwd, timeoutMs: staticMs(ctx), signal: ctx.signal });
    fs.rmSync(cwd, { recursive: true, force: true });

    // 失敗や中断のときも、書き換わってしまったファイルは退避する
    const changed = files.filter((f) => !before.get(f)!.equals(fs.readFileSync(f)));
    const backup = path.join(ctx.workDir, 'format-backup');
    for (const f of changed) {
      const dest = path.join(backup, path.relative(ctx.root, f));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, before.get(f)!);
    }
    const restoreAll = () => {
      for (const f of changed) fs.writeFileSync(f, before.get(f)!);
      fs.rmSync(backup, { recursive: true, force: true });
    };
    const list = (fs_: string[]) => fs_.map((f) => `  ${path.relative(ctx.root, f)}`).join('\n');
    let log = cmdline(bin, rel) + r.output.split(ctx.root + path.sep).join('');

    if (r.timedOut) {
      restoreAll();
      return { status: 'fail', diags: [], log, reason: '制限時間 (c42checker.staticTimeoutSec) を超えました。整形は取り消しました' };
    }
    if (r.error || r.code !== 0) {
      restoreAll();
      return {
        status: 'fail',
        diags: [],
        log,
        reason: r.error ?? `c_formatter_42 が終了コード ${r.code} で終了しました。整形は取り消しました`,
      };
    }
    if (changed.length > 0 && baseline.checked && baseline.ok) {
      const after = await syntaxCheck(ctx);
      if (after.checked && !after.ok) {
        restoreAll();
        log += `整形後にコンパイルが通らなくなったため、変更した ${changed.length} 件を元に戻しました:\n${list(changed)}\n${after.output}`;
        return {
          status: 'fail',
          diags: after.diags,
          log,
          reason: `c_formatter_42 の整形でコードが壊れたため、元に戻しました (${changed.map((f) => path.basename(f)).join(', ')})`,
          hint: '80 桁を超える文字列リテラルは、c_formatter_42 が途中で改行して壊すことがあります。リテラルを手で分割する (隣り合う "..." "...") など、先に直してください。#include の並び順に依存したヘッダも壊れます',
        };
      }
    }
    log += changed.length
      ? `整形で変更したファイル ${changed.length} 件 (変更前は .c42checker/format-backup/ に退避):\n${list(changed)}\n`
      : '整形による変更はありません\n';
    if (!(baseline.checked && baseline.ok)) log += '(clang が無い、または整形前から構文エラーがあるため、整形後の構文チェックは行っていません)\n';
    return {
      status: 'pass',
      diags: [],
      log,
      reason: changed.length ? `${changed.length} ファイルを整形しました` : undefined,
    };
  },
};

/**
 * autotyping (LibCST ベース) で、型注釈を **静的に** 挿入する (コードは実行しない)。
 * 未保存のファイルは触らず、変更前の内容は autotyping-backup/ に退避し、失敗時は元に戻す。
 */
const autotyping: StepDef = {
  id: 'autotyping',
  label: 'autotyping (型注釈の自動挿入)',
  stage: 1,
  note: '`-> None` / 戻り値が literal の関数 / `__init__` などの魔法メソッドに、型注釈を **その場で書き換えて** 挿入します (コードは実行しません)。変更前の内容は .c42checker/autotyping-backup/ に退避されます。挿入できなかった箇所は mypy の項目が指摘します。',
  prerequisite: (ctx) => first(needTool(ctx, 'autotyping', 'autotyping'), noPy(ctx)),
  async run(ctx) {
    const bin = ctx.tools.autotyping!;
    const files = pyTargets(ctx);
    const dirty = files.filter((f) => ctx.isFileDirty?.(f));
    if (dirty.length > 0) {
      return {
        status: 'skip',
        diags: [],
        log: `未保存のファイル:\n${dirty.map((f) => `  ${path.relative(ctx.root, f)}`).join('\n')}\n`,
        reason: `未保存の変更があるファイルが ${dirty.length} 件あるため、型注釈を挿入しませんでした`,
        hint: '保存してから、もう一度実行してください',
      };
    }
    const before = new Map(files.map((f) => [f, fs.readFileSync(f)]));
    const args = [
      ctx.settings.pythonAutotypingProfile === 'aggressive' ? '--aggressive' : '--safe',
      ...(ctx.settings.pythonAutotypingGuessNames ? ['--guess-common-names'] : []),
      ...stepArgs(ctx, 'autotyping'),
      ...files,
    ];
    const r = await exec(bin, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });

    const changed = files.filter((f) => !before.get(f)!.equals(fs.readFileSync(f)));
    const backup = path.join(ctx.workDir, 'autotyping-backup');
    for (const f of changed) {
      const dest = path.join(backup, path.relative(ctx.root, f));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, before.get(f)!);
    }
    const log = cmdline(bin, args) + r.output;
    if (r.timedOut || r.error || r.code !== 0) {
      for (const f of changed) fs.writeFileSync(f, before.get(f)!);
      fs.rmSync(backup, { recursive: true, force: true });
      return {
        status: 'fail',
        diags: [],
        log,
        reason: r.timedOut
          ? '制限時間 (c42checker.staticTimeoutSec) を超えました。型注釈の挿入は取り消しました'
          : (r.error ?? `autotyping が終了コード ${r.code} で終了しました。変更は元に戻しました`),
      };
    }
    return {
      status: 'pass',
      diags: [],
      log: log + (changed.length ? `型注釈を挿入したファイル ${changed.length} 件 (変更前は .c42checker/autotyping-backup/ に退避):\n${changed.map((f) => `  ${path.relative(ctx.root, f)}`).join('\n')}\n` : '型注釈の挿入による変更はありません\n'),
      reason: changed.length ? `${changed.length} ファイルに型注釈を挿入しました` : undefined,
    };
  },
};

const flake8: StepDef = {
  id: 'flake8',
  label: 'flake8 (Python)',
  stage: 1,
  note: 'flake8 の指摘を診断にします。プロジェクトの setup.cfg / .flake8 / tox.ini の設定を尊重します。',
  prerequisite: (ctx) => first(needTool(ctx, 'flake8', 'flake8'), noPy(ctx)),
  async run(ctx) {
    const bin = ctx.tools.flake8!;
    const files = pyTargets(ctx);
    const args = ['--format=%(path)s:%(row)d:%(col)d: %(code)s %(text)s', ...stepArgs(ctx, 'flake8'), ...files];
    const r = await exec(bin, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseFlake8(r.output, ctx.root);
    const log = diags.length === 0 && r.code === 0 ? `問題はありません (${files.length} ファイル)\n` : cmdline(bin, args) + r.output;
    return verdict(r.code, diags, log, { error: r.error, timedOut: r.timedOut });
  },
};

const mypy: StepDef = {
  id: 'mypy',
  label: 'mypy (Python 型検査)',
  stage: 1,
  note: '既定は --strict (注釈の無い関数・引数・戻り値も error)。設定 `c42checker.python.strict` を OFF にすると --check-untyped-defs だけで実行します。',
  prerequisite: (ctx) => first(needTool(ctx, 'mypy', 'mypy'), noPy(ctx)),
  async run(ctx) {
    const bin = ctx.tools.mypy!;
    const files = pyTargets(ctx);
    const args = [
      '--show-column-numbers',
      '--show-error-codes',
      '--no-error-summary',
      '--no-pretty',
      '--no-color-output',
      '--no-install-types',
      `--cache-dir=${path.join(ctx.workDir, 'mypy-cache')}`,
      ctx.settings.pythonStrict ? '--strict' : '--check-untyped-defs',
      ...stepArgs(ctx, 'mypy'),
      ...files,
    ];
    const r = await exec(bin, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseMypy(r.output, ctx.root);
    const log = diags.length === 0 && r.code === 0 ? `問題はありません (${files.length} ファイル)\n` : cmdline(bin, args) + r.output;
    return verdict(r.code, diags, log, { error: r.error, timedOut: r.timedOut });
  },
};

/** 構文・型のチェックだけ (-fsyntax-only)。clang が無い / 対象が無い場合は checked: false。 */
async function syntaxCheck(ctx: Context): Promise<{ checked: boolean; ok: boolean; output: string; diags: Diag[] }> {
  const cc = ctx.tools.cc;
  if (!cc || ctx.sources.length === 0) return { checked: false, ok: false, output: '', diags: [] };
  const r = await exec(cc, ['-fsyntax-only', ...incFlags(ctx), ...extraCflags(ctx), ...ctx.sources], {
    cwd: ctx.root,
    timeoutMs: staticMs(ctx),
    signal: ctx.signal,
  });
  const diags = parseCompilerOutput(r.output, ctx.root, 'clang');
  return { checked: true, ok: r.code === 0 && !r.error, output: r.output, diags };
}

/**
 * norminette のログ。問題のないファイル (`x.c: OK!`) は出さず、指摘は `パス:行:列: メッセージ` の形で出す
 * (Output の `パス:行:列` は、Ctrl+クリックでその場所を開ける)。指摘を読み取れなかった出力は、隠さず元のまま出す。
 */
function norminetteLog(diags: Diag[], output: string, code: number | null, fileCount: number): string {
  if (diags.length === 0) {
    return code === 0 && !/Error!/.test(output) ? `問題はありません (${fileCount} ファイル)\n` : output;
  }
  // 絶対パスで出す: VS Code の Output は、ワークスペースフォルダの絶対パスで始まる文字列だけをリンクにする (相対パスは開けない)
  const lines = diags.map((d) => `${d.file}:${d.line}:${d.col}: ${d.message}`);
  const files = new Set(diags.map((d) => d.file)).size;
  return `${lines.join('\n')}\n\n${diags.length} 件の指摘 (${files} / ${fileCount} ファイル)。パス:行:列 は Ctrl+クリックで開けます\n`;
}

const norminette: StepDef = {
  id: 'norminette',
  label: 'norminette',
  stage: 1,
  prerequisite: (ctx) =>
    first(
      needTool(ctx, 'norminette', 'norminette'),
      ctx.sources.length + ctx.headers.length === 0 ? NO_SOURCES : undefined,
      ctx.sources.length + ctx.headers.length > 0 && normTargets(ctx).length === 0 ? NO_NORM_TARGETS : undefined,
    ),
  async run(ctx) {
    return runNorminette(ctx, normTargets(ctx)); // c42checker.normExclude (既定: main.c) は検査しない
  },
};

/** norminette を、指定したファイル (絶対パス) だけに実行する。通常の実行 (全ファイル) と、保存時の自動検査 (保存したファイルだけ) で共有する。 */
export async function runNorminette(ctx: Context, targets: readonly string[]): Promise<StepOutcome> {
  const files = targets.map((f) => path.relative(ctx.root, f));
  const bin = ctx.tools.norminette!;
  const args = [...stepArgs(ctx, 'norminette'), ...files];
  const r = await exec(bin, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
  let output = stripAnsi(r.output);
  let code = r.code;
  let note = '';
  if (ctx.settings.norminetteIgnoreParameterErrors) {
    // 関数の引数についての指摘 (TOO_MANY_ARGS など) は、結果から除く。他の指摘が残らなければ、終了コードの失敗も取り消す
    const f = dropNorminetteErrors(output, NORMINETTE_PARAMETER_CODES);
    if (f.dropped > 0) {
      output = f.text;
      if (f.remaining === 0 && !/: Error!$/m.test(f.text) && !r.error && !r.timedOut) code = 0;
      note = `(c42checker.norminette.ignoreParameterErrors: 関数の引数についての指摘を ${f.dropped} 件、結果から除きました: ${NORMINETTE_PARAMETER_CODES.join(' / ')})\n`;
    }
  }
  const diags = parseNorminette(output, ctx.root);
  return verdict(code, diags, cmdline(bin, args) + note + norminetteLog(diags, output, code, files.length), { error: r.error, timedOut: r.timedOut });
}

/**
 * 設定 normExtra.removeUnusedIncludes: コンパイラで未使用と確かめた include (error) をファイルから削除する。
 * 削除の前後でプロジェクト全体の構文チェックを行い、通っていたものが通らなくなれば、全て元に戻す。
 * 返す remaining は、削除したものを除き、行番号を削除後のものに直した findings (review など)。
 */
async function removeUnusedIncludes(ctx: Context, findings: readonly Finding[]): Promise<{ removed: number; remaining: Finding[]; log: string }> {
  const targets = findings.filter((f) => f.strength === 'error');
  const keep = findings.filter((f) => f.strength !== 'error');
  if (targets.length === 0) return { removed: 0, remaining: [...findings], log: '' };
  const baseline = await syntaxCheck(ctx);
  const fix = applyRemovals(ctx, targets);
  let log = '';
  if (fix.dirty.length > 0) {
    log += `未保存の変更があるため、削除しなかった include: ${fix.dirty.map((f) => `${path.relative(ctx.root, f.file)}:${f.line}`).join(', ')}\n`;
  }
  if (fix.removed.length === 0) return { removed: 0, remaining: [...findings], log };
  const after = await syntaxCheck(ctx);
  if (baseline.checked && baseline.ok && after.checked && !after.ok) {
    fix.restore();
    return {
      removed: 0,
      remaining: [...findings],
      log: `${log}include を削除した後に構文チェックが通らなくなったため、全て元に戻しました (削除しません):\n${after.output}`,
    };
  }
  const list = fix.removed.map((f) => `  ${path.relative(ctx.root, f.file)}:${f.line} ${/#include \S+/.exec(f.message)?.[0] ?? '#include'}`).join('\n');
  log += `使っていない #include を ${fix.removed.length} 個削除しました (変更前は .c42checker/include-backup/ に退避):\n${list}\n`;
  const remaining = [...keep, ...fix.dirty].map((f) => {
    const removedLines = fix.changed.get(f.file);
    return removedLines ? { ...f, line: shiftLine(f.line, removedLines) } : f;
  });
  return { removed: fix.removed.length, remaining, log };
}

/** Norm の (*) 規則 (norminette が検査しない規則) の、自動で判定できる部分。判定できない部分は、ログに毎回チェックリストとして出す。 */
const normExtraStep: StepDef = {
  id: 'normExtra',
  label: 'Norm (*) 規則',
  stage: 1,
  note: 'norminette が検査しない Norm v4.1 の `(*)` 規則を、自動で判定できる範囲で検査します (ヘッダの中身・使っていない include・42 ヘッダの内容・#define・コメント・名前)。error は fail、review (疑わしいだけ) は warning です。機械では判定できない項目は、ログの末尾にチェックリストで出します。',
  prerequisite: (ctx) =>
    first(
      ctx.sources.length + ctx.headers.length === 0 ? NO_SOURCES : undefined,
      ctx.sources.length + ctx.headers.length > 0 && normTargets(ctx).length === 0 ? NO_NORM_TARGETS : undefined,
    ),
  async run(ctx) {
    return runNormExtra(ctx, normTargets(ctx), { fix: true });
  },
};

/**
 * Norm (*) 規則の検査を、指定したファイル (絶対パス) だけに実行する。通常の実行 (全ファイル) と、保存時の自動検査 (保存したファイルだけ) で共有する。
 * fix が false なら、ファイルを書き換えない (設定 normExtra.removeUnusedIncludes があっても、未使用の include を削除しない)。
 */
export async function runNormExtra(ctx: Context, targets: readonly string[], opts: { fix: boolean }): Promise<StepOutcome> {
  let log = '$ Norm v4.1 の (*) 規則の検査 (この拡張の内蔵)\n';
  // プロジェクト内のヘッダが提供する名前は ctags で取り出す (無ければ、プロジェクト内のヘッダの include は判定しない)
  let headerSymbols: Map<string, Set<string>> | undefined;
  const ct = await resolveCtags();
  if (ct.bin) {
    const sym = await runCtagsSymbols(ct.bin, ctx.headers, ctx.root, staticMs(ctx), ctx.signal);
    if (sym.ok) headerSymbols = sym.byFile;
    else log += `(ctags が失敗したため、プロジェクト内のヘッダの include の判定は行いません: ${sym.error})\n`;
  } else {
    log += `(universal-ctags が無いため、プロジェクト内のヘッダの include の判定は行いません: ${ct.reason})\n`;
  }
  const disabled = new Set(ctx.settings.normExtraDisable);
  const base = {
    root: ctx.root,
    files: [...targets],
    allSources: ctx.sources,
    allHeaders: ctx.headers,
    includeDirs: ctx.includeDirs,
    disabled,
    shortNames: new Set(ctx.settings.normExtraShortNames),
    headerSymbols,
    detectDuplicateIncludes: ctx.settings.normExtraDetectDuplicateIncludes,
    checkParameterNames: ctx.settings.normExtraCheckParameterNames,
  };
  // 使っていない include は、コンパイラで確かめる (include を 1 行ずつ外して、診断が増えるかを見る)。clang が無い / 判定できないファイルは、名前の表で判定する
  let includeVerdicts: { judged: ReadonlySet<string>; findings: readonly Finding[] } | undefined;
  let removedIncludes = 0;
  if (!disabled.has('unused-include')) {
    const resolver = { allHeaders: ctx.headers, includeDirs: ctx.includeDirs };
    // ヘッダ → それを include しているファイル。ヘッダの include の判定では、そのヘッダを (ヘッダ経由で) 使う全ての .c で確かめる
    const includedBy = new Map<string, string[]>();
    for (const file of [...ctx.sources, ...(ctx.mainFile ? [ctx.mainFile] : []), ...ctx.headers]) {
      for (const inc of listIncludes(file)) {
        const target = inc.system ? undefined : resolveLocal(file, inc.name, resolver);
        if (target) includedBy.set(target, [...(includedBy.get(target) ?? []), file]);
      }
    }
    const includersOf = (header: string): string[] => {
      const found = new Set<string>();
      const seen = new Set<string>([header]);
      const stack = [header];
      while (stack.length > 0) {
        for (const user of includedBy.get(stack.pop()!) ?? []) {
          if (user.endsWith('.c')) found.add(user);
          else if (!seen.has(user)) {
            seen.add(user);
            stack.push(user);
          }
        }
      }
      return [...found];
    };
    // 名前の表 / ctags で「使っている」と分かる include はコンパイルしない (コンパイルするのは、使っていないように見えるものと、表にないヘッダだけ)
    const suspects = suspectIncludes(base);
    const r = await judgeIncludes({
      ctx,
      files: base.files,
      includesOf: (file) => suspects.get(file) ?? [],
      includersOf,
      flags: [...incFlags(ctx), ...extraCflags(ctx)],
    });
    log += r.log;
    includeVerdicts = r;
    if (opts.fix && ctx.settings.normExtraRemoveUnusedIncludes) {
      const fixed = await removeUnusedIncludes(ctx, r.findings);
      log += fixed.log;
      removedIncludes = fixed.removed;
      includeVerdicts = { judged: r.judged, findings: fixed.remaining };
    }
  }
  const findings = normExtra({ ...base, includeVerdicts });
  const errors = findings.filter((f) => f.strength === 'error');
  const reviews = findings.filter((f) => f.strength === 'review');
  const diags: Diag[] = findings.map((f: Finding) => ({
    file: f.file,
    line: f.line,
    col: 1,
    severity: f.strength === 'error' ? 'error' : 'warning',
    message: `[${f.rule}] ${f.message}`,
    source: 'norm-extra',
  }));

  // 指摘を先頭に出す (絶対パスの パス:行 は Ctrl+クリックで開ける)。問題のない規則は 1 行にまとめる
  log += '\n';
  if (findings.length === 0) log += '指摘はありません\n';
  for (const f of findings) log += `${f.file}:${f.line}: ${f.strength} [${f.rule}] ${f.message}\n`;
  log += '\n検査した規則 (error = fail / review = 人の目で確認):\n';
  const clean: string[] = [];
  for (const r of RULES) {
    const mine = findings.filter((f) => f.rule === r.id);
    if (disabled.has(r.id)) log += `  [${r.id}] Norm ${r.norm}: ${r.title} → 無効 (設定で除外)\n`;
    else if (mine.length === 0) clean.push(`[${r.id}]`);
    else log += `  [${r.id}] Norm ${r.norm}: ${r.title} → ${mine.filter((f) => f.strength === 'error').length} error / ${mine.filter((f) => f.strength === 'review').length} review\n`;
  }
  if (clean.length > 0) log += `  問題なし: ${clean.join(' ')}\n`;
  log += `\n--- 機械では判定できない項目 (評価で人が見ます。提出前に自分で確認してください) ---\n`;
  for (const m of MANUAL_ITEMS) log += `  [ ] ${m.norm}: ${m.text}\n`;

  const failReviews = ctx.settings.normExtraReviewAsFail && reviews.length > 0;
  const failed = errors.length > 0 || failReviews;
  const parts = [
    removedIncludes ? `使っていない #include を ${removedIncludes} 個削除しました` : '',
    errors.length ? `error ${errors.length} 件` : '',
    reviews.length ? `review ${reviews.length} 件${failReviews ? '' : ' (fail にはしません)'}` : '',
  ].filter(Boolean);
  return {
    status: failed ? 'fail' : 'pass',
    diags,
    log,
    reason: parts.length ? parts.join('、') : undefined,
    hint: failed ? '設定 `c42checker.normExtra.disable` で、誤検知が続く規則だけを外せます (規則の id はログの [ ] の中)' : undefined,
  };
}

function projectMakefile(ctx: Context): string | undefined {
  return findMakefile(ctx.targetRoot) ?? findMakefile(ctx.root);
}

/** Norm III.11: Makefile の規則 (norminette は Makefile を検査しない) */
const makefileStep: StepDef = {
  id: 'makefile',
  label: 'Makefile (Norm III.11)',
  stage: 1,
  note: 'Norm III.11 の Makefile の規則を検査します: `$(NAME)` `all` `clean` `fclean` `re` の規則、make だけで all が動く、2 回目の make で relink しない、ソースを明示 (wildcard なし)、同梱のライブラリを自動でビルドする。プロジェクトのコピーで実際に make を動かします (元のファイルは変えません)。',
  prerequisite: (ctx) =>
    first(
      ctx.settings.ignoreMakefile ? { reason: 'c42checker.ignoreMakefile が ON のため、Makefile は検査しません', hint: 'Makefile も検査するには、設定 `c42checker.ignoreMakefile` を OFF にしてください' } : undefined,
      projectMakefile(ctx) ? undefined : { reason: 'Makefile がありません', hint: 'Makefile を提出する課題だけが対象です' },
    ),
  async run(ctx) {
    const makefile = projectMakefile(ctx)!;
    const r = await checkMakefile(ctx, makefile);
    const diags = makefileDiags(makefile, r.findings);
    const errors = r.findings.filter((f) => f.strength === 'error');
    let log = r.log;
    if (r.note) log += `(${r.note})\n`;
    log += '\n';
    for (const f of r.findings) log += `${f.strength}: ${f.message}\n`;
    if (r.findings.length === 0) log += 'Makefile の検査に問題はありません\n';
    log += '\n--- 機械では判定できない項目 ---\n  [ ] 複数のバイナリを作る課題で、バイナリごとの規則があり、all が全てを作る (Norm III.11)\n';
    return {
      status: errors.length > 0 ? 'fail' : 'pass',
      diags,
      log,
      reason: errors.length > 0 ? `error ${errors.length} 件` : undefined,
    };
  },
};

const warnings: StepDef = {
  id: 'warnings',
  label: '警告強化ビルド',
  stage: 1,
  prerequisite: (ctx) => first(needTool(ctx, 'cc', 'clang'), noSources(ctx)),
  async run(ctx) {
    const cc = ctx.tools.cc!;
    const args = [
      '-fsyntax-only',
      ...normalizeArgs(ctx.settings.compileWarningFlags, ctx.root),
      ...incFlags(ctx),
      ...extraCflags(ctx),
      ...stepArgs(ctx, 'warnings'),
      ...ctx.sources,
    ];
    const r = await exec(cc, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseCompilerOutput(r.output, ctx.root, 'clang');
    return verdict(r.code, diags, cmdline(cc, args) + r.output, { error: r.error, timedOut: r.timedOut });
  },
};

/**
 * macOS の Homebrew LLVM 製 clang-tidy は、`-isysroot` が無いと `<stdio.h>` 等を見つけられないことがあるため、
 * ユーザーが明示的に `-isysroot` を渡していない場合に SDKROOT / xcrun の SDK パスを補う。
 */
export function clangTidySdkFlags(
  cflags: readonly string[],
  platform: NodeJS.Platform = process.platform,
  sdkRoot?: string,
): string[] {
  if (platform !== 'darwin') return [];
  if (cflags.some((a) => a === '-isysroot' || a.startsWith('-isysroot'))) return [];
  const sdk = sdkRoot ?? detectMacOsSdkRoot(platform);
  return sdk ? ['-isysroot', sdk] : [];
}

const clangTidy: StepDef = {
  id: 'clangTidy',
  label: 'clang-tidy',
  stage: 1,
  prerequisite: (ctx) => first(needTool(ctx, 'tidy', 'clang-tidy'), noSources(ctx)),
  async run(ctx) {
    const tidy = ctx.tools.tidy!;
    const userCflags = extraCflags(ctx);
    // 合否の正は clang-tidy。warning も fail にするため --warnings-as-errors='*' を付ける。
    const args = [
      `-checks=${ctx.settings.clangTidyChecks}`,
      '--warnings-as-errors=*',
      '--quiet',
      ...stepArgs(ctx, 'clangTidy'), // clang-tidy 自身のオプション (コンパイラへの引数は cflags)
      ...ctx.sources,
      '--',
      ...incFlags(ctx),
      ...userCflags,
      ...clangTidySdkFlags(userCflags),
    ];
    const r = await exec(tidy, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseCompilerOutput(r.output, ctx.root, 'clang-tidy');
    return verdict(r.code, diags, cmdline(tidy, args) + r.output, { error: r.error, timedOut: r.timedOut });
  },
};

const scanBuild: StepDef = {
  id: 'scanBuild',
  label: 'scan-build',
  stage: 1,
  prerequisite: (ctx) =>
    first(
      needTool(ctx, 'scanBuild', 'scan-build'),
      ctx.hasMakefile ? needTool(ctx, 'make', 'make') : needTool(ctx, 'cc', 'clang'),
      noSources(ctx),
    ),
  async run(ctx) {
    const sb = ctx.tools.scanBuild!;
    const base = path.join(ctx.workDir, 'scan-build');
    const copy = path.join(base, 'src');
    const reports = path.join(base, 'report');
    fs.mkdirSync(reports, { recursive: true });
    // 元のツリーに残った *.o で make がコンパイルを省略しないよう、きれいなコピーの中でビルドする
    copyProject(ctx.root, copy, ctx.settings.workDirMaxMB * 1024 * 1024);
    const map = (p: string) => (p.startsWith(copy + path.sep) ? path.join(ctx.root, path.relative(copy, p)) : p);

    let log = '';
    let output = '';
    let code: number | null = 0;
    let error: string | undefined;
    let timedOut = false;
    const run = async (args: string[], cwd: string) => {
      log += cmdline(sb, args);
      const r = await exec(sb, args, { cwd, timeoutMs: staticMs(ctx), signal: ctx.signal });
      log += r.output;
      output += r.output;
      if (r.code !== 0) code = r.code ?? 1;
      error ??= r.error;
      timedOut ||= r.timedOut;
    };

    const makefile = ctx.hasMakefile ? findMakefile(ctx.targetRoot) : undefined; // ignoreMakefile が ON なら、Makefile があっても使わない
    if (ctx.settings.ignoreMakefile) log += '(c42checker.ignoreMakefile が ON のため、Makefile は使わず、.c を 1 つずつコンパイルします)\n';
    const targetCwd = path.join(copy, path.relative(ctx.root, ctx.targetRoot));
    if (makefile) {
      const target = ctx.settings.useMakeCheckTarget && makeTargetExists(makefile, 'check') ? ['check'] : [];
      // Makefile が CC を固定していても scan-build の ccc-analyzer が使われるよう、コマンドラインで CC を渡す
      await run(
        ['--status-bugs', '-o', reports, ...stepArgs(ctx, 'scanBuild'), 'sh', '-c', 'exec make -B CC="$CC" "$@"', 'sh', ...target],
        targetCwd,
      );
    } else {
      // Makefile が無い (または ignoreMakefile が ON) なら、.c を 1 つずつ ccc-analyzer でコンパイルする
      for (const file of ctx.sources) {
        const rel = path.join(copy, path.relative(ctx.root, file));
        await run(
          [
            '--status-bugs',
            '-o',
            reports,
            ...stepArgs(ctx, 'scanBuild'),
            'sh',
            '-c',
            'exec "$CC" "$@"',
            'sh',
            ...incFlags(ctx).map((f) => f.replace(ctx.root, copy)),
            ...extraCflags(ctx),
            '-c',
            rel,
            '-o',
            '/dev/null',
          ],
          copy,
        );
      }
    }
    const diags = parseCompilerOutput(output, copy, 'scan-build', map);
    return verdict(code, diags, log, { error, timedOut });
  },
};

const gccAnalyzer: StepDef = {
  id: 'gccAnalyzer',
  label: 'gcc -fanalyzer',
  stage: 1,
  prerequisite: (ctx) => first(needTool(ctx, 'gcc', 'gcc'), noSources(ctx)),
  async run(ctx) {
    const gcc = ctx.tools.gcc!;
    const outDir = path.join(ctx.workDir, 'gcc-analyzer');
    fs.mkdirSync(outDir, { recursive: true });
    // -fanalyzer は -fsyntax-only では動かないため、.o を作業ディレクトリに出力する
    const args = ['-fanalyzer', '-c', ...incFlags(ctx), ...extraCflags(ctx), ...stepArgs(ctx, 'gccAnalyzer'), ...ctx.sources];
    const r = await exec(gcc, args, { cwd: outDir, timeoutMs: staticMs(ctx), signal: ctx.signal });
    // macOS の /usr/bin/gcc (Apple clang) や古い GCC 等で -fanalyzer が未対応のときは skip にする
    if (
      r.code !== 0 &&
      /unknown argument:?\s*'-fanalyzer'|unrecognized command-line option\s+'-fanalyzer'/.test(r.output)
    ) {
      return {
        status: 'skip',
        diags: [],
        log: cmdline(gcc, args) + r.output,
        reason: 'この gcc は -fanalyzer に対応していません (macOS の /usr/bin/gcc は Apple clang のため未対応)',
        hint: 'macOS で gcc -fanalyzer を使うには `brew install gcc` で GNU GCC を入れてください (使わない場合はチェックを外してください)',
      };
    }
    // gcc は analyzer の警告でも終了コード 0 になるため、-Wanalyzer-* の診断を error として扱う
    const diags = parseCompilerOutput(r.output, ctx.root, 'gcc-analyzer').map((d) =>
      d.message.includes('[-Wanalyzer-') ? { ...d, severity: 'error' as const } : d,
    );
    return verdict(r.code, dedupe(diags), cmdline(gcc, args) + r.output, { error: r.error, timedOut: r.timedOut });
  },
};

/* ───────────── 段階 2 ───────────── */

const runMs = (ctx: Context) => ctx.settings.runTimeoutSec * 1000;

interface SanitizerSpec {
  id: StepId;
  label: string;
  dir: string; // .c42checker/<dir>/prog (sanitizer 同士は併用できないので別ビルド)
  flags: string[];
  env: (detectLeaks: number) => NodeJS.ProcessEnv;
  /** 実行時出力にこれが現れたら「sanitizer が報告した」とみなす */
  reported: RegExp;
  /** valgrind 同様、sanitizer 付きは遅いので制限時間に掛ける倍率 */
  timeoutFactor: number;
  /** LeakSanitizer を使う (ptrace 制限環境では detect_leaks=0 で再実行する) */
  leaks?: boolean;
  /** 起動直後の SEGV で、プロジェクトのコードに原因が見つからないものを、環境の問題として skip にする (TSan / MSan) */
  startupCrashIsEnv?: boolean;
  /**
   * setarch -R (ASLR 無効) 経由で起動する (TSan / MSan)。
   * これらはシャドウメモリの配置が固定で、カーネルの ASLR の乱数が大きいと、確率的に起動できない。
   */
  noAslr?: boolean;
}

/**
 * sanitizer 付きのプログラムが、ユーザーのコードとは無関係に起動時に落ちたか。
 * - 報告も出さずに SEGV で終わった、または
 * - SEGV の報告があるが、スタックにプロジェクトのフレームが無く、sanitizer のランタイム内 (`__msan_init` など) で落ちている
 * TSan / MSan がカーネルの ASLR 設定などと合わない環境で起きる。ユーザーのコードが落ちた場合は、スタックにそのフレームが出る。
 */
export function isSanitizerStartupCrash(output: string, signal: string | null, hasProjectFrame: boolean): boolean {
  if (hasProjectFrame) return false;
  const segv = signal === 'SIGSEGV' || /DEADLYSIGNAL|SEGV on unknown address/.test(output);
  if (!segv) return false;
  const silent = !/Sanitizer/.test(output);
  const inRuntime = /__(?:msan|tsan)_init|\b(?:msan|tsan|__sanitizer|__tsan|__msan)::|libclang_rt\.(?:msan|tsan)/.test(output);
  return silent || inRuntime;
}

// sanitizer のランタイム (libclang_rt.*) が無い / このツールチェーンが未対応のとき。ユーザーのコードの問題ではない
const RUNTIME_MISSING =
  /libclang_rt\.[a-z0-9_.-]+\.(?:a|dylib)|library 'clang_rt\.[^']*' not found|library not found for -lclang_rt|unsupported (?:option|argument) '[^']*'.*-fsanitize|unsupported option '-fsanitize|invalid argument '[^']*' to -fsanitize/;
// TSan / MSan がカーネルの ASLR 設定などで起動できないとき (環境依存の既知の問題)
const CANNOT_START = /unexpected memory mapping|ThreadSanitizer: unsupported|MemorySanitizer: unsupported|FATAL: (Thread|Memory)Sanitizer: .*(mapping|ASLR)/i;

export interface AslrState {
  /** この項目は ASLR 無効 (setarch -R) で起動する対象か (TSan / MSan) */
  noAslr: boolean;
  /** setarch -R 経由で起動した (それでも起動できなかった) */
  viaSetarch: boolean;
  /** setarch が PATH に無かった */
  setarchMissing: boolean;
  /** setarch はあったが、personality を変えられなかった (seccomp など) */
  personalityFailed: boolean;
}

/** 起動できず skip にしたときの対処案。setarch -R (ASLR 無効) で自動的に回避を試みた結果に合わせる。 */
export function aslrHint(s: AslrState, platform: NodeJS.Platform = process.platform): string {
  const drop = 'その場合は、この項目のチェックを外してください';
  if (!s.noAslr) return `ログの先頭を確認してください。${drop}`;
  if (s.viaSetarch) {
    return `setarch -R で ASLR を無効にしても起動できませんでした。ASLR 以外の原因 (clang の版とカーネルの組み合わせ、sanitizer のランタイムなど) の可能性があります。ログの先頭を確認してください。${drop}`;
  }
  if (s.setarchMissing) {
    if (platform === 'darwin') {
      return `macOS では setarch による ASLR 無効化が使えないため起動できない場合があります。${drop}`;
    }
    return `setarch (util-linux) が PATH に無いため、ASLR を無効にできませんでした (TSan / MSan は ASLR 無効で起動しないと、環境によって起動できません)。util-linux を入れてください。${drop}`;
  }
  if (s.personalityFailed) {
    return `この環境では setarch -R が使えません (コンテナの seccomp など、ASLR を変える権限が無い)。sudo が使える環境なら、\`sudo sysctl vm.mmap_rnd_bits=28\` で回避できることがあります。${drop}`;
  }
  return `ログの先頭を確認してください。${drop}`;
}

/** ASan+UBSan / TSan / MSan は、項目ごとに別ビルド・別実行にする (複数選択すると複数回に分けて実行される)。 */
function sanitizerStep(spec: SanitizerSpec): StepDef {
  return {
    id: spec.id,
    label: spec.label,
    stage: 2,
    prerequisite: (ctx) => first(needTool(ctx, 'cc', 'clang'), noSources(ctx), needMain(ctx)),
    async run(ctx) {
      const flags = ['-g', '-O1', '-fno-omit-frame-pointer', '-pthread', ...spec.flags];
      const b = await buildBinary(ctx, path.join(ctx.workDir, spec.dir), flags, 'clang', spec.id);
      if (!b.ok) {
        if (RUNTIME_MISSING.test(b.output)) {
          const hint =
            process.platform === 'darwin'
              ? 'macOS の Apple clang (および一般的な macOS 環境) は MSan 等の一部 sanitizer に非対応です。この項目のチェックを外してください'
              : 'clang の sanitizer ランタイム (Ubuntu: libclang-rt-<版>-dev、Arch: compiler-rt) が必要です。sudo の無い校舎では、この項目のチェックを外してください';
          return {
            status: 'skip',
            diags: [],
            log: b.output,
            reason: `${spec.label} のランタイムが使えません (この clang が未対応、または libclang_rt が未導入)`,
            hint,
          };
        }
        return { status: 'fail', diags: b.diags, log: b.output, reason: `${spec.label} 用のビルドに失敗しました` };
      }
      const timeoutMs = runMs(ctx) * spec.timeoutFactor;
      const launch = (viaSetarch: boolean): { cmd: string; args: string[] } =>
        viaSetarch
          ? { cmd: ctx.tools.setarch!, args: [...machineArch(), '-R', b.bin, ...ctx.settings.runArgs] }
          : { cmd: b.bin, args: ctx.settings.runArgs };
      const runWith = (detectLeaks: number, viaSetarch: boolean) => {
        const l = launch(viaSetarch);
        return exec(l.cmd, l.args, {
          cwd: ctx.root,
          timeoutMs,
          signal: ctx.signal,
          env: { ...process.env, ...spec.env(detectLeaks) },
        });
      };
      let viaSetarch = !!spec.noAslr && !!ctx.tools.setarch;
      let personalityFailed = false;
      let r = await runWith(1, viaSetarch);
      let log = b.output + cmdline(launch(viaSetarch).cmd, launch(viaSetarch).args);
      // setarch 自体が personality を変えられない環境 (seccomp など) では、ASLR を無効化せずに実行し直す
      if (viaSetarch && /setarch: .*personality/i.test(r.output)) {
        log += r.output + '[c42checker] setarch -R が使えない環境のため、ASLR を無効化せずに実行し直します\n';
        viaSetarch = false;
        personalityFailed = true;
        r = await runWith(1, false);
        log += cmdline(launch(false).cmd, launch(false).args);
      }
      if (
        spec.leaks &&
        /LeakSanitizer has encountered a fatal error|LeakSanitizer does not work under ptrace|detect_leaks is not supported on this platform|LeakSanitizer is not supported/i.test(
          r.output,
        )
      ) {
        log += r.output + '\n[c42checker] この環境では LeakSanitizer が使えないため、リーク検査なしで再実行します (リークは valgrind や macOS の `leaks (macOS)` 項目で確認してください)\n';
        r = await runWith(0, viaSetarch);
      }
      log += r.output;
      const aslr: AslrState = { noAslr: !!spec.noAslr, viaSetarch, setarchMissing: !ctx.tools.setarch, personalityFailed };
      const aslrNote = spec.noAslr ? (viaSetarch ? ' (setarch -R で ASLR を無効にしても起動できませんでした)' : ' (setarch -R を使えないため、ASLR は無効にしていません)') : '';
      if (CANNOT_START.test(r.output)) {
        return {
          status: 'skip',
          diags: [],
          log,
          reason: `${spec.label} がこの環境で起動できませんでした (メモリマップ / ASLR 設定が原因の既知の問題の可能性)${aslrNote}`,
          hint: aslrHint(aslr),
        };
      }
      const diags = parseSanitizer(r.output, ctx.root);
      if (spec.startupCrashIsEnv && isSanitizerStartupCrash(r.output, r.signal, diags.length > 0)) {
        return {
          status: 'skip',
          diags: [],
          log,
          reason: `${spec.label} 付きのプログラムが、起動時に落ちました (プロジェクトのコードには原因が見つからず、この環境では使えない可能性が高い)${aslrNote}`,
          hint: aslrHint(aslr),
        };
      }
      if (r.timedOut) {
        return {
          status: 'skip',
          diags: [],
          log,
          reason: `制限時間 ${timeoutMs / 1000} 秒で中断したため検査が完了していません`,
          hint: '`c42checker.runTimeoutSec` を延ばす、`c42checker.runArgs` で終了する引数を渡す、または GUI / 無限ループの課題ならこの項目のチェックを外してください',
        };
      }
      const reported = spec.reported.test(r.output);
      const crashed = r.signal !== null;
      const failed = reported || crashed || !!r.error;
      return {
        status: failed ? 'fail' : 'pass',
        diags,
        log,
        reason: failed
          ? r.error ?? (reported ? `${spec.label} が問題を報告しました` : `シグナル ${r.signal} で終了しました`)
          : undefined,
      };
    },
  };
}

const asanUbsan = sanitizerStep({
  id: 'asanUbsan',
  label: 'ASan + UBSan',
  dir: 'asan',
  flags: ['-fsanitize=address,undefined', '-fno-sanitize-recover=undefined'],
  env: (leaks) => ({ ASAN_OPTIONS: `detect_leaks=${leaks}:color=never`, UBSAN_OPTIONS: 'print_stacktrace=1:color=never' }),
  reported: /ERROR: (Address|Leak)Sanitizer|runtime error:/,
  timeoutFactor: 1,
  leaks: true,
});

const tsan = sanitizerStep({
  id: 'tsan',
  label: 'TSan',
  dir: 'tsan',
  flags: ['-fsanitize=thread'],
  env: () => ({ TSAN_OPTIONS: 'color=never' }),
  reported: /WARNING: ThreadSanitizer/,
  timeoutFactor: 3,
  startupCrashIsEnv: true,
  noAslr: true,
});

const msan = sanitizerStep({
  id: 'msan',
  label: 'MSan',
  dir: 'msan',
  // MSan は clang 専用。未初期化値の発生元を出すため origins を追跡する
  flags: ['-fsanitize=memory', '-fsanitize-memory-track-origins'],
  env: () => ({ MSAN_OPTIONS: 'color=never' }),
  reported: /WARNING: MemorySanitizer/,
  timeoutFactor: 3,
  startupCrashIsEnv: true,
  noAslr: true,
});

const valgrind: StepDef = {
  id: 'valgrind',
  label: 'valgrind',
  stage: 2,
  prerequisite: (ctx) => first(needTool(ctx, 'valgrind', 'valgrind'), needTool(ctx, 'cc', 'clang'), noSources(ctx), needMain(ctx)),
  async run(ctx) {
    const b = await buildBinary(ctx, path.join(ctx.workDir, 'valgrind'), ['-g', '-O0', '-fno-omit-frame-pointer'], 'clang');
    if (!b.ok) {
      return { status: 'fail', diags: b.diags, log: b.output, reason: 'valgrind 用のビルドに失敗しました' };
    }
    const EXIT = 99;
    const args = [
      ...normalizeArgs(ctx.settings.valgrindArgs, ctx.root), // 既定: --leak-check=full --show-leak-kinds=all --track-fds=yes
      `--error-exitcode=${EXIT}`, // 判定に必要なので、設定では外せない
      '--fullpath-after=',
      ...stepArgs(ctx, 'valgrind'), // valgrind 自身のオプション (コンパイラへの引数は cflags / ldflags / libs)
      b.bin,
      ...ctx.settings.runArgs,
    ];
    const r = await exec(ctx.tools.valgrind!, args, {
      cwd: ctx.root,
      timeoutMs: runMs(ctx) * 5,
      signal: ctx.signal,
    });
    const log = b.output + cmdline('valgrind', args) + r.output;
    if (r.timedOut) {
      return {
        status: 'skip',
        diags: [],
        log,
        reason: `制限時間 ${ctx.settings.runTimeoutSec * 5} 秒で中断したため検査が完了していません`,
        hint: '`c42checker.runTimeoutSec` を延ばす、`c42checker.runArgs` で終了する引数を渡す、または GUI / 無限ループの課題ならこの項目のチェックを外してください',
      };
    }
    const parsed = parseValgrind(r.output, ctx.root);
    const failed = r.code === EXIT || parsed.fdLeaks > 0 || !!r.error;
    return {
      status: failed ? 'fail' : 'pass',
      diags: parsed.diags,
      log,
      reason: failed
        ? r.error ?? (r.code === EXIT ? 'valgrind がエラーを報告しました' : `閉じられていない file descriptor が ${parsed.fdLeaks} 件あります`)
        : undefined,
    };
  },
};

const LEAKS_ENV_ERROR = /cannot examine process|for security reasons|Operation not permitted|task_for_pid|Unable to inspect/i;

const leaks: StepDef = {
  id: 'leaks',
  label: 'leaks (macOS)',
  stage: 2,
  note: 'macOS 標準の `leaks -atExit` でメモリリークを検査します (`MallocStackLogging=1`)。Linux では未検出のため skip になります。',
  prerequisite: (ctx) => first(needTool(ctx, 'leaks', 'leaks'), needTool(ctx, 'cc', 'clang'), noSources(ctx), needMain(ctx)),
  async run(ctx) {
    const b = await buildBinary(ctx, path.join(ctx.workDir, 'leaks'), ['-g', '-O0', '-fno-omit-frame-pointer'], 'clang');
    if (!b.ok) {
      return { status: 'fail', diags: b.diags, log: b.output, reason: 'leaks 用のビルドに失敗しました' };
    }
    const args = ['-atExit', ...stepArgs(ctx, 'leaks'), '--', b.bin, ...ctx.settings.runArgs];
    const r = await exec(ctx.tools.leaks!, args, {
      cwd: ctx.root,
      timeoutMs: runMs(ctx) * 3,
      signal: ctx.signal,
      env: { ...process.env, MallocStackLogging: '1' },
    });
    const log = b.output + cmdline('leaks', args) + r.output;
    if (r.timedOut) {
      return {
        status: 'skip',
        diags: [],
        log,
        reason: `制限時間 ${ctx.settings.runTimeoutSec * 3} 秒で中断したため検査が完了していません`,
        hint: '`c42checker.runTimeoutSec` を延ばす、`c42checker.runArgs` で終了する引数を渡す、または GUI / 無限ループの課題ならこの項目のチェックを外してください',
      };
    }
    const parsed = parseLeaks(r.output, ctx.root);
    if (parsed.leakCount === 0 && r.code !== 0 && LEAKS_ENV_ERROR.test(r.output)) {
      return {
        status: 'skip',
        diags: [],
        log,
        reason: 'macOS の権限 / セキュリティ制限により leaks がプロセスを検査できませんでした',
        hint: 'ターミナルで `DevToolsSecurity -enable` を確認するか、Xcode Command Line Tools / Developer Mode の設定を確認してください',
      };
    }
    const leaked = parsed.leakCount > 0 || (r.code === 1 && !r.error);
    const failed = leaked || r.signal !== null || !!r.error || (r.code !== 0 && r.code !== null);
    return {
      status: failed ? 'fail' : 'pass',
      diags: parsed.diags,
      log,
      reason: failed
        ? r.error ??
          (leaked
            ? parsed.leakCount > 0
              ? `leaks がメモリリークを検出しました (${parsed.leakCount} 件, ${parsed.leakedBytes} bytes)`
              : 'leaks がメモリリークを検出しました'
            : r.signal !== null
              ? `シグナル ${r.signal} で終了しました`
              : `leaks が終了コード ${r.code} で終了しました`)
        : undefined,
    };
  },
};

const cbmc: StepDef = {
  id: 'cbmc',
  label: 'CBMC (任意)',
  stage: 2,
  prerequisite: (ctx) => first(needTool(ctx, 'cbmc', 'cbmc'), noSources(ctx), needMain(ctx)),
  async run(ctx) {
    const args = [
      ...buildInputs(ctx).files,
      ...incFlags(ctx),
      '--bounds-check',
      '--pointer-check',
      '--signed-overflow-check',
      '--unwind',
      '8',
      ...stepArgs(ctx, 'cbmc'),
    ];
    const r = await exec(ctx.tools.cbmc!, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseCbmc(r.output, ctx.root);
    // cbmc: 0 = 検証成功 / 10 = 反例あり / その他 = ツールの失敗
    return verdict(r.code, diags, cmdline('cbmc', args) + r.output, { error: r.error, timedOut: r.timedOut });
  },
};

const framaC: StepDef = {
  id: 'framaC',
  label: 'Frama-C Eva (任意)',
  stage: 2,
  prerequisite: (ctx) => first(needTool(ctx, 'framaC', 'frama-c'), noSources(ctx), needMain(ctx)),
  async run(ctx) {
    const args = ['-eva', '-eva-precision', '1', ...incFlags(ctx).map((f) => `-cpp-extra-args=${f}`), ...stepArgs(ctx, 'framaC'), ...buildInputs(ctx).files];
    const r = await exec(ctx.tools.framaC!, args, { cwd: ctx.root, timeoutMs: staticMs(ctx), signal: ctx.signal });
    const diags = parseFramaC(r.output, ctx.root);
    return verdict(r.code, diags, cmdline('frama-c', args) + r.output, { error: r.error, timedOut: r.timedOut });
  },
};

/** 実行順 (段階 1 → 段階 2、段階内は宣言順)。 */
const PYTHON_STEPS: ReadonlySet<StepId> = new Set<StepId>(['autotyping', 'flake8', 'mypy']);

/** .c / .h が 1 つも無く .py だけのプロジェクトか (C 向けの項目は skip にする)。 */
function pythonOnly(ctx: Context): boolean {
  return ctx.sources.length === 0 && ctx.headers.length === 0 && ctx.pySources.length > 0;
}

const PYTHON_ONLY: Skip = { reason: 'Python のみのプロジェクトのため、C 向けの項目をスキップしました' };

const ALL_STEPS: StepDef[] = [cFormatter, autotyping, norminette, normExtraStep, makefileStep, warnings, clangTidy, scanBuild, gccAnalyzer, flake8, mypy, asanUbsan, tsan, msan, valgrind, leaks, cbmc, framaC];

export const STEPS: StepDef[] = ALL_STEPS.map((s) =>
  PYTHON_STEPS.has(s.id) ? s : { ...s, prerequisite: (ctx: Context) => (pythonOnly(ctx) ? PYTHON_ONLY : s.prerequisite(ctx)) },
);

export function stepById(id: StepId): StepDef {
  const s = STEPS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown step: ${id}`);
  return s;
}
