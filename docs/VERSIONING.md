# Versioning

## CLI バージョン

- npm package: `@koki/agent-kit`
- 現行: **0.2.1**（`package.json` / `AGENT_KIT_VERSION`）

SemVer を採用する。

- **MAJOR**: 破壊的変更（CLI 互換、設定解釈の破壊）
- **MINOR**: 後方互換な機能追加
- **PATCH**: バグ修正

## schemaVersion

- `.agent-kit.yml` の `schemaVersion`
- 現行: **1**
- `doctor` はサポート外 schema を FAIL とする
- サポート一覧: `SUPPORTED_SCHEMA_VERSIONS`

schemaVersion を上げる場合:

1. 新スキーマを追加し、旧バージョンの読み取り互換を明示する
2. 生成は最新 schema を出力する
3. `doctor` の対応範囲を更新する

## テンプレートバージョン

- 生成物テンプレートの論理バージョン: **0.2.1**（`TEMPLATE_VERSION`）
- `AGENTS.md` / workflow プレースホルダー / デフォルト権限の集合を指す
- CLI バージョンと一致させることを基本とするが、将来は独立して上げてもよい

## 後方互換性

v0.2.x（schemaVersion 1）の方針:

- `schemaVersion: 1` を維持。追加フィールド（`sharedScheme` / `buildDestination` / `swift` / `approvalRequiredPaths` / `packageManager: none` など）は後方互換
- 既存 Node / Next.js 設定は引き続き `doctor` で読める
- 生成ファイル名は変更しない
- Node 以外で `packageManager: none` となり、誤って `npm install` を生成しない
- test evidence が無い iOS プロジェクトでは `commands.test` を生成しない（v0.2.1）

## 将来の upgrade 方針

未実装の `agent-kit upgrade` は次を想定する。

1. 現在の schema / template バージョンを検出
2. 差分（追加キー、テンプレート更新）を提示
3. 既存カスタマイズを可能な範囲で保持
4. 破壊的更新は明示確認または `--force` + バックアップ

## Reusable Workflow 参照バージョン

v0.1.0 では中央 Reusable Workflow は未実装。

将来:

```yaml
uses: <org>/agent-kit/.github/workflows/agent-reusable.yml@v1
```

- `@v1` のようなメジャー固定を基本とする
- プロジェクト側 workflow は薄い呼び出しに置き換える
- CLI `upgrade` が参照バージョンの鮮度を検査する

## breaking change の扱い

次は MAJOR を検討する。

- schemaVersion の非互換変更
- 生成ファイルパスの変更
- CLI サブコマンド / 終了コード意味の変更
- デフォルト権限モデルの大幅な縮小・拡大

MINOR / PATCH では移行ガイドを README / CHANGELOG に追記する。
