export const STEP_IDS = [
  'cFormatter', // norminette の前に走らせる整形 (ファイルを書き換える)
  'autotyping', // Python: 型注釈を静的に挿入する (ファイルを書き換える)
  'norminette',
  'normExtra', // Norm の (*) 規則 (norminette が検査しない規則) の、自動で判定できる部分
  'makefile', // Norm III.11 の Makefile の規則 (norminette は Makefile を検査しない)
  'warnings',
  'clangTidy',
  'scanBuild',
  'gccAnalyzer',
  'flake8', // Python
  'mypy', // Python (型検査)
  'asanUbsan',
  'tsan',
  'msan',
  'valgrind',
  'leaks',
  'cbmc',
  'framaC',
] as const;
export type StepId = (typeof STEP_IDS)[number];

export type Stage = 1 | 2;
export type StepStatus = 'pass' | 'fail' | 'skip';
export type Severity = 'error' | 'warning' | 'info';
export type FailFast = 'stage' | 'step';
export type CompdbSource = 'auto' | 'files' | 'make-n' | 'clang-MJ';
/** 波線の色の段階。エディタのテーマの error / warning / information / hint の色になる (任意の色は VS Code の仕様上、使えない) */
export type DiagLevel = 'error' | 'warning' | 'information' | 'hint';
export const DIAG_LEVELS: readonly DiagLevel[] = ['error', 'warning', 'information', 'hint'];

export interface Diag {
  file: string; // 絶対パス
  line: number; // 1 始まり
  col: number; // 1 始まり (不明なら 1)
  severity: Severity;
  message: string;
  source: string; // ツール名
}

export interface StepOutcome {
  status: StepStatus;
  diags: Diag[];
  log: string;
  /** skip / fail の理由 (1 行) */
  reason?: string;
  /** skip のときの対処案 */
  hint?: string;
  /** 未インストールのために skip したツール (導入手順の案内に使う) */
  missingTool?: keyof Tools;
}

export interface StepResult extends StepOutcome {
  id: StepId | 'prepare' | 'debug-build';
  label: string;
  stage: number;
  ms: number;
}

export interface Settings {
  targetDir: string;
  includePaths: string[];
  runArgs: string[];
  useMakeCheckTarget: boolean;
  /** true なら、Makefile があっても使わない (scan-build / compile_commands.json は、ソース一覧と compile.* の引数で動く。Makefile の検査 (III.11) は skip) */
  ignoreMakefile: boolean;
  failFast: FailFast;
  minFreeSpaceMB: number;
  workDirMaxMB: number;
  runTimeoutSec: number;
  staticTimeoutSec: number;
  mainFile: string;
  compdbIncludeMain: boolean;
  compdbSource: CompdbSource;
  debugSanitizer: boolean;
  /** プロトタイプ同期: 書き換え対象のヘッダ (root からの相対パス。空なら自動判定) */
  protoHeader: string;
  /** プロトタイプ同期: 関数定義を抽出する .c のディレクトリ (空なら targetDir) */
  protoSourceDir: string;
  protoSyncOnRun: boolean;
  protoSyncOnSave: boolean;
  /** 同じ関数がマーカーの外 (手書き) で既に宣言されていれば、ブロックには入れない */
  protoSkipExisting: boolean;
  /** マーカーの外の手書きの宣言も、ソースの型 (戻り値・引数の型) に合わせて書き換える */
  protoUpdateExisting: boolean;
  /** コンパイル引数 (VS Code の settings.json の c42checker.compile.* / clangTidy.* / valgrind.*) */
  /** true なら、norminette の関数の引数についての指摘 (TOO_MANY_ARGS など) を結果から除く */
  norminetteIgnoreParameterErrors: boolean;
  /** norminette と c_formatter_42 の対象から外すファイル (パターン)。既定: main.c */
  normExclude: string[];
  /** normExtra (Norm の (*) 規則) の検査から外す規則の id */
  normExtraDisable: string[];
  /** true なら、normExtra の review (疑わしいだけ) も fail にする */
  normExtraReviewAsFail: boolean;
  /** true なら、コンパイラで未使用と確かめた #include を、ファイルから削除する (.c42checker/include-backup/ に退避) */
  normExtraRemoveUnusedIncludes: boolean;
  /** true なら、include の二重指定 (同じヘッダを 2 回 / ヘッダとソースの両方で include) も検出する */
  normExtraDetectDuplicateIncludes: boolean;
  /** false なら、関数の引数名を bad-variable-name の対象にしない (ローカル変数は引き続き検査する) */
  normExtraCheckParameterNames: boolean;
  /** normExtra の bad-variable-name で、許可する 1 文字の変数名 */
  normExtraShortNames: string[];
  /** true なら、保存した .c / .h に 42 ヘッダが無ければ、先頭に自動で追加する (login / メールは headerUser / headerMail。未設定・不正ならエラーにして何も書かない) */
  headerAutoAdd: boolean;
  headerUser: string;
  headerMail: string;
  /** true なら、.c / .h を保存したとき、そのファイルだけを norminette と Norm (*) 規則で自動検査して波線を更新する */
  normOnSave: boolean;
  /** 波線の色 (エディタのテーマの error / warning / information / hint の色になる)。ソースごとに分ける */
  normSeverityNorminette: DiagLevel;
  normSeverityNormExtraError: DiagLevel;
  normSeverityNormExtraReview: DiagLevel;
  /** true なら mypy を --strict で実行する (注釈の無い関数・引数・戻り値も error)。false なら --check-untyped-defs のみ */
  pythonStrict: boolean;
  /** flake8 / mypy / autotyping の対象から外す .py (normExclude と同じ書式) */
  pythonExclude: string[];
  /** autotyping の挿入範囲: safe = --safe / aggressive = --aggressive */
  pythonAutotypingProfile: 'safe' | 'aggressive';
  /** true なら autotyping に --guess-common-names (引数名から型を推測) を付ける */
  pythonAutotypingGuessNames: boolean;
  compileCflags: string[];
  compileLdflags: string[];
  compileLibs: string[];
  compileWarningFlags: string[];
  compilePerStep: Partial<Record<StepId, string[]>>;
  clangTidyChecks: string;
  valgrindArgs: string[];
  checks: Record<StepId, boolean>;
}

