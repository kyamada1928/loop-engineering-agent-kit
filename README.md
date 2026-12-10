# loop-engineering-agent-kit

**GitHub の Issue を書くと、AI が実装して Pull Request まで作る仕組み**です。人間は、スマホに届くボタンで「進めてよいか」を判断するだけで済みます。

自宅の Mac mini で常に動かしていて、自分の iOS アプリなどの開発に使っています。

## 何が起きるか（例）

1. Issue に「本棚アプリの検索結果を並べ替えられるようにする」と書き、`agent:ready` ラベルを付ける
2. 5分以内にこの仕組みが Issue を見つけ、AI（Codex）がコードを読むだけの状態で調べて、実装方針を出す
3. スマホ（Discord / Telegram）に「書き込んでよいか」のボタンが届く → 押す
4. AI が専用の作業フォルダで実装し、ビルドとテストを通す
5. ブランチを push して Pull Request を作り、品質チェックの結果（合格 / 注意 / 不合格）を付ける
6. 「merge してよいか」のボタンが届く → 押すと merge され、Issue が完了になる

途中で Mac が再起動しても、保存しておいた進み具合から続きを再開します。

## 2つのリポジトリの関係

```mermaid
flowchart LR
    A["idea-foundry<br/>何を作るか決める"] -->|Issue を作る| B["agent-kit（ここ）<br/>作る"]
    B -->|結果を返す| A
    H(("人間<br/>スマホのボタン")) -.判断.-> A
    H -.判断.-> B
```

企画を [loop-engineering-idea-foundry](https://github.com/kyamada1928/loop-engineering-idea-foundry)、実装をこのリポジトリが担当します。2つで「企画 → 実装 → 結果から学ぶ → 次の企画」というループになります。

## 工夫したところ

- **AI に勝手なことをさせない**：「調べる」「書く」「merge する」を別々に承認します。前の承認を次の段階に使い回しません。
- **承認後に中身が変わったら止まる**：merge の直前に Pull Request を取り直し、承認したときから変わっていたら merge しません。
- **迷ったら止まる**：対象がはっきりしないとき（候補が2つある、知らないラベルが付いている等）は推測で進めず、人間に聞きます。
- **止まっても二重に実行しない**：進み具合をファイルに保存しているので、再開しても同じ作業を2回行いません。
- **複数のリポジトリを扱える**：手元のリポジトリを見つけて、条件を満たすものを自動で対象に加えます。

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

実際に Issue を処理させるには Codex CLI、GitHub CLI、Discord / Telegram の設定が必要です。手順は [docs/USAGE.md](docs/USAGE.md) にあります。

---

非公開で運用しているリポジトリのスナップショットです。運用上の ID やパス、一部のプロダクト名は架空のものに置き換えています。ライセンスはありません（閲覧用）。
