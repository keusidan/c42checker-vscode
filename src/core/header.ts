import * as fs from 'node:fs';
import * as path from 'node:path';
import { normTargets } from './steps';
import type { Context } from './types';

/**
 * 42 ヘッダ (stdheader) の自動追加。形式は公式の stdheader.vim と同じ (80 桁・11 行)。
 * 設定 (login / メール) が無い・形式が不正なときは、追加せずに理由を返す。
 */

const ASCII_ART = [
  '        :::      ::::::::',
  '      :+:      :+:    :+:',
  '    +:+ +:+         +:+  ',
  '  +#+  +:+       +#+     ',
  '+#+#+#+#+#+   +#+        ',
  '     #+#    #+#          ',
  '    ###   ########.fr    ',
];
const LENGTH = 80;
const MARGIN = 5;
/** 左の文章に使える桁数 (stdheader.vim と同じ) */
const LEFT_MAX = LENGTH - MARGIN * 3 - ASCII_ART[0].length + 1;

export const HEADER_LINES = 11;

function textLine(left: string, right: string): string {
  const l = left.slice(0, LEFT_MAX);
  return '/*' + ' '.repeat(MARGIN - 2) + l + ' '.repeat(LENGTH - MARGIN * 2 - l.length - right.length) + right + ' '.repeat(MARGIN - 2) + '*/';
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function headerDate(d: Date): string {
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 11 行の 42 ヘッダ (各行の末尾は改行)。 */
export function buildHeader(filename: string, user: string, mail: string, now: Date): string {
  const rule = '/* ' + '*'.repeat(LENGTH - 6) + ' */';
  const date = headerDate(now);
  return (
    [
      rule,
      textLine('', ''),
      textLine('', ASCII_ART[0]),
      textLine(filename, ASCII_ART[1]),
      textLine('', ASCII_ART[2]),
      textLine(`By: ${user} <${mail}>`, ASCII_ART[3]),
      textLine('', ASCII_ART[4]),
      textLine(`Created: ${date} by ${user}`, ASCII_ART[5]),
      textLine(`Updated: ${date} by ${user}`, ASCII_ART[6]),
      textLine('', ''),
      rule,
    ].join('\n') + '\n'
  );
}

/** 先頭に 42 ヘッダ (11 行のコメント) があるか。形式の細かい不備は、norminette と Norm (*) の 42header 規則が検査する。 */
export function hasHeader(text: string): boolean {
  return /^\/\*\s*\*{20,}\s*\*\/\s*\n/.test(text);
}

/** 設定した login とメールの形式を検査する。問題があれば、その理由を返す。 */
export function validateHeaderIdentity(user: string, mail: string): string | undefined {
  if (user.trim() === '' || mail.trim() === '') {
    const missing = [user.trim() === '' ? 'c42checker.header.user' : '', mail.trim() === '' ? 'c42checker.header.mail' : ''].filter(Boolean);
    return `${missing.join(' / ')} が設定されていません`;
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(user)) return `login "${user}" の形式が不正です (小文字の英数字・ハイフン・アンダースコアだけ)`;
  if (/^marvin$/i.test(user) || /^marvin@/i.test(mail)) return `login / メールが既定の値 (marvin) のままです`;
  if (!/^[^@\s<>]+@student\.[\w.-]+$/.test(mail)) return `メール "${mail}" が、学生メール (login@student.<キャンパス>) の形ではありません`;
  if (`By: ${user} <${mail}>`.length > LEFT_MAX) return `"By: ${user} <${mail}>" が、ヘッダに収まる長さ (${LEFT_MAX} 文字) を超えています`;
  return undefined;
}

export type HeaderPlan =
  | { status: 'present' }
  | { status: 'add'; header: string }
  | { status: 'error'; message: string };

/**
 * ファイルの内容から、ヘッダの追加計画を作る。ヘッダがあれば何もしない (日時の更新もしない)。
 * 無ければ、設定を検査して追加する内容を返す。設定が無い・不正なら error (何も書かない)。
 */
export function planHeader(text: string, file: string, user: string, mail: string, now: Date): HeaderPlan {
  if (hasHeader(text)) return { status: 'present' };
  const problem = validateHeaderIdentity(user, mail);
  if (problem) return { status: 'error', message: `42 ヘッダを追加できません: ${problem}` };
  return { status: 'add', header: buildHeader(path.basename(file), user, mail, now) };
}

export type FileHeaderPlan = HeaderPlan | { status: 'skip'; reason: string };

/**
 * 保存したファイルに対する、ヘッダ追加の計画。設定 header.autoAdd が OFF、または検査の対象外
 * (targetDir の外 / c42checker.normExclude で除外。既定の main.c など) のファイルは skip。
 */
export function planFileHeader(ctx: Context, file: string, now: Date = new Date()): FileHeaderPlan {
  const abs = path.resolve(file);
  if (!ctx.settings.headerAutoAdd) return { status: 'skip', reason: '設定 c42checker.header.autoAdd が OFF です' };
  if (!normTargets(ctx).some((f) => path.resolve(f) === abs)) return { status: 'skip', reason: '対象外です (targetDir の外、または c42checker.normExclude で除外)' };
  let text: string;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    return { status: 'error', message: `42 ヘッダの追加のため、${path.basename(abs)} を読めませんでした: ${e instanceof Error ? e.message : String(e)}` };
  }
  return planHeader(text, abs, ctx.settings.headerUser, ctx.settings.headerMail, now);
}
