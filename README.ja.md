English version: [README.md](README.md)

# Image Metadata Viewer

画像ファイルのメタデータ（Stable Diffusion / ComfyUI / EXIF）をサイドパネルに表示する Visual Studio Code 拡張機能です。

## 特徴

- **Stable Diffusion メタデータ**表示（A1111 形式）— PNG ファイル対応
- **ComfyUI ノードグラフ**メタデータ表示 — PNG 画像 / MP4 動画対応
- **JSON メタデータ**表示 — エクスポートした ComfyUI workflow / API prompt、SD のエクスポート JSON（`{tool, positive, negative, parameter, raw}`）
- **ComfyUI ワークフローのエクスポート** — workflow (UI 形式) / API prompt を JSON 保存、全ノードの解析表示
- **EXIF データ**のカテゴリ別表示 — JPEG ファイル対応
- **サムネイルプレビュー**をメタデータパネル内に表示
- **コピーボタン**でプロンプト・設定値・生データをワンクリックコピー
- **アクティブタブ自動連動** — エディタのタブ切り替えに追従
- **Nonce ベースの Content Security Policy** による Webview セキュリティ
- **VS Code テーマ統合** — ネイティブテーマ変数を使用

## スクリーンショット

![スクリーンショット](screenshots.jpg)

## インストール

### VSIX からインストール

1. [Releases](../../releases) ページから `.vsix` ファイルをダウンロードします。
2. VS Code でコマンドパレットを開きます（`Ctrl+Shift+P`）。
3. **Extensions: Install from VSIX...** を実行し、ダウンロードしたファイルを選択します。

### ソースからビルド

```bash
git clone https://github.com/granoeste/image-metadata-viewer.git
cd image-metadata-viewer
npm install
npm run compile
npm run package
```

生成された `.vsix` ファイルを上記の手順でインストールしてください。

## 使い方

メタデータを表示するには 3 つの方法があります。

- **右クリックコンテキストメニュー**: エクスプローラーで画像ファイルを右クリックし、**Show Image Metadata** を選択します。
- **エディタタイトルボタン**: 画像ファイルを開き、エディタタイトルバーのメタデータボタンをクリックします。
- **自動連動**: メタデータパネルが開いている状態でタブを切り替えると、自動的に表示内容が更新されます。

ComfyUI のワークフローを JSON で保存するには、メタデータパネルの **Export** ボタンを使うか、エクスプローラーで PNG / MP4 を右クリックして **Export ComfyUI Workflow** を選択します。UI 形式の workflow（`.workflow.json`）と API 形式の prompt（`.api.json`）は、どちらも ComfyUI にドラッグ＆ドロップで読み込めます。

## 対応フォーマット

### PNG — Stable Diffusion（A1111）

PNG の tEXt チャンクから `parameters` キーを読み取り、A1111 形式としてパースします。

| セクション | 内容 |
|-----------|------|
| Positive Prompt | プロンプト全文（コピーボタン付き） |
| Negative Prompt | ネガティブプロンプト全文（コピーボタン付き） |
| Generation Settings | キー・値テーブル（Steps, Sampler, CFG Scale, Seed, Size, Model 等）行ごとのコピー対応 |
| Raw Metadata | 折りたたみ式の生テキスト（コピーボタン付き） |

### PNG — ComfyUI

PNG の tEXt チャンクから `prompt` / `workflow` キーを読み取り、ノードグラフ情報を抽出します。

| セクション | 内容 |
|-----------|------|
| Export | workflow（UI 形式）/ API prompt を JSON で保存 |
| Positive Prompt | サンプラーからリンクをたどって抽出（条件分岐・プリミティブ・文字列操作・独自エンコーダ対応） |
| Negative Prompt | サンプラーからリンクをたどって抽出 |
| Generation Settings | 抽出されたパラメータテーブル（画像サイズは見つからなければ PNG 自体のサイズ） |
| Workflow Nodes | 全ノードを依存順に表示（パラメータ + 入力リンク） |
| Raw Prompt JSON | 折りたたみ式 JSON（コピーボタン付き） |
| Raw Workflow JSON | 折りたたみ式 JSON（コピーボタン付き） |

### MP4 — ComfyUI / 動画

ComfyUI の動画出力（VideoHelperSuite の Video Combine 等、ffmpeg 経由）が `{"prompt": ..., "workflow": ...}` を書き込む MP4 の `comment` タグ（`moov/udta/meta/ilst/©cmt`）を読み取ります。`moov` がファイル末尾（映像データの後ろ）にあっても、`moov` 部分だけを読み込みます。

- ComfyUI メタデータあり: PNG — ComfyUI と同じセクション + **Video** テーブル（解像度・長さ・フレームレート・フレーム数・コーデック）+ 動画プレビュー
- ComfyUI メタデータなし: **Video** テーブル + ファイルのメタデータタグ（encoder 等）
- 動画プレビューは VS Code が再生できるコーデックに依存します。再生できない場合は注記を表示します

### JSON — ComfyUI / SD エクスポート

エクスプローラーで `.json` を右クリックして **Show Image Metadata** を選択します。パネル表示中は、判別できた JSON のタブに切り替えると表示が更新されます（`package.json` のような無関係な JSON では表示は変わりません）。

| JSON | 表示 |
|------|------|
| ComfyUI API 形式（`*.api.json`） | PNG — ComfyUI と同じ |
| ComfyUI UI 形式 workflow（`*.workflow.json`） | API 形式に変換して解析（プロンプト・設定・ノード）。widget 名は `widgets_values_named`、dict 形式の `widgets_values`、widget 入力、主要ノードの組み込み表から求めます。変換は推定のため API Prompt としては表示・エクスポートしません |
| `{"prompt", "workflow"}` | PNG — ComfyUI と同じ |
| SD エクスポート（`{tool, positive, negative, parameter, raw}`） | バッジに `tool`（`A1111 webUI`、`ComfyUI` 等）、Positive / Negative / Generation Settings（`parameter` は Python dict 文字列またはオブジェクト）/ Raw |

### JPEG — EXIF

JPEG ファイルの APP1 セグメントから TIFF/IFD 構造を解析します。

| カテゴリ | 表示例 |
|---------|--------|
| Camera | メーカー、モデル、ソフトウェア |
| Shooting | 露出時間、絞り値（F値）、ISO 感度、焦点距離 |
| Image | 幅、高さ、向き、色空間 |
| GPS | 緯度、経度、高度 |
| Other | その他の EXIF タグ |

## 動作要件

- VS Code 1.85.0 以上

## ライセンス

MIT
