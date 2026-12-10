# loop agent-kit — AI エージェント自律開発ループの実行層

GitHub Issue を起点に、AI コーディングエージェント（Codex CLI）が **分析 → 実装 → 検証 → commit → push → draft PR → 品質ゲート → 人間の承認による merge** までを進める仕組みです。複数のリポジトリをまとめて扱い、各段階で「誰が何を許可したか」を記録しながら、止まっても安全に再開できるように作っています。

企画層の [loop-engineering-idea-foundry](https://github.com/kyamada1928/loop-engineering-idea-foundry) と組み合わせて、「何を作るかを決める → 作る → 結果を次の判断に返す」ループを回しています。

> 自宅の Mac mini で常時動かしている非公開リポジトリのスナップショットです。運用上の ID やパス、一部のプロダクト名は架空のものに置き換えてあります。ライセンスは付けていません（閲覧用）。

## 全体像

```mermaid
flowchart LR
    IF[企画層<br/>idea-foundry] -->|Issue + agent:ready| SC[Issue scanner]
    SC --> AN[分析<br/>read-only Codex]
    AN -->|人間が書き込みを承認| WR[実装<br/>隔離 worktree の Codex]
    WR --> VE[検証<br/>build / test / doctor]
    VE --> PR[commit・push・draft PR]
    PR --> QG[Quality Gate<br/>PASS / WARN / FAIL]
    QG -->|人間が merge を承認| MG[merge]
    MG -->|agent:done| IF
    H((人間<br/>Telegram / Discord)) -.承認・停止.-> AN & WR & MG
```

## 設計で大事にしたこと

| 原則 | 実装 |
|---|---|
| 会話の記憶ではなく、永続化した状態で動く | Issue ごとの claim、dispatch、interaction、Run をファイルに保存し、プロセスが落ちても再観測から再開する |
| 権限を段階で分ける | 分析（read-only）、書き込み、push、merge を別々の承認にする。分析の承認を書き込みに流用しない |
| 副作用の前に必ず観測する | merge 前に PR の HEAD SHA を再取得し、承認時の SHA と一致しなければ止める |
| 曖昧なら止まる（fail closed） | 未知のラベル、複数の実行中 Run、リポジトリ名の不一致は、推測せずにブロックして人間に返す |
| 人間は「判断」だけをする | Telegram / Discord のボタンで承認・停止する。承認後の再開は自動 |
| リネームや移行に耐える | リポジトリ名を変えても、旧名で作った状態を読み続ける互換層（`scripts/repository-identity/`） |

ループの定義と成熟度モデルは [docs/loop-engineering-architecture.md](docs/loop-engineering-architecture.md)、設計判断の記録は [docs/adr/](docs/adr/)（ADR 6本）にあります。

## 主な機能

- **`agent-kit init` / `doctor`**：対象プロジェクト（Next.js / Node.js / iOS / Swift / Python / Generic）を解析して、エージェント用の設定（`AGENTS.md`、`.agent-kit.yml`、CI workflow）を生成・検査する CLI
- **Issue scanner**：`agent:ready` の Issue を決定的に1件選び、claim を取って分析を起動
- **write / commit / publish runner**：Issue ごとの隔離 worktree で実装し、固定ブランチへ push して draft PR を作成
- **Quality Gate**：`PASS` / `WARN` / `FAIL` で人間のレビューを始めてよいかを判定
- **Fleet**：`~/workplaces` 配下のリポジトリを発見し、条件を満たすものだけを自動で管理対象にする
- **Human Decision transport**：Telegram / Discord で承認カードを出し、押された結果を GitHub と状態ファイルに冪等に反映

## 技術

TypeScript / Node.js 22、Vitest、ESLint、Zod、GitHub CLI、Codex CLI、OpenClaw（Telegram / Discord 連携）、macOS LaunchAgent

## 規模とテスト

| 項目 | 値 |
|---|---|
| コード | `src/` 約3,400行、`scripts/` 約29,000行 |
| テスト | 70ファイル、**976件**（Vitest） |
| 開発 | 非公開リポジトリで PR 約130件（すべて PR 経由で main に入れている） |
| 設計文書 | ADR 6本、アーキテクチャ・セキュリティ・運用文書 |

```bash
npm ci
npm run lint && npm run typecheck && npm test && npm run build && npm run test:smoke
```

使い方の詳細は [docs/USAGE.md](docs/USAGE.md)、セキュリティ方針は [docs/SECURITY.md](docs/SECURITY.md) を参照してください。
