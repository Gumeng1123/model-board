# 第三方开源许可说明

ModelBoard 中的部分接口封装思路、参数与插件/页面架构参考了以下 MIT 许可证开源项目。根据 MIT 许可证要求，保留其原始版权声明与许可声明如下。

本项目与 SCNet、WorkBuddy、豆包、阿里巴巴、蚂蚁集团均无官方隶属关系。

---

## 1. magpie-scnet-plus

- 上游仓库：https://github.com/rwjxrj/magpie-scnet-plus
- npm 包：`magpie-scnet-plus`（维护者 `rwjxrj`）
- 许可证原文来源：https://raw.githubusercontent.com/rwjxrj/magpie-scnet-plus/main/LICENSE
- 参考范围：`src/scnet.mjs`（SCNet `/acx/...` 请求封装、`Token`/`jsessionid` Cookie 会话处理、每日活动识别与 `redeem-status`（`status === 20`）复核、领券兑换、免费量包统计以及短信验证码签名规则）。

Copyright (c) 2026 dsh-scnet-connect contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

## 2. magpie-workbuddy-plus

- 上游仓库：https://github.com/sabercomo/magpie-workbuddy-plus
- 许可证原文来源：https://raw.githubusercontent.com/sabercomo/magpie-workbuddy-plus/main/LICENSE
- 参考范围：Magpie 插件入口、侧栏快照与 `page/` 面板结构、`options.request` 侧栏交互模式。

Copyright (c) 2026

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
