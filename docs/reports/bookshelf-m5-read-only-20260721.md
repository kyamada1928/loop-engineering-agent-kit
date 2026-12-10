# BookShelf M-5 Read-only Report

実施日: 2026-07-21

## 目的

BookShelf リポジトリを変更せずに読み取り調査し、今後 Codex CLI が安全に小規模実装 PoC へ進める状態か判定する。

## 調査対象

- `AGENTS.md`
- `.agent-kit.yml`
- `README.md`
- `Package.swift`
- `TonariNoHondana.xcodeproj`
- Shared Scheme
- `.github/workflows`
- `implementation_summary.md`
- `docs/ai/AGENT_KIT_POC_REPORT.md`
- build / test / doctor コマンド
- protectedPaths / approvalRequiredPaths / permissions / limits
- signing / Bundle Identifier 設定
- Supabase など外部サービス設定

## プロジェクト概要

- プロジェクト種別: iOS / Xcode アプリ
- 主要技術: SwiftUI、Swift 6.0、iOS 17+、Swift Package Manager、Supabase Swift SDK、Supabase Auth / Postgres / RLS、Google Books API
- 主要ディレクトリ: `TonariNoHondana/App`、`TonariNoHondana/Views`、`TonariNoHondana/Services`、`TonariNoHondana/Models`、`TonariNoHondana/Resources`、`supabase`、`docs/ai`
- アプリの目的: 運営提供のお題に沿って作った3冊本棚を、検索やランキングではなくランダムに他ユーザーへ届けるMVP。

## エージェントルール

- Xcode / Swift プロジェクトとして扱う。
- build / test は macOS + Xcode tooling 前提。
- test target / test plan がないため test を実行・提案しない。
- Bundle Identifier、Development Team、signing、entitlements は人間承認なしに変更しない。
- `project.pbxproj`、`.xcconfig`、`.entitlements` 変更は人間承認必須。
- Shared Scheme は自動作成しない。
- `Secrets.xcconfig` / `Secrets.local.xcconfig` は変更禁止。

`.agent-kit.yml` の主要設定:

- `project.type: ios`
- `buildSystem: xcode`
- `dependencyManager: swiftpm`
- `hasTestTargets: false`
- `xcodeProject: TonariNoHondana.xcodeproj`
- `scheme: TonariNoHondana`
- `sharedScheme: false`
- `buildDestination: generic/platform=iOS Simulator`

Codex が通常変更可能な範囲:

- `**/*.swift`
- `**/Tests/**`
- `docs/**`

Codex が変更してはいけない範囲:

- `.env*`
- `.github/workflows/**`
- `DerivedData/**`
- `build/**`
- `.build/**`
- `**/Secrets.xcconfig`
- `**/Secrets.local.xcconfig`
- `**/*.mobileprovision`
- `**/xcuserdata/**`

## Protected / ApprovalRequired 領域

| 対象 | 保護状況 | 人間承認 |
| --- | --- | --- |
| `project.pbxproj` | `approvalRequiredPaths` 対象 | 必須 |
| `*.xcconfig` | `approvalRequiredPaths` 対象 | 必須 |
| `Secrets.xcconfig` / `Secrets.local.xcconfig` | protected | 変更禁止 |
| `*.entitlements` | `approvalRequiredPaths` 対象 | 必須 |
| signing 設定 | `CODE_SIGN_STYLE = Automatic`、`DEVELOPMENT_TEAM = ""` | 変更時は必須 |
| Bundle Identifier | `dev.local.TonariNoHondana` | 変更時は必須 |
| Shared Scheme | 不在、`sharedScheme: false` | 自動作成禁止 |
| `Package.swift` | protected / approvalRequired 明示なし、writablePaths 外 | M-6では触らない |
| Supabase / 外部サービス設定 | `supabase/schema.sql`、`SUPABASE_URL`、`SUPABASE_ANON_KEY` 設定あり | M-6では変更しない |
| GitHub Actions Workflow | `.github/workflows/**` が protected | 変更禁止 |

