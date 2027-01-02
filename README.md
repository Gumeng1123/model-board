# 积分看板 ModelBoard（Magpie 插件）

为多个模型平台提供统一的**聚合额度看板 + 到期批次时间线 + 每日官方签到中心**，支持 Magpie 侧栏页面、本机完整浏览器面板与 MCP 工具三种入口。运行环境要求 **Node.js >= 22**。

## 支持的渠道与获取方式

ModelBoard **只使用用户在本看板主动登录获得的凭证**查询数据与执行签到，不读取 Magpie 本地配置、网关缓存、CLI、其他插件缓存或 SCNet 桌面客户端会话。

| 渠道 | 官方登录方式 | 额度展示 | 签到能力 |
|---|---|---|---|
| **WorkBuddy（国内版，多账号）** | 官方 OAuth 授权页或粘贴 Token | 直连官方计费接口按积分包拆分 Credits 余额与真实到期时间 | ✅ 官方 `daily-checkin`；遇明确 401/403 自动刷新 Token 并重试一次；状态未知标记「待核对」 |
| **WorkBuddy AI（国际版）** | 官方 OAuth 授权或粘贴 Token | Total / Extra / Bonus 积分包与到期时间 | ✅ 官方每日签到接口（如 +25 Credits） |
| **QwenWork（千问办公）** | 官方设备码授权（PKCE S256）或 Token | 直连官方钱包接口按 `valid_to` 拆分月度套餐与积分批次 | ⚠️ 官方自 2026-11-01 起取消每日登录送积分，展示任务中心说明与入口 |
| **豆包工作 Doubao Work** | 独立窗口扫码登录或 Cookie 登录 | 直连官方订阅概览按额度包剩余与 `end_time` 逐笔展示 | 💻 本地客户端签到：点击「客户端签到」拉起本机豆包桌面客户端，在客户端内完成领取后刷新同步状态（已移除服务端签到接口调用） |
| **国家超算 SCNet** | 短信验证码或粘贴 Cookie | 免费量包 Tokens 与 Token Plan Credits **分开聚合、绝不混加** | ✅ 每日领取 3000 万免费 Tokens，领取后复核到账 |
| **蚂蚁 Mass（DTMaaS）** | 独立浏览器窗口扫码或 Cookie 导入 | 控制台 Token Plan 生效中套餐、抵扣顺序与到期时间 | ⚠️ 平台无每日签到活动 |

## 安装与入口

1. 在 Magpie「插件」中添加本目录：
   ```bash
   magpie plugin add <本仓库本地路径>
   ```
2. 使用入口：
   - **Magpie 侧栏「积分看板」**：读取固定快照 `page/data.js`，点击按钮通过 `options.request` 转发后台，增量更新不丢展开状态。
   - **完整浏览器面板**：双击 `启动看板.bat`（或运行 `node start-board.mjs`），自动拉起后台并带一次性 `#token=...` 片段打开页面，脚本读取地址栏片段后存入 `localStorage` 并从地址栏抹除。也可手动访问 `http://127.0.0.1:3457` 后按提示粘贴令牌。
   - **MCP / 工具**：`model-board_board`（查询看板）、`model-board_checkin`（签到）、`model-board_schedules`（查看/修改定时）、`model-board_status`（服务状态）。工具返回的 `panelUrl` 已附带访问令牌片段。
3. **开机自启动（Windows，可选）**：将项目内 `autostart-board.vbs` 的快捷方式（或直接运行 `wscript.exe` 调用）放入 `shell:startup` 启动文件夹即可。它在后台隐藏运行 `start-board.mjs --no-open`，先检查已有实例健康状态避免重复启动，仅拉起后台服务、不自动打开浏览器窗口。删除该文件即可取消自启动。

## 凭证与私有文件保护

所有会话与凭证统一保存在 `~/.config/model-board/`（可用环境变量 `MODEL_BOARD_DATA_DIR` 或 `--data-dir` 指定，插件入口、启动脚本与服务端一致支持）：

- `credentials.json`（WorkBuddy / QwenWork / 豆包凭证）、`scnet-session.json`、`mass-session.json`：
  - **Windows**：使用当前用户作用域的 **DPAPI**（Bun 运行时优先通过 `bun:ffi` 进程内直调 `crypt32.dll` `CryptProtectData`，避免拉起外部脚本子进程；其余运行时或异常回退时通过系统脚本调用 `ProtectedData.Protect`，附加相同应用熵，文件格式完全互通）整体信封加密，并调用 `icacls` 将文件 ACL 收紧为仅当前账户完全控制（关闭继承）。仅对单个凭证/令牌文件设置 ACL，不对整个数据目录递归改权，避免影响浏览器配置目录。
  - **macOS / Linux**：权限为 `0600`。
  - 首次启动若发现旧版明文 JSON，读取后立即原子重写为加密格式完成迁移；若文件损坏不会覆盖原文件。
