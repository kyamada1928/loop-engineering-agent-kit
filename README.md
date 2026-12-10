# loop-engineering-agent-kit

**GitHub の Issue をもとにAIが実装してPull　Requestまで作る仕組み**です。人間はスマホから「進めてよいか」を判断するだけで済みます。


## 何が起きるか（例）

1. Issue に「アプリの検索結果を並べ替えられるようにする」と書き、`agent:ready` ラベルを付ける
2. 5分以内にこの仕組みがIssueを見つけ、AI（Codex/Claude）がコードをread onlyの状態で調べて実装方針を出す
3. スマホ（Discord）に「書き込んでよいか」のボタンがチャチベースで届く → 押す
4. AI が専用の作業フォルダで実装しビルドとテストを通す
5. ブランチをpushしてPull Requestを作り品質チェックの結果（合格 / 注意 / 不合格）を付ける
6. 「mergeしてよいか」のボタンが届く → 押すとmergeされIssue が完了になる


## 2つのリポジトリの関係

```mermaid
flowchart LR
    A["idea-foundry<br/>要件定義・設計を担当"] -->|Issue作成| B["agent-kit<br/>実装を担当"]
    B -->|実装結果を返す| A
    H(("人間<br/>（外部入力）")) -.レビュー.-> A
    H -.レビュー.-> B
```

企画（要件定義・設計）を [loop-engineering-idea-foundry](https://github.com/kyamada1928/loop-engineering-idea-foundry)、実装をこのリポジトリが担当します。2つで「企画 → 実装 → 結果から学習 → ネクストアクションの生成」というループになります。

## 工夫したところ

- **AI に勝手なことをさせない**：「調べる」「書く」「mergeする」を別々に承認します。前の承認を次の段階に使い回しません。
- **承認後に中身が変わったら止まる**：merge の直前にPull Requestを取り直し、承認したときから変更されている場合mergeはしません。
- **迷ったら止まる**：対象がはっきりしないとき（候補が2つある、知らないラベルが付いている等）は推測で進めず人間に判断を仰ぎます。
- **止まっても二重に実行しない**：進捗をファイルに保存しているので再開しても同じ作業を重複して行いません。

設計の詳細は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、設計判断の記録は [docs/adr/](docs/adr/) にあります。

## 規模

- TypeScript / Node.js、約32,000行
- テスト 976件（Vitest）
- 非公開リポジトリで Pull Request 約130件。この仕組み自体も Pull Request で開発しています

## テストの実行

```bash
npm ci
npm run lint && npm run typecheck && npm test && npm run build && npm run test:smoke
```

実際にIssueを処理させるには Codex CLI、Claude CLI、GitHub CLI、Discord　などの設定が必要です。手順は [docs/USAGE.md](docs/USAGE.md) にあります。

---