## Build / Test / Doctor 情報

推奨 build コマンド:

```bash
xcodebuild -project TonariNoHondana.xcodeproj -scheme TonariNoHondana -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO build
```

test evidence:

- なし。
- `.agent-kit.yml` で `hasTestTargets: false`。
- test target / test plan がないため、存在しない test コマンドは提案しない。

agent-kit doctor:

- 設定上は `agent-kit doctor` または JSON が必要なら `agent-kit doctor --json`。
- M-5 read-only 調査では doctor を実行していない。

## Git 状態

- BookShelf branch: `main`
- origin との同期: `origin/main` に対して ahead 0 / behind 0
- working tree: clean
- read-only 実行による BookShelf ファイル変更: なし

## M-6 候補

### 候補1: CreateShelfView の保存中UI改善

- タスク概要: 既存の `isLoading` を使い、保存中の二重タップ防止、保存ボタン無効化、Progress 表示を追加する。
- 想定変更ファイル: `TonariNoHondana/Views/ShelfCreate/CreateShelfView.swift`
- `project.pbxproj` 変更: 不要
- 外部サービス変更: 不要
- build 検証: 可能
- リスク: 低。既存状態変数の活用に限定できる。
- PoC 適性: 高。Swift 1ファイル、revert 容易、DB / schema / signing 不要。

### 候補2: MyShelvesView の一覧情報を少し充実

- タスク概要: マイ本棚一覧で本のタイトルを最大3件まで表示し、空の本棚や下書き状態を見分けやすくする。
- 想定変更ファイル: `TonariNoHondana/Views/MyShelves/MyShelvesView.swift`
- `project.pbxproj` 変更: 不要
- 外部サービス変更: 不要
- build 検証: 可能
- リスク: 低から中。`ShelfDetail` / `ShelfBook` の表示構造確認が必要。
- PoC 適性: 高。既存画面の小改善で、変更範囲が狭い。

### 候補3: SavedView の読み込み状態表示改善

- タスク概要: 保存画面に `isLoading` を追加し、初回読み込み中と空状態を区別する。
- 想定変更ファイル: `TonariNoHondana/Views/Saved/SavedView.swift`
- `project.pbxproj` 変更: 不要
- 外部サービス変更: 不要
- build 検証: 可能
- リスク: 低。UI 状態分岐のみ。
- PoC 適性: 高。Swift 1ファイルで完結しやすい。

最安全候補: **候補1: CreateShelfView の保存中UI改善**。

理由: 既存の未使用状態変数を活かすだけで、仕様、DB、外部サービス、Xcode 設定、signing、Bundle Identifier に触れずに済むため。

## リスク

- Shared Scheme が存在しないため、CI 再現性は弱い。ただし自動作成は禁止で、人間判断が必要。
- test target / test plan がないため、自動テストでの回帰確認はできない。
- `.github/workflows/agent.yml` は reusable workflow を SHA pin しているが、private reusable workflow 参照権限が blocker になり得る。
- Supabase 実接続・RLS 経由 E2E は未確認。
- `.build/**` が存在するが protected 対象。Codex は触らない前提が必要。
- `Package.swift` は writablePaths に含まれないため、依存関係変更を含むタスクは M-6 PoC には不向き。

## 判定

**CONDITIONAL GO**

Swift 1ファイル程度の既存画面小改善であれば、protected / approvalRequired / signing / Bundle Identifier / Supabase / DB migration に触れず実装でき、build コマンドも設定上確認可能。一方で Shared Scheme 不在、test evidence 不在、Supabase 実 E2E 未確認、reusable workflow 権限問題が残るため、CI や自動テスト前提の実装には条件付きとする。

## 変更なしの確認

- BookShelf リポジトリ内のファイルを変更していない。
- branch、commit、push、PR 作成を行っていない。
- build、test、doctor を実行していない。
