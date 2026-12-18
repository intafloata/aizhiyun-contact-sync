# 爱智运通讯录同步 · 端到端加密（华为 ⇄ iPhone）

两台手机各装一个 App，读取各自系统通讯录；同步时两台手机本地比对合并，服务器只转发加密后的数据，不保存通讯录、不留离线消息。

## 组成

| 路径 | 说明 |
|---|---|
| `relay/server.js` | 零依赖 Node 密文转发服务（WebSocket 房间，仅转发 base64 密文） |
| `client/core.js` | 密钥派生（PBKDF2 + AES-GCM 256）、通讯录规范化、双向合并、删除墓碑、冲突检测 |
| `client/index.html` | 浏览器演示端（localStorage 模拟通讯录，可直接看服务器只见密文） |
| `app/www/` | Capacitor App 前端：`index.html` + `contacts-adapter.js`（原生通讯录读写） |
| `test/e2e.test.js` | 端到端回归测试（`node test/e2e.test.js`） |
| `deploy/` | 转发服务器部署脚本、nginx 片段、systemd 服务 |
| `.github/workflows/` | GitHub Actions：编译未签名 IPA / debug APK |

## 同步规则

- 身份：规范化手机号优先，其次邮箱，最后「姓名+单位」哈希；任一命中视为同一人。
- 修改：`updatedAt` 较新者胜；时间相同（±1 秒）列为冲突，人工选择。
- 删除：带时间戳的墓碑参与比较，避免被对端「复活」；手机通讯录里直接删除会被自动登记墓碑。
- 安全：应用前先展示变更摘要并确认；删除 ≥5 条或总变更 ≥20 条触发高风险提示；应用前写本地备份。
- 重复联系人：可手动「检查重复」并选择保留哪一条合并。

## 手机 App

1. GitHub Actions 手动运行 `Build iOS unsigned IPA` / `Build Android debug APK`，下载产物。
2. Android：直接安装 APK。
3. iOS（无付费开发者账号）：Windows 用 Sideloadly + 免费 Apple ID 侧载未签名 IPA，7 天需重签（AltServer 可自动续签）。

App 内填写：
- 转发服务器：`wss://aimachines.com.cn/csync/ws`
- 房间号（6 位大写字母/数字）与共享口令：两台手机必须一致；房间号建议随机、口令建议 16 位以上。

## 转发服务部署

转发服务部署脚本与服务器配置保留在本地  目录（含服务器地址与密钥路径），不纳入本仓库。

## 已知限制

- 同步字段：姓名、电话、邮箱、单位、备注；头像、生日、地址不同步。
- 通讯录插件没有 `updateContact`，更新联系人是「删除后重建」。
- 两端必须同时在线才能转发（服务器不缓存离线消息）。
- 服务器可见连接的元数据（房间号/设备名），但看不到通讯录明文。
