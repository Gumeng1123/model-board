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

## 目录结构

- `index.mjs`：Magpie 插件入口（拉起/接管后台、带令牌转发 RPC 与侧栏请求、导出工具）
- `server.mjs`：本地 HTTP 后台（`createModelBoardServer` 可编程调用，便于临时端口隔离测试）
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
