import { STEP_TOOL } from './tools';
import type { Settings, Tools } from './types';

/**
 * 未インストールのツールの導入手順 (案内用の文章)。コマンドは、この環境では実行して確かめていない
 * (パッケージ名やコマンドは、各ツールの公式の案内に沿っているが、OS やバージョンで変わりうる)。
 */
export interface ToolGuide {
  /** 表示名 */
  name: string;
  /** 何のために使うか */
  purpose: string;
  /** Linux (Debian / Ubuntu と Arch) */
  linux: string[];
  macos: string[];
  /** 補足 (注意点・校舎の環境など) */
  note?: string;
  /** pipx で入れるツールか (pipx 自体の導入手順を添える) */
  pipx?: boolean;
}

export const PIPX_STEPS: Record<'linux' | 'macos', string[]> = {
  linux: ['sudo apt install pipx   (Arch: sudo pacman -S python-pipx)', 'pipx ensurepath', 'ターミナルと VS Code を開き直す (PATH を反映するため)'],
  macos: ['brew install pipx', 'pipx ensurepath', 'ターミナルと VS Code を開き直す (PATH を反映するため)'],
};

export const TOOL_GUIDES: Record<keyof Tools, ToolGuide> = {
  cc: {
    name: 'clang',
    purpose: '警告強化ビルド・sanitizer・構文チェックのコンパイラ',
    linux: ['Debian / Ubuntu: sudo apt install clang', 'Arch: sudo pacman -S clang'],
    macos: ['xcode-select --install   (Apple clang。または brew install llvm)'],
  },
  tidy: {
    name: 'clang-tidy',
    purpose: '静的解析 (clang-tidy)',
    linux: ['Debian / Ubuntu: sudo apt install clang-tidy', 'Arch: sudo pacman -S clang'],
    macos: ['brew install llvm'],
    note: 'Homebrew の llvm は PATH に入らないことがあります。この拡張は /opt/homebrew/opt/llvm/bin などを自動で探します',
  },
  scanBuild: {
    name: 'scan-build',
    purpose: '静的解析 (clang static analyzer)',
    linux: ['Debian / Ubuntu: sudo apt install clang-tools', 'Arch: sudo pacman -S clang-analyzer'],
    macos: ['brew install llvm'],
  },
  gcc: {
    name: 'GNU gcc',
    purpose: 'gcc -fanalyzer (GCC 10 以降が必要)',
    linux: ['Debian / Ubuntu: sudo apt install gcc', 'Arch: sudo pacman -S gcc'],
    macos: ['brew install gcc'],
    note: 'macOS の /usr/bin/gcc は Apple clang のため使えません (Homebrew の gcc-NN が必要)',
  },
  valgrind: {
    name: 'valgrind',
    purpose: 'メモリ検査 (動的)',
    linux: ['Debian / Ubuntu: sudo apt install valgrind', 'Arch: sudo pacman -S valgrind'],
    macos: ['valgrind は macOS (特に Apple Silicon) で動かないことが多いです。代わりに「leaks (macOS)」を有効にし、valgrind のチェックを外してください'],
  },
  leaks: {
    name: 'leaks (macOS)',
    purpose: 'macOS 標準のメモリリーク検査',
    linux: ['Linux には無いツールです。valgrind を使ってください'],
    macos: ['xcode-select --install'],
  },
  norminette: {
    name: 'norminette',
    purpose: 'Norm の検査 (.c / .h)',
    linux: ['pipx install norminette'],
    macos: ['pipx install norminette'],
    note: '校舎では標準で入っています。自分の機では pipx で入れます',
    pipx: true,
  },
  make: {
    name: 'make',
    purpose: 'Makefile のビルドと検査',
    linux: ['Debian / Ubuntu: sudo apt install make', 'Arch: sudo pacman -S make'],
    macos: ['xcode-select --install'],
  },
  cbmc: {
    name: 'cbmc',
    purpose: '有界モデル検査 (既定 OFF)',
    linux: ['Debian / Ubuntu: sudo apt install cbmc'],
    macos: ['brew install cbmc'],
    note: 'ネイティブ版のみ対応です (Docker image は使いません)',
  },
  framaC: {
    name: 'Frama-C',
    purpose: '形式検証 (既定 OFF)',
    linux: ['Debian / Ubuntu: sudo apt install frama-c', 'または opam: opam install frama-c'],
    macos: ['brew install frama-c   (無ければ opam install frama-c)'],
    note: '公式: https://frama-c.com/html/get-frama-c.html。ネイティブ版のみ対応です',
  },
  ctags: {
    name: 'universal-ctags',
    purpose: 'ヘッダへのプロトタイプ同期と、Norm (*) の include 判定',
    linux: ['Debian / Ubuntu: sudo apt install universal-ctags', 'Arch: sudo pacman -S ctags'],
    macos: ['brew install universal-ctags'],
    note: 'Universal Ctags が必要です (BSD 版の ctags は使えません)',
  },
  setarch: {
    name: 'setarch',
    purpose: 'TSan / MSan を ASLR 無効で起動する',
    linux: ['util-linux に含まれます: sudo apt install util-linux'],
    macos: ['macOS には無く、不要です'],
  },
  cFormatter: {
    name: 'c_formatter_42',
    purpose: 'norminette の前の自動整形',
    linux: ['pipx install c-formatter-42'],
    macos: ['pipx install c-formatter-42'],
    pipx: true,
  },
  flake8: { name: 'flake8', purpose: 'Python の静的検査', linux: ['pipx install flake8'], macos: ['pipx install flake8'], pipx: true },
  mypy: { name: 'mypy', purpose: 'Python の型検査', linux: ['pipx install mypy'], macos: ['pipx install mypy'], pipx: true },
  autotyping: {
    name: 'autotyping',
    purpose: 'Python の型注釈を静的に自動挿入 (LibCST ベース。コードは実行しない)',
    linux: ['pipx install autotyping'],
    macos: ['pipx install autotyping'],
    pipx: true,
  },
};

