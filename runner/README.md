# 本机自动化执行（Runner）

中台部署在公网，待测网页常常只监听测试电脑的回环地址（例如 `http://127.0.0.1:5173`）。
服务器上的 Playwright 访问不到这个地址，于是把「执行」搬到测试电脑上：

```
中台提交任务 → 本机 Runner 主动领取 → 本机 Chromium 执行 → 结果与截图回到同一条任务
```

电脑不需要开放入站端口，也不用与中台同网段。配对后 Runner 只发起出站 HTTPS 请求。

配套方案：《测试中台本机自动化执行技术方案》V1.2。

## 1. 首次准备（每台电脑一次）

```bash
# 1) 装依赖（安装包分发时已内置，开发态需手动装一次）
cd runner && npm install && npx playwright install chromium

# 2) 复制套件配置，填自己的待测地址与测试账号
cp runner/runner.config.example.json runner/runner.config.json
$EDITOR runner/runner.config.json

# 3) 在中台「分步测试」页选中 UI/E2E 智能体，点「生成配对码」
#    然后在测试电脑上执行（配对码 10 分钟内有效、只能用一次）
node runner/index.js pair --server https://qa.example.com --code ABCD1234 --name "我的 Mac"

# 4) 启动常驻 Runner
node runner/index.js run
```

首次启动会检查浏览器能不能启动；`status` 可以查看设备在线状态：

```bash
node runner/index.js status
```

## 2. 日常使用

1. 中台「分步测试」页，智能体选 **UI/E2E 测试**；
2. 「本机运行」面板里选电脑与套件，点「本机运行」；
3. 任务出现在任务列表，状态依次为 `等待领取 → 执行中 → 已完成/执行失败`；
4. 任务详情页看「本机运行」区块：设备、套件版本、断言结论、用例统计；
   失败截图与日志作为交付物可直接预览/下载。

同一台电脑一次只跑一单；多台电脑各自领自己的任务，互不影响。

## 3. 套件配置说明

`runner/config` 里的 `suites[]` 每一项就是中台能选的套件。中台只下发
`id + version`，**步骤、待测地址、测试账号都留在本机配置里**。

```jsonc
{
  "id": "web-smoke",           // 中台侧套件标识
  "version": "1.0.0",          // 版本不一致时中台拒绝建单
  "baseUrl": "http://127.0.0.1:5173",
  "timeout": 15000,
  "headless": true,
  "screenshotOnFail": true,
  "stopOnFail": false,
  "vars": { "username": "本机账号", "password": "本机口令" },
  "cases": [
    { "name": "首页可打开", "steps": [ { "action": "goto", "url": "/" } ] }
  ]
}
```

支持的步骤（与平台 `ui-direct-invoker` 同名同参，可直接复用已有套件）：

| 类别 | action |
| --- | --- |
| 导航 | `goto` / `navigate`、`reload`、`waitForUrl` |
| 交互 | `click`、`fill`、`type`、`press`、`select`、`waitFor`、`wait` |
| 断言 | `expectText`、`expectVisible`、`expectHidden`、`expectUrl`、`expectTitle`、`expectCount` |
| 采集 | `screenshot` |

字符串里可用 `{{username}}` / `{{password}}`，从 `vars` 注入，避免把口令写进步骤。

## 4. 结果与状态的含义

方案要求把「跑完没有」和「应用对不对」分开看：

| 运行状态 | 断言结论 | 页面显示 | 含义 |
| --- | --- | --- | --- |
| completed | passed | 已完成 · 全部通过 | 全部用例通过 |
| completed | failed | 已完成 · 用例失败（N 条） | 正常跑完，但应用不符合预期；**截图可下载** |
| completed | skipped | 已完成 · 全部跳过 | 没验证任何东西，不算通过 |
| failed | error | 执行异常 | 浏览器缺失/目标不可达/没有用例；带具体原因 |
| interrupted | — | 执行中断 | 本机超过租约时间未续租，可重新发起 |

## 5. 可靠性约定

| 场景 | 行为 |
| --- | --- |
| 连续点击「本机运行」 | 同一 `requestId` 复用原任务，不会建两条 |
| 两台电脑同时轮询 | 状态条件更新，一次领取只有一个有效租约 |
| Runner 执行中掉线 | 每 15 秒续租，租约 90 秒；过期后标 `interrupted`，旧租约的结果被 409 拒绝 |
| 回传网络中断 | 本地暂存，退避重试 3 次；409（冲突/失效）立即停手 |
| 同一结果重复回传 | 摘要一致返回已确认结果；摘要冲突拒绝覆盖 |
| 中台重启 | 排队中的本机任务保留，不被启动清理判失败 |
| 设备丢失 | 中台「吊销」，凭据立即失效 |

起始参数：每 5 秒轮询、执行中每 15 秒续租、租约 90 秒。联调后按网络与套件耗时调整。

## 6. 安全边界

- 机器凭据（`lrt_…`）等同长期口令：服务端只存 sha256，明文只在本机
  `.runner-state.json`（权限 600，已在 `.gitignore`）；
- 配对码短时、一次性，服务端同样只存哈希；
- 建单、领取、续租、回传都校验设备归属，别人的设备领不走也回传不了；
- 证据只收截图/日志/UTRM JSON，服务端按实算摘要校验，单文件与总量都有上限；
- 测试账号与本机路径不出机器，中台下发的只有套件 ID 与版本。

## 7. 分发与打包

首版先提供 Mac 安装包（Apple 芯片 / Intel 各一份），内含 Node.js、Runner 与
锁定版本的 Playwright。Chromium 首次启动自动下载并在本机缓存
（`~/Library/Caches/ms-playwright`）；办公网限制下载时，由项目组提供含同版本
Chromium 的离线安装包。

Windows 需单独打包与验收。小程序、Android、iOS 的接入路径见方案第七节，
数据模型已预留（`local_runs` 记套件与版本，后续按 `testType` 选择执行模块）。
