<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/knobwire-mark-white.svg"><img src="docs/brand/knobwire-mark-black.svg" width="36" height="36" alt="" align="absmiddle"></picture> Knobwire</h1>

[English](README.md) · [日本語](README.ja.md)

Knobwire は動いている組み込みデバイスのパラメータをブラウザから変えて、変更前と変更後の計測値を比べるためのツールです。変更は比べたうえで残すか取り消すかを選べます。ファームウェアのビルドと書き込みはやり直しません。

使うときは、ファームウェアに数行足してパラメータ（変えられる値）とメトリクス（デバイスが測る値）を宣言します。ボードを USB で接続して [ie3jp.github.io/knobwire](https://ie3jp.github.io/knobwire/) を開くと、パラメータごとの操作部品とメトリクスごとのライブグラフが表示されます。コンピュータへのインストールもアカウントも要らず、計測値はブラウザの外に送られません。

> **状態：初期段階。** 自動テストは模擬デバイスを相手に実行しています。USB 接続は、C++ のライブラリを PC 上で
> 動かして確かめた段階で、実機ではまだ試していません。Wi-Fi 接続は、作者が ESP32-S3 のボード1台で使っています
> （[詳細](docs/sdk.md)、英語）。ダッシュボードは英語と日本語に対応しています。

![周波数を 1 Hz から 3 Hz に変えて適用し、グラフ上で変更前と変更後の区間を確かめてから取り消す様子](docs/images/demo-ja.gif)

*`pnpm demo` の模擬デバイスで録画しました。周波数を 1 Hz から 3 Hz に変えて適用し、グラフに示された変更前と変更後の区間を確かめてから、変更を取り消しています。*

## USB ケーブルで始める

ESP32 のボードと、パソコンの Chrome、Edge、Firefox（151 以降）のどれかを使います。ボードがなくても、
ページを開けば模擬デバイスで試せます。

1. [`packages/sdk-arduino`](packages/sdk-arduino) の Arduino ライブラリをインストールします。
2. [`examples/Usb`](packages/sdk-arduino/examples/Usb/Usb.ino) を書き込むか、次のコードのように自分のスケッチに
   Knobwire を加えて書き込みます。USB を内蔵したボード（ESP32-S3、C3 など）では、先に「USB CDC On Boot」を
   Enabled にしてください。
3. シリアルモニタを閉じ、[接続ページ](https://ie3jp.github.io/knobwire/#/setup)を開いてボードのポートを選択します。

```cpp
#include <Knobwire.h>

float alpha = 0.2f;         // パラメータ：ブラウザから変える値
knobwire::Metric* smoothed; // メトリクス：デバイスが送る値
float filtered = 0;

void setup() {
  Serial.begin(115200);
  Knobwire.param("alpha", &alpha).name("Smoothing").range(0.01, 1);
  smoothed = &Knobwire.metric("smoothed").unit("V").rate(100);
  Knobwire.start(Serial);
}

void loop() {
  filtered += alpha * (analogReadMilliVolts(34) / 1000.0f - filtered);
  smoothed->push(filtered);
  Knobwire.update();         // 値を送り、変更された値を反映する
  delay(10);
}
```

これでページに Smoothing の操作部と `smoothed` のライブグラフが出ます。loop の中では `alpha` を普通の変数として使えます。

記録、変更履歴、設定はブラウザに保存されます。グラフの過去の表示は保存されません。ブラウザでサイトのデータを
消去すると、保存した内容もすべて消えます。ボードに書き込み直すときは、先にページで USB を切断してポートを空けてください。

## USB と、Hub のインストールの使い分け

Hub は、デバイスと通信して記録を保存する部分です。USB 版ではページの中で動きます。次の表の右側の使い方をするときは、
コンピュータに Hub をインストールします。

| | ページ＋USB | インストールした Hub |
|---|---|---|
| インストール | 不要 | Node.js と pnpm |
| 接続 | USB ケーブル、1台 | Wi-Fi、複数台 |
| 長時間ログ | 64 MB まで、ページを開いている間 | 5 GB まで、Hub が動いている間 |
| CLI と AI エージェント（MCP） | 使えない | 使える |

## 作った理由

- ファームウェアの定数を1つ変えるだけでも、ふつうは編集、ビルド、書き込みを済ませて待たないと結果を見られません。
- シリアルプロッタはデバイスから届いた値を表示できますが、デバイスに値を送れません。
- クラウド型の IoT ダッシュボードは多数の機器を管理するためのものです。Knobwire は机の上の1台を調整するために作りました。

## できること

- デバイスのスキーマにあるパラメータごとに操作部品が出ます。複数のパラメータを編集して、1つの変更としてまとめて適用できます。
- 変更を適用するたびに、選んだメトリクスの変更前と変更後を計測して比べます。
- 複数の値を並べて表示できます。表示設定で選んだメトリクスごとにグラフが1つずつ出て、どのグラフも同じ時間軸を使います。変更はすべてのグラフに印が付くので、1つの変更でそれぞれの値がどう変わったかを並べて確かめられます。
- すべての変更が履歴に残り、以前の値の組み合わせに戻せます。
- 短い記録と長時間ログを取り、CSV で書き出せます。
- Hub をインストールすると、スクリプトや AI エージェント（Claude Code、Codex）から、CLI と MCP を通じて同じ Hub API を使えます。エージェントによる変更は、人が Hub 上で承認してから実行するように設定できます。
- Hub、ダッシュボード、MCP には特定のデバイス向けのコードがなく、デバイスのスキーマだけを使って動きます。

| 1つの変更（mode を sine から square）のあとの3つの値 | デバイスの状態（受信数、欠損、ファームウェア） |
|---|---|
| ![ch.0、ch.1、ch.2 のグラフが並んだ調整画面。どのグラフにも sine から square への変更と、変更前と変更後の区間が示されている](docs/images/multi-ja.png) | ![受信・欠損したデータの数、ファームウェア、ボード、SDK を表示したデバイス画面](docs/images/device-ja.png) |

## Hub をインストールする（模擬デバイスで試す）

Node.js 22.12 以降（または 24 以降）と pnpm が必要です。Hub のデータベースドライバのビルドに
C++ のツールチェーンが要る場合があります。[CONTRIBUTING.md](CONTRIBUTING.md)（英語）を参照してください。

```sh
pnpm install
pnpm demo        # Hub、模擬デバイス、ダッシュボードを起動（すべて 127.0.0.1 のみ）
```

表示されたリンクを開きます。ワンクリックで、このブラウザが管理者になります。デモはループバックでしか
待ち受けないので、ネットワーク上の実機からは接続できません。実機を使うときは次の手順に進んでください。

## Wi-Fi でデバイスを接続する

1. ダッシュボードをビルドして、Hub を起動します。
   ```sh
   pnpm install
   pnpm build       # Hub が配信するダッシュボードをビルド
   pnpm hub         # 初回はセットアップ用のリンクが1回だけ表示されます
   ```
2. セットアップ用のリンクを開き、「デバイスを追加」を選びます。スケッチに貼り付ける4行と
   サンプルスケッチ全体が、このデバイスの ID とシークレット、この Hub のデバイス用ポートを埋めた状態で表示されます。
3. [`packages/sdk-arduino`](packages/sdk-arduino) の Arduino ライブラリをインストールし（arduino-esp32 2.0.x）、
   `examples/Basic`（センサー不要）か、サンプルの
   [`examples/SensorFilter`](packages/sdk-arduino/examples/SensorFilter/SensorFilter.ino) を書き込みます。
   SensorFilter は GPIO 34 のセンサーの値をなめらかにし、しきい値で出力を切り替えます。
   このサンプルはダッシュボードの「デバイス」→「サンプルコード」でも表示できます。

ポートとアドレスは次のとおりです。

| ポート | 待ち受け先 | 使うもの | 変更方法 |
|---|---|---|---|
| 7300（TCP、WebSocket） | すべてのインターフェイス | LAN 上のデバイス | `KNOBWIRE_DEVICE_PORT`、`KNOBWIRE_DEVICE_HOST` |
| 7301（HTTP） | 127.0.0.1 | このコンピュータのダッシュボード、CLI、MCP | `KNOBWIRE_API_PORT`、`KNOBWIRE_API_HOST` |

デバイスは 127.0.0.1 ではなく、このコンピュータの LAN の IP アドレスに接続します。ポート 7300 への
受信接続を許可してください。macOS では、Node についての確認に「許可」で答えるか、システム設定 →
ネットワーク → ファイアウォール で Node を追加します。Linux ではファイアウォールでポートを開けます
（例：`sudo ufw allow 7300/tcp`）。認証付きのプロキシを前に置かない限り、7301 は 127.0.0.1 のままにしてください
（[docs/security.md](docs/security.md)、英語）。

`pnpm hub` で起動した Hub はデータを `packages/hub/knobwire.db` に保存します。保存先を変えるには
`KNOBWIRE_DB` に絶対パスを指定します。ほかに次のコマンドがあります。
`pnpm hub login`（別のブラウザ用の1回限りのリンクを出す）、`pnpm hub device add <id>`、
`pnpm hub token add <name> <scopes>`。

## AI エージェントから使う（MCP）

`pnpm hub token add` は `pnpm hub` と同じデータベースに書き込みます。デモは別のデータベースを使うので、
デモのときはダッシュボードの 設定 → ほかのツールとブラウザのアクセス でトークンを作成してください。

```sh
pnpm hub token add mcp read,write,execute   # MCP に admin スコープは絶対に渡さないこと
claude mcp add knobwire -e KNOBWIRE_TOKEN=plt_... -- npx tsx /path/to/knobwire/packages/mcp/src/cli.ts
```

## 安全について

Hub や AI エージェントを唯一の安全装置にしてはいけません。上限、インターロック、切断時の安全な動作は
デバイスのファームウェアに持たせてください。[docs/security.md](docs/security.md)（英語）を参照してください。

## ライセンス

- Arduino SDK 以外のすべて：[Apache License 2.0](LICENSE)
- `packages/sdk-arduino`：[MIT](packages/sdk-arduino/LICENSE)。制約の少ないライセンスなので、ソースを公開しないファームウェアにも組み込めます

コントリビューションは [Developer Certificate of Origin](CONTRIBUTING.md) のもとで受け付けています。
