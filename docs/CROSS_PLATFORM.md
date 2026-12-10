# Cross-Platform Support

## 正式対応 OS

| OS | Runner / 想定環境 | 備考 |
| --- | --- | --- |
| Linux | `ubuntu-latest` | CLI 解析・生成・静的 doctor |
| macOS | `macos-latest` | 上記 + iOS/Swift の xcodebuild/swift 実行検査 |
| Windows | `windows-latest` | CLI 解析・生成・静的 doctor |

### iOS / Swift の実行境界

| 能力 | 対応 OS |
| --- | --- |
| 設定の解析・生成・静的検査 | Windows / macOS / Linux |
| `swift` / `xcodebuild` による build・test | **macOS のみ** |

非 macOS で iOS リポジトリを扱ってもクラッシュせず、doctor は macOS 限定である旨を WARN します。
Shared Scheme は `xcshareddata/xcschemes` の静的検出が可能です。`xcodebuild -list` による scheme 補完は macOS のみです。
`.build/**` 配下（依存 checkout 含む）は探索対象外です。

## Node.js 要件

- Node.js **22 以上**
- npm（CI / ローカルのパッケージ管理）
- ESM（`"type": "module"`）

## パス処理方針

- 連結・解決は常に `node:path`（`join` / `resolve` / `relative`）を使う
- 文字列での `/` や `\` 連結を避ける
- root 外判定は `src/utils/platform.ts` の `isPathInsideRoot` に集約
- Windows / macOS では大文字小文字非区別を考慮した比較を行う
- Windows 形式パスの Unit Test は `path.win32` を明示指定して POSIX ホストでも検証する

## 一時ディレクトリ方針

- `os.tmpdir()` + `fs.mkdtemp` のみを使用する
- `/tmp` や `C:\temp` をハードコードしない

## 改行コード方針

- 生成ファイルは LF を基本とする（Node `writeFile` の文字列）
- 読み取り時は YAML パーサが CRLF を許容する
- 内容比較が必要な場合は `src/utils/newlines.ts` で LF 正規化してから判定する
- 改行コード差だけで「別内容」と誤判定しない

## ファイル操作方針

- `node:fs/promises` を使う
- 上書きはデフォルト禁止、`--force` 時のみバックアップ後に許可
- symlink / Junction 経由の root 外書き込みは拒否
- `.env` は読まない

## 子プロセス方針

- `execFile` / `spawnSync` でコマンドと引数を分離する
- `shell: true` を使わない
- Git 呼び出しにパイプや Shell 文字列を使わない
- Windows では `npm.cmd` など必要なラッパー名のみ最小分岐する（`src/utils/platform.ts`）

## Windows `.cmd`

- npm の `bin` 設定により `node_modules/.bin/agent-kit.cmd` が生成される
- Smoke Test は次を確認する
  - `.cmd` ランチャーの存在
  - `npm exec -- agent-kit --help`（内部は `node npm-cli.js` 経由）
  - `node dist/cli.js` 相当の直接起動
- Windows では `spawnSync("npm.cmd", …, { shell: false })` が `EINVAL` になるため、
  Smoke / スクリプト内の npm 呼び出しは **Node 付属の `npm-cli.js` を `node` で実行**する

## PowerShell

- GitHub Actions の Windows Runner 標準シェル（PowerShell）でも、Workflow ステップは `npm ...` のみ
- bash / PowerShell 固有構文や `grep` / `sed` / `cp` に依存しない
- OS 固有処理は Node スクリプト（`scripts/*.mjs`）へ寄せる

## symlink / Junction

- POSIX: directory symlink
- Windows: Junction（権限不足時はテストを理由付き skip。拒否ロジックを緩和しない）
- root 外リンクへの書き込みは常に `PathEscapeError`

## GitHub Actions Matrix

```yaml
strategy:
  fail-fast: false
  matrix:
    os: [ubuntu-latest, windows-latest, macos-latest]
    node-version: [22]
```

各 OS で `lint` / `typecheck` / `test` / `build` / `test:smoke` を実行する。

## OS 固有制約

| 項目 | 制約 |
| --- | --- |
| Windows symlink | 管理者権限または Developer Mode が必要な場合がある |
| macOS | 一般に case-insensitive。危険パス判定は非区別比較を併用 |
| Linux | case-sensitive。同様名ディレクトリの取り違え防止を Unit Test で担保 |
| Shebang | `#!/usr/bin/env node` は Unix 向け。Windows は npm の `.cmd` 経由 |

## ローカル検証と CI 検証の違い

| 種別 | 内容 |
| --- | --- |
| ローカル | 開発マシン 1 OS 上での Unit / Smoke |
| CI Matrix | Ubuntu / Windows / macOS の公式 Runner で同スクリプトを実行 |

ローカル成功だけでは Gate 1（3OS 正式対応）を DONE にしない。Matrix 全緑を待つ。