- `api-token`：本地 API 访问令牌（32 字节随机数 base64url 编码，`wx` 独占创建防并发双写），文件同样做 ACL 收紧（POSIX `0600`）。任何 API（包括只读接口）都需要 `Authorization: Bearer <token>` 或 `x-model-board-token` 请求头。
- 快照脱敏：写入前端与侧栏的 `page/data.js` 绝不包含 Token、Cookie、API Key、`keyMask`；昵称/手机号/登录邮箱中的敏感片段会做掩码处理，运行日志不写入原始响应体 `detail`。

## 登录浏览器隔离（无 TCP 调试端口）

扫码/授权登录（豆包、蚂蚁 Mass）通过 Chromium `--remote-debugging-pipe`（fd 3/4 管道，NUL 分隔 JSON）与浏览器通信：

- 每次登录创建全新独立临时 profile 子目录（`~/.config/model-board/.login-profiles/<前缀>-<pid>-<rand>`），登录完成或超时后关闭浏览器并清理，不碰日常浏览器，也不开放 9230/9241 等 TCP 调试端口，不存在被同机其他进程抢占调试端口的窗口。
- **Mass Cookie 最小化采集**：只接受 `antdigital.com` 及其子域（明确拒绝 `alipay.com`）且字段名在白名单内的会话 Cookie（如 `authorization`、`auth_jwt`、`JSESSIONID`、`ALIPAYJSESSIONID`、`ctoken`、`rtk` 等），剔除跟踪、营销与未知字段。

## 额度、批次与失败状态口径

- **真实批次拆分**：WorkBuddy（`CycleEndTime` / `DeductionEndTime`）、QwenWork（`valid_to`）、豆包（`end_time`）、SCNet（`endTime`）、Mass（`expireTime`）均按各批次自身到期时间聚合；`runsOutAt` 是消耗预测而非到期时间，不作为到期依据。
- **过期与未知隔离**：已过期余额单独汇总为 `expiredTotal`，不计入 `totalRemain` 与可用批次；无到期时间余额计入 `unknownTotal`；同一卡片出现不同计量单位时拒绝混加并提示。
- **SCNet 状态三态**：未绑定（`bound:false`）、会话异常/过期（`bound:true` 且带 `error`，卡片显示错误横幅，不展示过期缓存为实时额度）、正常。`tokenPlans` 仅保留 `enable` 且未过期套餐；免费量包 `totalBalance` 为启用且未过期量包余额之和（上游汇总另存 `reportedTotalBalance`）。
- **Mass 查询失败**：保留上次成功套餐与余额，前端显示「查询失败 / 会话已过期」徽章与最后成功更新时间，不把缓存伪装成实时数据；已取消或已过期套餐不计入可用余额。套餐接口 `status === 'ACTIVE'` 与可抵扣余额分开判断。
- **WorkBuddy 续期**：仅明确 401/403 触发刷新；按账号串行锁合并并发刷新并复用已轮换的新凭证，拿到新 token 立即落盘再重试一次。签到状态接口必须明确返回布尔值 `today_checked_in` / `todayCheckedIn`（或 0/1），空对象或接口异常一律视为查询失败，绝不盲目发起签到 POST。
- **积分 / Tokens 消耗统计（`src/usage.mjs`）**：上游无逐小时消费账单接口，采用本地余额差分采样（每次快照生成时记录，最小间隔 15 秒），持久化在 `dataDir/usage.json`（小时桶保留 14 天）。同批次余额减少计为消耗，新出现/增加的批次视为发放不抵减，到期时间已过才消失的批次计入「过期清零」而不算消耗。某账号查询失败（`quotaError`）或 SCNet/Mass 缓存陈旧时跳过该账号采样且不推进基线，恢复后按真实差额结算，避免把掉线当消耗。跨整点/午夜区间按时间比例拆分到各小时桶；「近 N 个完整日均值」仅统计自追踪起始以来完整的自然日。

## 每日自动签到与重试策略

