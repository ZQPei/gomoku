# 五子棋 · Gomoku

零构建依赖的 15×15《五子棋》网页版，支持公网联机与实时观战、三档 AI 人机博弈、双人同屏对弈，内置每日战绩统计与历史棋谱逐步回放。

## 功能特性

- **公网联机与观战**：6 位房间码 + 微信链接 + 扫码入座，前 2 人对弈，第 3 人起自动观战；支持请求悔棋、提议和棋、认输、互换黑白再来一局。
- **三档纯前端 AI + 双人同屏**：内置入门 / 进阶 / 棋圣（Alpha-Beta 搜索）三档 AI，无网络也能随时开局。
- **标准无禁手 & 黑棋禁手（Renju）**：支持切换标准无禁手或黑棋禁手（长连、四四、三三）。
- **手感细节**：高精度木纹 Canvas 棋盘、合成落子木音、手数显示切换、触屏防误触预览确认。
- **战绩统计与棋谱逐步回放**：按北京时间统计每日与累积数据；每盘联机棋谱永久归档至 SQLite，可在棋盘上逐步播放回放或一键复制文字棋谱。

## 本地试玩与测试

```sh
cd /Users/bytedance/workspace/game/gomoku
node --test
node server.mjs
```

打开 [http://127.0.0.1:8770](http://127.0.0.1:8770) 即可对弈。

## 公网部署

房间服务使用 Cloudflare Workers Free + SQLite Durable Objects，绑定 `https://gomoku-api.zqlab.top`：

```sh
cd /Users/bytedance/workspace/game/gomoku
npx wrangler@4 deploy
```