/** 未インストールのツールの導入手順 (標準出力・ウィンドウに出す文章)。macOS 以外は Linux の手順を出す。 */
export function installGuide(keys: readonly (keyof Tools)[], platform: NodeJS.Platform = process.platform): string {
  const os: 'linux' | 'macos' = platform === 'darwin' ? 'macos' : 'linux';
  const uniq = [...new Set(keys)];
  if (uniq.length === 0) return '未インストールのツールはありません。\n';
  let out = `── 必要なツールの導入手順 (${os === 'macos' ? 'macOS' : 'Linux'}) ──\n`;
  out += `次の ${uniq.length} 個のツールが見つかりませんでした。入れると、skip されていた項目が実行できるようになります。\n`;
  uniq.forEach((k, i) => {
    const g = TOOL_GUIDES[k];
    out += `\n${i + 1}. ${g.name} — ${g.purpose}\n`;
    for (const line of g[os]) out += `     $ ${line}\n`;
    if (g.note) out += `     (${g.note})\n`;
  });
  if (uniq.some((k) => TOOL_GUIDES[k].pipx)) {
    out += `\n[pipx が無い場合] pip 系のツールは pipx で入れます (https://pipx.pypa.io/stable/installation/):\n`;
    PIPX_STEPS[os].forEach((l, i) => (out += `     ${i + 1}) ${l}\n`));
  }
  out += '\n入れたあとは、もう一度 c42checker を実行してください (ツールは実行のたびに探し直します)。\n';
  return out;
}

/** skip した項目の結果から、未インストールのツールの一覧を取り出す (重複なし)。 */
export function missingTools(results: readonly { status: string; missingTool?: keyof Tools }[]): (keyof Tools)[] {
  return [...new Set(results.filter((r) => r.status === 'skip' && r.missingTool).map((r) => r.missingTool!))];
}

/** チェックを入れている項目が使うツールのうち、見つかっていないもの (コマンド「ツールの導入手順を表示」用)。 */
export function missingForChecks(settings: Pick<Settings, 'checks'>, tools: Tools): (keyof Tools)[] {
  const keys: (keyof Tools)[] = [];
  for (const [id, on] of Object.entries(settings.checks)) {
    const key = STEP_TOOL[id as keyof typeof STEP_TOOL];
    if (on && key && !tools[key] && !keys.includes(key)) keys.push(key);
  }
  return keys;
}