- 默认开启，默认 **09:20**，加配置范围内的确定性偏移；计划时间始终落在指定本地日历日内并钳制在当天 23:59:59.999，跨午夜不串日。
- 自动签到目标仅包含 **WorkBuddy / WorkBuddy AI 与 SCNet**；豆包已改为本地客户端手动签到，**不参与定时自动签到、一键接口签到，也不在后台静默拉起桌面窗口**。
- 只有当天计划内全部目标都成功（含未开启 `inactive` 等无需签到场景），才写入 `scheduleDoneDate`（完成日期）。**不可重试结果**（`inactive` 未开启、`ineligible` 无资格、`no_qualification` 无领取资格、`auth_failed` 登录失效）如实记录失败日志但绝不排入自动重试；可重试失败（超时、5xx 等）会排入自动重试：
  - 间隔 **30 分钟**，最多重试 **10 次**，最晚到当天 **23:30**（次日不再重试前一天的失败）；
  - 只重试失败的渠道，成功的渠道不重复请求；已签到的平台返回 `already/done` 幂等跳过；
  - 每次重试前先把递增后的重试次数和下次时间落盘，避免进程崩溃导致无限连刷；
  - 进程重启发现遗留的 `scheduleInProgress` 且当前无运行任务时自动清理并恢复执行，不因标志残留而整天罢工。
- 手动签到接口返回真实结果 `{ ok, started, results }`：失败返回 `ok:false`；已有任务运行时返回 HTTP 200 `{ ok:false, busy:true, started:false }`，前端检查 `ok && started` 后才提示已开始，否则提示未重复发起。
- 运行日志记录 `provider`、`providerLabel`、`ok`、`outcome` 与手动（`checkin`）/定时（`schedule`）来源；前端运行记录过滤掉绑定/解绑事件，成功以 `ok` 与 outcome 准确判断。
- 豆包签到已改为**本地桌面客户端模式**（`src/doubao-client.mjs`），不再调用 `/alice/ug/campaign/landing/checkin` 领取接口：
  - 点击豆包卡片「客户端签到」（或侧栏同名按钮、`POST /api/checkin { target: 'doubao-work' }`）同步等待拉起结果并返回 `clientLaunch: true` 与 `outcome`：
    - `client_launched`：已定位并拉起本机 `Doubao.exe`（或单实例客户端正常接收窗口移交），提示用户在客户端内完成领取后点击「刷新」同步状态；**不会直接把账号标记为已签到**，卡片签到状态仍由只读状态接口确认。
    - `client_not_found`：未安装客户端，提示前往官方地址下载安装，以及自定义安装目录可通过环境变量 `MODEL_BOARD_DOUBAO_EXE` 指向 `Doubao.exe`。
    - `client_launch_failed`：进程创建失败、触发 `error` 事件或启动后立即非零退出，返回具体失败原因与手动打开客户端排查提示。上述客户端结果均为 `retryable: false`，不会进入调度器重试。
  - 客户端定位优先纯文件查找（不拉起 `reg.exe`）：环境变量 `MODEL_BOARD_DOUBAO_EXE` → 开始菜单/桌面 `.lnk` 快捷方式解析 → 常见安装目录与各盘符 `Doubao` 目录；全部未命中时才回退查询注册表卸载项。SCNet 无资格 `ineligible` 返回 `ok:false`。
- 多账号合并以稳定 `uid`（豆包 `user_id` / QwenWork `user.id`）为主键，换 Cookie/Token 重登只更新原账号条目并保留原 `entry.id`，不会把不同 uid 的同昵称账号互相覆盖。前端关闭登录弹窗或按 Esc（或调用带鉴权的 `POST /api/auth/login/cancel`）会同时取消后台 OAuth 轮询并关闭扫码浏览器窗口；服务关闭时也会自动清理登录浏览器。进程崩溃遗留超过 20 分钟的 `.login-profiles/` 孤儿目录会在启动时自动清扫。

## 本地 HTTP 安全边界