export const DEFAULT_CHECKS: Record<StepId, boolean> = {
  cFormatter: false, // ソースを書き換えるため既定は OFF
  autotyping: false, // ソースを書き換えるため既定は OFF
  norminette: true,
  normExtra: true,
  makefile: true,
  warnings: true,
  clangTidy: true,
  scanBuild: true,
  gccAnalyzer: true,
  flake8: true,
  mypy: true,
  asanUbsan: true,
  tsan: false,
  msan: false,
  valgrind: true,
  leaks: false,
  cbmc: false,
  framaC: false,
};

export const DEFAULT_SETTINGS: Settings = {
  targetDir: '.',
  includePaths: [],
  runArgs: [],
  useMakeCheckTarget: false,
  ignoreMakefile: false,
  failFast: 'stage',
  minFreeSpaceMB: 200,
  workDirMaxMB: 100,
  runTimeoutSec: 10,
  staticTimeoutSec: 120,
  mainFile: '',
  compdbIncludeMain: true,
  compdbSource: 'auto',
  debugSanitizer: false,
  protoHeader: '',
  protoSourceDir: '',
  protoSyncOnRun: false,
  protoSyncOnSave: false,
  protoSkipExisting: true,
  protoUpdateExisting: true,
  norminetteIgnoreParameterErrors: false,
  normExclude: ['main.c'],
  normExtraDisable: [],
  normExtraReviewAsFail: false,
  normExtraRemoveUnusedIncludes: false,
  normExtraDetectDuplicateIncludes: false,
  normExtraCheckParameterNames: true,
  normExtraShortNames: ['i', 'j', 'k', 'c', 'n', 's'],
  headerAutoAdd: true,
  headerUser: '',
  headerMail: '',
  normOnSave: true,
  normSeverityNorminette: 'error',
  normSeverityNormExtraError: 'warning',
  normSeverityNormExtraReview: 'information',
  pythonStrict: true,
  pythonExclude: [],
  pythonAutotypingProfile: 'safe',
  pythonAutotypingGuessNames: false,
  compileCflags: [],
  compileLdflags: [],
  compileLibs: [],
  compileWarningFlags: ['-Wall', '-Wextra', '-Werror', '-Wshadow', '-Wconversion'],
  compilePerStep: {},
  clangTidyChecks: 'clang-analyzer-*,bugprone-*,-bugprone-easily-swappable-parameters',
  valgrindArgs: ['--leak-check=full', '--show-leak-kinds=all', '--track-fds=yes'],
  checks: { ...DEFAULT_CHECKS },
};

/** 検出したツールの実行ファイル名 (見つからなければ undefined) */
export interface Tools {
  cc?: string; // clang-12 → clang
  tidy?: string; // clang-tidy-12 → clang-tidy
  scanBuild?: string; // scan-build-12 → scan-build
  gcc?: string; // gcc-12 → gcc
  valgrind?: string;
  leaks?: string; // macOS 標準の leaks
  norminette?: string;
  make?: string;
  cbmc?: string;
  framaC?: string;
  /** PATH 上の候補名。Universal Ctags かどうかは使う直前に --version で確認する */
  ctags?: string;
  cFormatter?: string;
  flake8?: string;
  mypy?: string;
  /** LibCST ベースで型注釈を静的に挿入するツール (pipx install autotyping) */
  autotyping?: string;
  /** util-linux の setarch。TSan / MSan を ASLR 無効 (setarch -R) で起動するのに使う */
  setarch?: string;
}

export interface RunIO {
  log(channel: string, text: string): void;
}

export interface Context {
  root: string; // ワークスペースルート (絶対)
  targetRoot: string; // 検証対象ディレクトリ (絶対)
  workDir: string; // root/.c42checker
  settings: Settings;
  tools: Tools;
  sources: string[]; // 絶対パスの .c
  headers: string[]; // 絶対パスの .h
  pySources: string[]; // 絶対パスの .py
  includeDirs: string[]; // 絶対パス
  hasMain: boolean;
  mainFile?: string; // 設定された mainFile (絶対)。存在する場合のみ
  /** 対象に Makefile があり、かつ設定 ignoreMakefile が OFF (ON なら、Makefile があっても false) */
  hasMakefile: boolean;
  io: RunIO;
  signal?: AbortSignal;
  /** エディタで未保存の変更があるファイルか (ヘッダを上書きしないため)。VS Code 側から渡す */
  isFileDirty?: (absPath: string) => boolean;
}
