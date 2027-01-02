# ModelBoard 积分看板

聚合多个 AI 模型平台的**额度看板 + 到期批次时间线 + 每日签到**。支持三种使用形态：

- **电脑端面板**：Magpie 插件侧栏 / 浏览器完整面板（Node.js >= 22）
- **安卓独立版 App**：脱离电脑在手机上直接运行（`android-v2/`，当前 v2.4.3）
- **手机同步**：电脑端一键把已登录凭证同步到手机（离线密文 / 局域网扫码 / 手机直连官方登录）

> 只使用用户在看板内主动登录得到的凭证，不读取 Magpie 配置、网关缓存、CLI 或其他插件的数据。

## 支持的渠道

| 渠道 | 登录方式 | 额度 | 签到 |
|---|---|---|---|
| WorkBuddy 国内版（多账号） | 官方 OAuth / 粘贴 Token | 按积分包拆分余额与到期时间 | ✅ 官方每日签到，401/403 自动刷新 Token 重试 |
| WorkBuddy AI 国际版 | 官方 OAuth / 粘贴 Token | Total / Extra / Bonus 积分包 | ✅ 官方每日签到 |
| QwenWork 千问办公 | 设备码授权（PKCE） / Token | 按 `valid_to` 拆分月度套餐与积分批次 | ⚠️ 平台已取消每日登录送积分 |
| 豆包工作 Doubao Work | 扫码 / Cookie | 按额度包剩余与到期时间展示 | 💻 拉起本机豆包客户端签到（不调服务端接口） |
| 国家超算 SCNet | 短信验证码 / Cookie | 免费量包与 Token Plan 分开统计 | ✅ 每日领取 3000 万免费 Tokens |
| 蚂蚁 Mass（DTMaaS） | 扫码 / Cookie | Token Plan 生效套餐与到期时间 | ⚠️ 平台无每日签到 |

## 快速开始（电脑端）

环境要求：**Node.js >= 22**（无第三方依赖）。

```bash
# 方式一：作为 Magpie 插件
magpie plugin add <本仓库本地路径>

# 方式二：直接启动本地服务（默认 http://127.0.0.1:3457）
npm start
# 或双击 启动看板.bat（Windows，自动打开带令牌的面板）
```

- 首次打开面板后，点击各渠道卡片的「登录」完成授权，数据会自动刷新。
- 每日自动签到默认开启（默认 09:20，可在「定时设置」修改），仅覆盖 WorkBuddy / WorkBuddy AI / SCNet。
- 可选：把 `autostart-board.vbs` 的快捷方式放进 `shell:startup` 实现开机静默启动。

## 安卓独立版 App

- 下载最新 APK：[GitHub Releases · latest](https://github.com/Gumeng1123/model-board/releases/latest)（当前 `ModelBoard-Mobile-v2.4.3.apk`，Android 8.0+，无需电脑）。
- 首次使用：账号页添加账号，或从电脑端「同步到手机」→「生成离线同步密文」后粘贴导入。
- App 内置检查更新（读取 GitHub `releases/latest`），设置页可手动检查。

### 构建 APK（无 Gradle）

```bash
node android-v2/build-apk.mjs
```

需要环境变量：`MB_ANDROID_BUILD_TOOLS`（含 `aapt2/zipalign/apksigner` 的 build-tools 目录）、`MB_ANDROID_JAR`（`platform-34/android.jar`）、`MB_D8_JAR`（建议 r8 8.x 的 d8）。产物为仓库根目录的 `ModelBoard-Mobile-v<version>.apk`。

**发版约定**：更新 `AndroidManifest.xml` 的 versionCode/versionName 与 `BuildConfig.java` → 构建 → 创建 tag `v<versionName>` 的 GitHub Release 并上传 APK。

## 凭证与数据

- 电脑端数据目录：`~/.config/model-board/`（可用 `MODEL_BOARD_DATA_DIR` 或 `--data-dir` 指定）。
- 凭证加密：Windows 用当前用户作用域的 DPAPI + 文件 ACL 收紧；macOS/Linux 用 `0600` 权限。
- 所有 `/api/*` 需要 `Authorization: Bearer <api-token>`；服务仅监听 `127.0.0.1`，并校验 `Host`、`X-Model-Board` 与 `Origin`。
- 前端快照 `page/data.js` 已脱敏，不含 Token / Cookie / API Key。
- 手机端凭证由 `AndroidKeyStore` AES-GCM 加密后存在应用私有存储。

## 目录结构

```
index.mjs                 Magpie 插件入口
server.mjs                本地 HTTP 后台
start-board.mjs           启动脚本（拉起服务并打开面板）
page/                     Magpie 侧栏页面与渲染器（render.js / style.css）
web/index.html            浏览器完整面板
src/
  board.mjs               聚合、快照、签到与自动重试调度
  login-board.mjs         各渠道额度与签到状态加载
  workbuddy*.mjs          WorkBuddy 官方接口与 OAuth
  qwenwork.mjs            QwenWork 接口与设备码授权
  doubao*.mjs             豆包额度查询与本机客户端拉起
  scnet.mjs / mass.mjs    SCNet 与蚂蚁 Mass 接口
  expiry.mjs              到期批次聚合（多单位/过期/无到期隔离）
  usage.mjs               本地余额差分消耗统计
  secure-store.mjs        DPAPI 加密与 API 令牌管理
  phone-link.mjs          局域网手机桥接（二维码配对、SSE 推送）
  cred-export.mjs         凭证同步导出（一次性会话 / 离线密文）
  cdp-pipe.mjs            管道 CDP 浏览器登录（无 TCP 调试端口）
android-v2/               安卓独立版 App 源码与构建脚本
scripts/                  防火墙放行脚本、DPAPI 原生助手源码
test/                     node --test 测试（全部使用临时目录与模拟上游）
```

## 测试

```bash
npm test
```

## 第三方声明

见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本项目与 SCNet、WorkBuddy、豆包、阿里巴巴、蚂蚁集团均无官方隶属关系。