- 仅监听 `127.0.0.1`；端口默认 `3457`，冲突时自动顺延并写入 `active-port.json`（由 `server.mjs` 管理）。
- **全 API 令牌鉴权**：所有 `/api/*`（含 GET `/api/board`、`/api/status`、`/api/shutdown`）均需令牌；仅 `/healthz` 开放，且只返回 `{ service, version, ok }` 最小探活信息。HTML 页面本身不内嵌令牌，防止其他本机用户通过读取 HTML 获取令牌。
- **防 DNS 重绑定与 CSRF**：`Host` 必须精确等于 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`，否则返回 421；所有 POST 必须带 `X-Model-Board: 1` 且 `Origin`（若携带）必须与当前端口严格同源，否则返回 403。
- **URL 与快照防护**：原始 `req.url` 拒绝 `//`、反斜杠、超长或解析异常路径；畸形 HTTP 请求经 `clientError` 返回 400 并关闭连接。快照写入路径固定为项目内 `page/data.js`，`/api/page-target` 传入其他路径直接 400，启动时覆写回固定路径；序列化时转义 `<` 为 `\u003c` 并转义 U+2028/U+2029 防 `</script>` 注入。写入使用临时文件原子替换。
- **安全响应头**：所有响应带 `Content-Security-Policy`（含 `frame-ancestors 'none'` 且脚本/连接限制为本源）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff` 等。
- `GET /api/board` 只返回服务端最近快照（忽略 `?fresh=1` 强制刷上游参数，避免被网页或预取器滥用触发上游风暴）；强制刷新走带鉴权和 CSRF 校验的 `POST /api/refresh`（单飞合并并发刷新）。

## 工程质量与无障碍

- 配置严格校验：`updateConfig` 对非布尔开关、非 `HH:MM`（00–23:59）时间、非数值抖动/刷新间隔抛出 400 错误且整体原子不部分生效；`refreshMinutes` 变更时重建刷新定时器。
- 前端交互：弹窗具备 `role="dialog"`、`aria-modal="true"`、标题关联、初始焦点、Tab 焦点陷阱、Esc 关闭（带轮询清理）与关闭后焦点还原；`<label>` 均有对应 `for`；toast 与状态栏使用 `aria-live` / `role`；趋势图柱子支持键盘 Tab 聚焦、Enter/Space 与触屏点按查看明细（按 Esc 恢复默认）；浅色/深色主题与主按钮渐变的文字对比度均满足 WCAG AA。

## 手机 App（局域网扫码绑定）

提供安卓手机端 App（`android/` 目录，WebView 壳 + 本地静态服务 + 扫码绑定），与电脑端通过**局域网手机桥接服务**（`src/phone-link.mjs`）通信：绑定成功后电脑端快照实时推送到手机（SSE），并支持在手机端触发刷新与接口签到。

### 绑定流程

1. 电脑端打开完整浏览器面板（`启动看板.bat`），点击右上角 **「手机绑定」**，选择 **「开启手机桥接」**（默认在主端口 +1 起自动顺延，如 3458）。
2. 首次开启会弹出 UAC 授权窗口（或点击弹窗内 **「添加防火墙放行」**），放行桥接端口的 Windows 入站规则；也可以手动以管理员运行 `scripts/allow-phone-link.bat [端口]`。
3. 手机安装 APK（见下文），与电脑连接**同一 Wi-Fi**（路由器开启「AP 隔离 / 访客网络隔离」时无法互连），在 App 内点击「扫码绑定」扫描电脑面板弹窗中的二维码。
4. 二维码内容为 `MODELBOARD|1|<局域网IP列表>|<端口>|<配对码>|<电脑名>`，配对码是独立令牌（DPAPI 加密保存在 `~/.config/model-board/phone-link.json`），与面板访问令牌完全隔离；「重置配对码」会让所有已绑定手机立即下线。

### 手机端功能

- **连接状态横幅**：实时（SSE 推送中）/ 重连中（指数退避）/ 失败，数据始终标注更新时间；SSE 断开自动降级为轮询兜底。
- **数据更新及时**：电脑端每次快照重建（定时刷新、签到动作、强制刷新）都会实时推送到所有在线手机；手机端另有 20 秒兜底轮询与回到前台自动重连。
- **总览**：今日签到进度、今日签到积分、下次自动签到时间。
- **渠道卡片**：六大渠道余额/签到徽章，展开查看多账号明细、到期批次（3 天内到期高亮）、无到期余额与过期清零，SCNet / WorkBuddy 渠道可在手机端直接发起签到或领取。
- **近 24 小时消耗图**与近 7 日日均（credits / tokens / 过期清零）。
- **运行记录**：最近 30 条签到/绑定/调度日志。
- 强制刷新、解绑电脑、深浅色跟随系统。

### 安全边界

- 桥接服务仅暴露 `/healthz`、`/api/pair`、`/api/board`、`/api/stream`、`/api/refresh`、`/api/checkin`，全部返回内容与面板一致（已脱敏，绝无密钥）。
- `/api/pair` 限流（每 IP 5 分钟 10 次）；令牌错误一律 401；CORS 仅回显请求来源；重置配对码立即断开全部连接。
- 手机 App 本地资源由壳内 `AssetHttpServer` 提供（仅绑定 127.0.0.1），配对码仅保存在 App 本地存储；跨公网访问需自行部署隧道，不建议将桥接端口暴露到公网。

### APK 构建与安装

- 产物：`android/ModelBoard-Mobile-v1.0.0.apk`（minSdk 26 / targetSdk 34，需 Android 8.0+）。传输到手机安装时，系统可能提示「未知来源应用」，允许即可。
- 手工构建（无 Gradle 依赖，需 JDK 17+ 与 Android SDK build-tools/platform-34）：
  1. `aapt2 compile --dir android/app/src/main/res -o res.zip && aapt2 link -o base.apk -I <platform>/android.jar --manifest android/app/src/main/AndroidManifest.xml --java gen res.zip`
  2. `javac --release 8 -classpath <platform>/android.jar -d obj @(gen + android/app/src/main/java 下的 .java)`
  3. `d8 --release --output . --min-api 26 --lib <platform>/android.jar obj/**/*.class`
  4. 将 `classes.dex` 与 `android/app/src/main/assets/` 打入 `base.apk`（assets 位于 `assets/www/`）
  5. `zipalign -f 4` 后用 `apksigner sign` 签名。

## 手机 App 独立版（脱离电脑独立运行）

`android-v2/` 目录提供完全脱离电脑端运行的独立版（当前 versionName 2.4.3，同包名 `com.modelboard.board.app`）。电脑端 ModelBoard 不参与任何环节：Java 层直接移植 PC 端六渠道接口契约，聚合快照、接口签到与自动调度全部在手机本机完成。

### 目标运行环境

- Android 8.0+（minSdk 26，targetSdk 34）真机；无需电脑端常驻、无需局域网桥接。
- 需要联网才能刷新数据与签到（直连各平台官方接口）；未联网时展示最近一次快照缓存。

### 架构与保留的核心功能

- **六渠道聚合看板**：WorkBuddy 国内/国际（多 base 轮询 + 严格 `isValidBoolish` 签到状态语义）、SCNet（Cookie 吸收 + 活动 claimed 严格 status=20 判定 + redeem 两次复核）、QwenWork（wallets 与 account-context 并行、PKCE S256 设备码授权）、豆包（overview 双回退解析、LOGIN_INVALID 识别）、蚂蚁 Mass（Cookie 白名单、dateOnly 到期口径）——与 PC 端 `src/*.mjs` 逐字段对齐移植。
- **接口签到**：六渠道签到 + SCNet 活动领取，错误码语义（已签/无资格）原样保留；401 时 WorkBuddy 走 token refresh 续期后重试。
- **每日自动签到调度**：`AlarmManager.setExactAndAllowWhileIdle` 精确闹钟，目标时间 HH:MM 按日期哈希稳定抖动 ±8 分钟；失败 30 分钟间隔重试 ×10 次，23:30 截止；重启后 `BootReceiver` 自动恢复调度；通知栏前台服务即时执行。
- **账号管理**：App 内直接添加/删除各平台账号（WorkBuddy 令牌 / WorkBuddy 官方 OAuth 网页授权、QwenWork 设备码授权面板、SCNet 短信验证码 / Cookie、Mass/豆包 Cookie、豆包 UID），多账号支持；支持离线密文一键导入（v2.4）。
- **本地 UI**：WebView 壳 + `AssetHttpServer`（仅绑定 127.0.0.1:8399）+ `NativeBridge`（`@JavascriptInterface`），三页导航（看板/账号/设置）。

### 可裁剪的部分（相对 PC 端 / v1）

- 不依赖 Magpie 插件、本地 HTTP 后台、DPAPI 凭证库与 CDP 浏览器登录链路。
- 不含扫码绑定、SSE 实时推送、24 小时消耗图与运行记录（凭证据历史重建的环比图表裁剪，保留当前额度/到期/签到全量口径）。
- 豆包仅保留只读概览与签到状态查询，不拉起桌面客户端；OAuth 网页登录改为凭据直填 + QwenWork 设备码授权。

### 数据存储（预期）

- 凭证：`AndroidKeyStore` AES-GCM（256 位密钥、随机 12 字节 IV）加密后存于应用私有 `SharedPreferences`（`mb_secure_v2`），密钥不出安全硬件，卸载即销毁；内存中另有 LruCache 短路缓存。
- 快照：仅驻内存（最近一次聚合结果），账号/调度配置落盘为普通私有 XML；不含任何明文密钥日志。
- 与 v1 共享签名与包名但独立存储，互不读取。

### 离线可用性（预期）

- 冷启动优先渲染上次快照（内存缓存），顶部标注数据时间；刷新/签到需网络，失败按既有重试语义处理。
- 飞行模式下看板、账号管理、设置全部可用；定时闹钟到点无网络时按失败重试策略补签。

### 安装部署（预期）

- 产物：`android-v2/ModelBoard-Mobile-v2.4.3.apk`（约 205 KB，已签名，minSdk 26 / targetSdk 34，versionCode 11）。
- 2.4.1 修复：`SecureStore` 改用 Keystore 自生成 IV（`Cipher.init(ENCRYPT_MODE, key)` + `cipher.getIV()`），解决 AndroidKeyStore 随机化 GCM 密钥下报 `Caller-provided IV not permitted` 导致的所有落盘失败（导入密文/登录保存都会触发）。
- 2.4.2 修复：`AccountStore.list("all")` 展开四平台（`workbuddy` / `workbuddy-ai` / `qwenwork` / `doubao-work`）并抽出 `collect()`，修复账号页只显示 SCNet/Mass 的问题。
- 2.4.3 修复（真机复现并验证）：`AccountStore.newId()` 用 `randomToken(4)`（4 字节 base64url 无填充仅 6 个字符）再 `substring(0, 8)`，**必然抛 `StringIndexOutOfBoundsException`**；`upsert()` 的 `catch` 又把异常静默吞掉并返回原 entry，导致「导入成功/绑定成功」但四平台账号从未写盘（只有走 `saveScnet/saveMass` 独立路径的 SCNet/Mass 能显示）。
  - 修复：`newId()` 改为 6 字节随机数转 12 位十六进制（`acc_xxxxxxxxxxxx`）；`upsert()` 失败改为抛出 `IllegalStateException`，由调用方转成明确失败提示；`CredImporter.applyPayload()` 逐条 `saveAccount()` 容错并汇总失败数/原因，不再一条失败中断整包导入。
  - 真机验证（Redmi K40 / Android 17）：导入离线密文后 `listAccounts` 由 `n:0` → `n:5`，账号页显示 5 个账号 + SCNet + Mass 共 7 条；重启 App 后仍在；看板 6 渠道全部正常（5/6 已签到、425 积分）；覆盖安装 v2.4.3 后原数据保留。
- **APK 下载**：GitHub Releases 页 https://github.com/Gumeng1123/model-board/releases/latest 提供 `ModelBoard-Mobile-<版本>.apk`（也可直接用下面的应用内更新）。
- 与 v1 / v2.0+ 同包名同签名（versionCode 递增），**直接覆盖安装**即升级，保留系统授予的权限；v2.0 → 之后版本覆盖升级保留已导入凭证。
- 安装时系统可能提示「未知来源应用」，允许即可；无需电脑端配合配置。

### 检查更新（应用内自动更新，v2.2 新增）

独立版 App 内置更新能力，无需重新扫码传输：

- **手动检查**：设置页 →「当前版本」卡片 →「检查更新」。读取 GitHub `releases/latest`，与当前版本号语义化比较（逐段数值），发现新版则显示版本号、体积与「下载并安装」按钮。
- **自动下载**：交给系统 DownloadManager 下载 APK（可在通知栏查看进度），完成后一键调起安装器；Android 8+ 首次安装会引导到「安装未知应用」授权页，授权后返回重试即可。
- **启动静默检查**：App 启动 3 秒后静默查询一次，只有发现新版才弹 toast 提示，不打扰日常使用。
- 实现位于 `UpdateChecker.java`（仓库名内置 `Gumeng1123/model-board`，资产取 Release 中第一个 `.apk`）；无需任何存储权限（下载至应用私有 Downloads 目录）。

**发版约定**：每次发新版本需 ① 更新 `AndroidManifest.xml` 的 versionCode/versionName 与 `BuildConfig.java`；② 构建产物命名 `ModelBoard-Mobile-<versionName>.apk`；③ 创建 GitHub Release（tag 为 `v<versionName>`）并上传 APK。App 的检查更新依赖 `releases/latest` 接口。

### 凭证一键同步（扫码导入，v2.1 新增）

独立版 App 支持从电脑端**一键同步全部已登录凭证**，免去逐平台手动粘贴：

1. 电脑端打开完整面板 → 顶栏「**同步到手机**」→「生成同步二维码」（需已开启手机桥接）。
2. 手机独立版 App → 账号页 →「**扫码导入电脑凭证**」，对准二维码即可。
3. 导入内容：WorkBuddy 国内/国际、QwenWork、豆包工作全部账号 + SCNet / 蚂蚁 Mass 单会话；导入后自动验证可用性并在看板展示。

**安全模型**（电脑端 `src/cred-export.mjs` ↔ 手机端 `CredImporter.java`）：

- 二维码内容为一次性 32 字节随机令牌（base64url），**仅显示于二维码、不落盘**；会话 2 分钟过期、领取一次即作废（防重放），可手动作废。
- 凭证包在电脑端用 AES-256-GCM 加密，密钥 = PBKDF2-SHA256(令牌, 盐, 15 万次迭代)；局域网传输全程为密文，令牌本身就是解密密钥的唯一来源——二维码不给别人，密文拿到也无法解。
- 电脑端服务仅保留令牌哈希与密文；明文凭证只在两端内存中瞬时存在；手机端解密后立即经 AndroidKeyStore 加密落盘。
- 传输限于局域网桥接端口（复用手机桥接的限流与 CORS 语义）；跨公网不可用（也应避免）。
- 备选方式：电脑弹窗可复制同步密文，在手机「粘贴同步密文」导入（适合摄像头不可用场景，安全性与扫码一致）。

### 脱离电脑离线使用（v2.4 新增）

**为什么旧方案要求与电脑处于同一网络：** 旧版扫码/密文文本是 `MODELBOARD-EXPORT|1|<IP列表>|<端口>|<token>|<电脑名>`，它只是**指针**（不含密文包）。手机拿到后必须再访问 `http://<电脑IP>:<3458>/cred-challenge` 取派生参数、`/cred-payload` 取密文包，因此电脑必须开机、桥接必须开启、手机与电脑必须能互相访问同一局域网。电脑一关、换到 4G/5G，就无法导入。

v2.4 起改为**自包含**，三条路都不再依赖电脑在线：

| 方式 | 需要电脑在线 | 需要同一网络 | 有效期 | 说明 |
|---|---|---|---|---|
| **离线同步密文**（推荐） | ❌ 不需要 | ❌ 不需要 | 7 天 | 密文包整段塞进同一串文本，手机本机解密 |
| **WorkBuddy 官方授权**（手机直连） | ❌ 不需要 | ❌ 不需要 | 随官方 Token | 手机内直接走官方 OAuth，浏览器授权后回 App 自动完成 |
| **SCNet 短信验证码**（手机直连） | ❌ 不需要 | ❌ 不需要 | 随官方会话 | 手机内直接发短信码并登录 |
| 局域网扫码（旧） | ✅ 需要且桥接开启 | ✅ 需要 | 2 分钟 | 保留兼容，仅摄像头场景 |

**一、离线同步密文（自包含密文包）**

- 电脑端：顶栏「同步到手机」→ 弹窗底部「**生成离线同步密文**」→「复制密文」。
- 发送：微信 / QQ / 邮件 / 隔空投送等任意方式发到手机（密文很长，7 天内有 5 个账号时约 1 万字符，建议用文件传输助手等不截断的方式）。
- 手机端：账号页 →「**离线同步密文**」文本框 → 粘贴 →「导入离线密文」。
- 格式：`MODELBOARD-OFFLINE|2|<tokenB64url>|<envelopeB64>`。明文先 `deflateRaw` 压缩（约减半），再做 AES-256-GCM；`envelope = salt[16] | iv[12] | tag[16] | ct`，密钥 = PBKDF2-SHA256(token, salt, 150000, 32B)。兼容 v1（未压缩）的旧密文。
- 手机端解密全部在本地用 Java 完成，**不发起任何网络请求**；解密后逐字段比对有效期并写入 AndroidKeyStore 加密存储。
- 限制：7 天后手机端拒绝导入（`payload.at` 距今超过 7 天）；只能携带「账号类 + SCNet/Mass 会话」——豆包工作仍只带 Cookie，**需在手机端重新登录或手动粘贴 Cookie**。
- 安全提示：密文本身**等价于密码**，任何拿到这段文本的人都能导入你的凭证。发完即删聊天记录；不要发到群聊/公开渠道；怀疑泄露时到电脑端改密码/退出登录让旧 Token 失效。

**二、WorkBuddy 官方 OAuth（手机直连）**

- 账号页 → 选择渠道（WorkBuddy 国内 / 国际）→「**浏览器授权登录**」→ 手机系统浏览器打开官方授权页 → 登录并确认授权 → 回到 App 点「我已完成授权」（或等自动轮询）。
- 实现：手机端直连 `POST /v2/plugin/auth/state?platform=workbuddy|workbuddy-ai` 取 `state` 与 `authUrl`，每 2 秒轮询 `GET /v2/plugin/auth/token?state=…`（pending 为正常），成功后取 `accessToken/refreshToken` 并调用 `/v2/plugin/login/account` 取昵称，再在手机端实测 `fetchPackages` 确认可用才落盘。
- 不需要电脑参与，不需要同一网络；凭证直接在手机生成，**安全性优于任何密文传输**（Token 不经过第三方聊天软件）。

**三、SCNet 短信验证码（手机直连）**

- 账号页 → 选择 SCNet → 输入手机号 →「发送验证码」→ 输入 6 位码 →「登录」。手机端直连 `sso/auth/login.action`，吸收 `Token` / `jsessionid` Cookie 后由 `ScnetProvider.resolveSession` 校验，再写入加密存储。
- 若平台要求图形验证码，会提示「需要图形验证码，请改用电脑端扫码/离线密文同步」。

**四、QwenWork 授权页修复**

- 旧版 WebView 的 `shouldOverrideUrlLoading` 对非本地地址一律返回 true 直接吞掉，导致 QwenWork 设备授权页 `location.href = d.url` 打不开。
- v2.4 起 `MainActivity.openExternal()` 用系统 `Intent.ACTION_VIEW` 打开外链；JS 侧 `Bridge.call('openUrl', url)` 调起，文案提示「已在系统浏览器打开授权页」。
- 豆包 / 蚂蚁 Mass 仍需在电脑端扫码（豆腐块 App 扫码、Mass 网页扫码）后经离线密文带到手机；手机端也可手动粘贴 Cookie。


### 性能约束（预期）

- 单 `classes.dex`（约 155 KB）、无三方依赖、无 native 库；冷启动为 WebView 加载本地资源，无网络阻塞。
- 聚合刷新为单线程顺序执行六渠道请求，典型耗时受最慢平台接口约束；调度仅唤醒一次/天 + 失败重试，常驻内存占用以 WebView 渲染为主。
- 前台服务仅在实际签到执行期间出现，日常无常驻通知。

### APK 构建与安装

- 手工构建步骤与 v1 相同（aapt2 → javac `--release 8` → d8 → Python zipfile 打包 assets+dex → zipalign 4 → `apksigner sign`），源码位于 `android-v2/app/src/main/`，assets 位于 `assets/www/`（构建时打入 APK 的 `assets/www/`，注意不要嵌套成 `assets/www/www/`）。
- 一键脚本：`node android-v2/build-apk.mjs`（需环境变量 `MB_ANDROID_BUILD_TOOLS` 指向含 `aapt2/zipalign/apksigner` 的 build-tools 目录、`MB_ANDROID_JAR` 指向 `platform-34/android.jar`）。
- **D8 注意**：`android-13` 目录自带的 `d8.jar`（3.3.20）在 JDK 21 下会内部 NPE（`Cannot invoke "String.length()" because "<parameter1>" is null`），脚本会按 `MB_D8_JAR` → `sdk-dl/r8.jar`（8.3.37）→ `buildTools/lib/d8.jar` 顺序回退；类文件列表必须经 `@argfile` 传入，命令行直接展开含空格的路径同样会触发该 NPE。

## 目录结构

- `index.mjs`：Magpie 插件入口（拉起/接管后台、带令牌转发 RPC 与侧栏请求、导出工具）
- `server.mjs`：本地 HTTP 后台（`createModelBoardServer` 可编程调用，便于临时端口隔离测试）
- `src/phone-link.mjs`：局域网手机桥接服务（二维码配对、SSE 实时推送、独立配对令牌、防火墙辅助）
- `android/`：安卓手机端 App（WebView 壳 `MainActivity` + 本地资源服务 `AssetHttpServer` + 扫码与看板页面 `assets/www/`）
- `android-v2/`：独立版手机 App（Java 层直连六渠道官方接口，`Engine` 聚合 + `Scheduler` 签到调度 + `SecureStore` KeyStore 加密存储 + `CredImporter` 扫码导入凭证 + `OfflineCredImporter` 离线密文导入 + `WorkBuddyAuth` 手机端官方 OAuth + `ScnetSmsLogin` 手机端短信登录 + `UpdateChecker` GitHub 应用内更新，脱离电脑运行；源码 `app/src/main/java/com/modelboard/board/app/`，页面 `assets/www/`）
- `src/cred-export.mjs`：凭证同步导出服务（一次性会话 / 离线自包含密文 `createOfflineBlob()`、PBKDF2 派生密钥、deflateRaw+AES-256-GCM、领取即作废）
- `scripts/allow-phone-link.bat`：Windows 防火墙放行桥接端口（自提权）
- `page/vendor/qrcode.min.js`：二维码生成库（电脑面板弹窗本地化，符合 CSP）
- `src/board.mjs`：聚合逻辑、快照脱敏与写入、签到执行与自动重试调度器
- `src/secure-store.mjs`：DPAPI 加密、ACL 收紧与 API 令牌管理
- `src/cdp-pipe.mjs`：无 TCP 端口的管道 CDP 客户端与独立 profile 浏览器启动器
- `src/auth-store.mjs`、`src/login.mjs`、`src/workbuddy-auth.mjs`、`src/login-board.mjs`：凭证存储、官方授权登录、严格状态校验与串行 Token 刷新
- `src/scnet.mjs`、`src/mass.mjs`、`src/qwenwork.mjs`、`src/doubao.mjs`、`src/workbuddy.mjs`：各平台官方接口封装（`doubao.mjs` 仅保留只读概览与签到状态查询）
- `src/doubao-client.mjs`：本机豆包桌面客户端定位与拉起（处理未安装、启动失败等异常提示）
- `src/expiry.mjs`：到期批次聚合引擎（多单位隔离、过期隔离、无到期时间隔离）
- `page/`：Magpie 侧栏页面、快照 `data.js`、增量渲染器 `render.js` 与样式 `style.css`
- `web/index.html`：本机完整交互面板（含令牌验证弹窗与无障碍弹窗管理）

## 测试

```bash
npm test
# 或 node --test test/*.test.mjs
```

测试全部使用临时目录与模拟上游响应，不读写真实 `~/.config/model-board` 凭证，也不触发真实平台签到。
