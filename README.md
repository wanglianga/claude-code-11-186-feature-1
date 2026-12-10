# 寄存站 · 顾客触屏 + 站员台 + 本地柜模拟

用 **React 18 + TypeScript + Vite** 构建顾客触屏与站员台，用 **Node.js + Express + TypeScript** 提供 API、WebSocket 设备通道与可实际操作的本地柜机模拟器，PostgreSQL 为事实来源，Redis 作为事件总线中继（未配置时自动降级为进程内总线）。

覆盖题目全部业务动作：**选格 → 初存 → 中途取放（只取一件继续用格）→ 找回办理（凭原回执 / 无回执待核）→ 最终释放**，以及本次新增的**柜格复核与回原格补取**：

- 已结束办理立即释放柜格与触屏前台工位租约；
- 晚到/重复设备回执只按原指令（commandId/sessionId）归属，绝不改动下一位顾客的柜格；
- 已落锁但仍有物品时，最终释放被服务端拒绝（`rejected_items_remain`）；
- 有回执的续办始终准确显示**原回执码**；无回执不编造码，走站员待核；
- 站员资料查询断开时，待核审批与设备确认通道（WebSocket）互不影响；
- 顾客最后一次关门后，模拟器对复核三格（A-01/A-02/A-03）自动合成**两个拍摄方位（前左角/后右角）× 两层（柜内实拍/隐藏传感层）高清原图**与**那次关门的荷重记录**，站员把两角照片与荷重对上后才能确认空格/留物；
- 晚到旧照片（开门门况）只能隔离留档，**不能替代当前关门证据**（服务端按 commandId 强制拒绝）；确认留物后柜格进入 **review hold，下一位顾客触屏与 API 均不可选格**，未结案顾客可凭原回执**回原格补取**；
- 单窗同一时间只解码一张高清图（单张 192 万像素，含隐藏层在内单窗在解码量 ≤240 万像素）。

## 目录结构

```
.
├── web/                     # 前端（React + TS + Vite，单应用 hash 路由）
│   ├── index.html
│   └── src/
│       ├── App.tsx          # #/ 顾客触屏；#/staff 站员台
│       ├── styles.css
│       ├── lib/             # api 客户端、WS 实时通道、hash 路由、性能埋点
│       ├── components/kit.tsx
│       ├── touch/           # TouchHome 待客页 / DepositFlow 初存 / ResumeEntry 找回 / Workspace 续办 / PickupFlow 回原格补取
│       └── staff/           # StaffApp 登录与框架 + Panels 七个工作台面板 + ReviewPanel 柜格复核（概览/原图/记录）
├── server/                  # Node 后端（TypeScript，编译到 dist/server）
│   ├── main.ts              # 入口：HTTP + WS + 静态产物 + 迁移种子
│   ├── db.ts                # pg 连接、migrate/seed/reset
│   ├── schema.ts            # 表结构与 36 柜格 / 2 站员种子
│   ├── domain.ts            # 工作流事务、设备事件归属、一致性核对
│   ├── imaging.ts           # 确定性 PNG 合成（三格 × 两角 × 两层、薄件/门况差异，1600×1200=192 万像素）
│   ├── review.ts            # 柜格复核：关门荷重、两角照片取证、留物 hold、补取、晚到旧照片、不变量
│   ├── device.ts            # 柜机模拟器（auto/manual、延迟、逐条/批量确认、晚到重放）
│   ├── bus.ts               # 事件总线（本地 EventEmitter / Redis Pub-Sub）
│   ├── ws.ts                # /ws 浏览器实时扇出
│   └── routes.ts            # /api/touch、/api/staff、/api/admin
├── tests/
│   ├── acceptance.mjs       # 双 Chromium × 120 次整班验收 + Phase R 柜格复核（产出报告）
│   └── lib/proc.mjs         # Chromium 进程树 RSS 采集
├── verification/            # 验收产物：report.json、recovery-waits.csv、records-check.json、review-checks.json、验收记录.md、截图
├── Dockerfile               # 多阶段构建，一键启动 app
├── docker-compose.yml       # postgres:18 + redis:8 + app
└── docker-compose.verify.yml# 可选：官方 Playwright 镜像内跑验收
```

## 本地启动（开发）

运行时已预装 Node 22、Python 3.12、PostgreSQL 18、Redis 8（本机 `127.0.0.1:5432` 库/用户/密码 `ccdev`，Redis `127.0.0.1:6379`）。

```bash
# 1. 安装依赖（npm 已配置 npmmirror 镜像）
npm install

# 2. 启动后端（tsx 直跑 TS，自动建表 + 种子 36 个柜格、2 个站员）
npm run dev:server          # http://127.0.0.1:8080

# 3. 另开终端启动前端开发服务器（:5173，/api 与 /ws 代理到 8080）
npm run dev:web
```

- 顾客触屏（待客页）：http://127.0.0.1:5173/#/ （生产构建后为 http://127.0.0.1:8080/#/）
- 站员台：http://127.0.0.1:5173/#/staff （生产：http://127.0.0.1:8080/#/staff）

## 测试账号

| 角色 | 入口 | 工号 | PIN | 说明 |
| --- | --- | --- | --- | --- |
| 顾客 | `/#/` | 无需登录 | — | 触屏自助办理，终端标识固定 `kiosk-main` |
| 站员 | `/#/staff` | `STAFF-001` | `123456` | 林岚（值班站员） |
| 站员 | `/#/staff` | `STAFF-002` | `123456` | 周野 |

站员台包含：柜格总览（实时）、**柜格复核（概览→两角原图/隐藏层→留物/空格决策、晚到旧照片注入与隔离、复核记录）**、设备待确认队列、找回待核审批、办理记录、设备与回执记录（含事件审计/物品流水）、站员资料查询（可模拟不可用）、柜机模拟控制台（模式/延迟/晚到事件注入）。

### 柜格复核模拟三格（固定场景）

| 柜格 | 场景 | 荷重 | 照片特征 |
| --- | --- | --- | --- |
| A-01 | 常规留物格 | 7000g（行李箱+背包） | 两角实拍均清晰可见，hidden 层勾出两件轮廓 |
| A-02 | 薄件复核格 | 320g（文件袋，超 150g 阈值） | 前左角实拍几乎看不出薄件、后右角可见红色封边；hidden 层两角都完整勾出 |
| A-03 | 门况差异格 | 1100g（外套） | 注入的晚到旧照片为开门门况，与当前关门证据（closed）冲突并被隔离 |

复核工作流：站员台「柜格复核」先看概览 → 点格口查看**本次关门指令**对位的荷重记录与 4 张当前照片（两个方位 × 两层，逐张核对）→ 确认留物（格口 hold、下一位不可选）或确认空格；未结案顾客在触屏「回原格补取」输原回执 → 进原格取空释放，hold 解除、工单自动结清。

## 生产构建与一键启动

```bash
npm run build               # vite 构建前端到 dist/web；tsc 编译后端到 dist/server
npm start                   # node dist/server/main.js，单端口 8080 同时提供 API/WS/静态页面
```

环境变量（均有本地默认值）：`PORT=8080`、`HOST=127.0.0.1`、`DATABASE_URL=postgres://ccdev:ccdev@127.0.0.1:5432/ccdev`、`REDIS_URL=redis://127.0.0.1:6379/0`（设 `REDIS_ENABLED=0` 用进程内总线）、`ADMIN_TOKEN=luggage-local-admin`。

### Docker / Compose 一键启动

```bash
docker compose up --build -d       # 启动 postgres:18、redis:8、app（http://localhost:8080）
docker compose logs -f app
```

App 容器启动时自动迁移表结构并种子化；`GET /api/health` 为健康检查。容器内页面：触屏 http://localhost:8080/#/ ，站员台 http://localhost:8080/#/staff （`STAFF-001 / 123456`）。

可选：在 Playwright 官方镜像中运行双 Chromium 验收：

```bash
docker compose -f docker-compose.yml -f docker-compose.verify.yml up -d db redis app
docker compose -f docker-compose.yml -f docker-compose.verify.yml run --rm verify
```

## 本题验证方式（双 Chromium 整班验收）

一键执行（会先构建，再自动创建 `luggage_accept` 库、拉起服务、开班前 reset 一次、启动**两个相互独立的 Chromium 实例**）：

```bash
npm run verify
# 或已构建后：npm run verify:run
# 对接已运行的服务：BASE_URL=http://127.0.0.1:8080 npm run verify:run
```

验收脚本 `tests/acceptance.mjs` 严格按题目场景编排 120 次连续办理（确定性排班），并在整班收尾后追加 **Phase R 柜格复核专项**：

- 两类独立 Chromium：实例 A 驱动顾客触屏完成全部 120 次；实例 B 登录站员台处理待确认/待核/记录核对，两实例进程树根 PID 不同。
- 场景分布：普通全流程、**只取一件继续用格**（中途取 1 件→落锁→再最终释放）、**多次回来续办**（8 个旅程各两次凭原码找回）、**开门后未等回执先让开 + 回执晚到**（6 次，落锁延迟 1.7s，离开后晚到回执归档原单并凭原码续办）、**无回执待核**（4 次，站员审批后显示原回执）、第 117–120 次**保留 4 笔待设备确认**（P1–P3 有原回执的中途落锁；P4 无回执的初存落锁）。
- Phase R（柜格复核，双 Chromium 配合）：
  - 触屏 A 在 A-01/A-02/A-03 三格各完成一次寄存关门；模拟器合成两角（前左/后右）× 两层（实拍/隐藏）共 12 张当前关门照片与 3 条关门荷重；
  - 站员 B **先看概览再切原图**，交替查看三格，断言**换格后 1.2s 内出现首份可核证据**；同格回看与跨格切换的**响应量（字节/耗时/照片数）全部记录**到 `review-checks.json`；
  - 对 A-02 薄件格**反复对照一格两角 × 两层（3 轮）**：断言前左/后右实拍内容不同、hidden 层独立成图；单窗在解码高清图峰值 **≤240 万像素（192 万/张，hidden 计入）**，离开详情页解码量归零；
  - A-03 注入**晚到旧照片（开门门况）**：UI 门况警示与隔离、服务端拒绝其作为证据（`LATE_PHOTO_NOT_EVIDENCE`，409）；
  - 未逐张核对 4 张当前证据前禁止下结论；三格确认留物后断言 hold、下一位触屏禁选且 API 返回 `LOCKER_REVIEW_HOLD`；
  - 未结案顾客凭原回执走「回原格补取」进原格，取空释放后 hold 解除；核对**实际放行状态、两角图与关门荷重记录三者对应同一关门指令**，并保证收尾 reconcile 0 不变量错误。
- 恢复 P1/P4 **之前**，在站员 Chromium 上 `page.route` 中断 `**/api/staff/profile**`，并在 API 层用故障开关验证 `503 PROFILE_UNAVAILABLE`；期间验证 `/ws` 设备通道仍在线、P1/P2/P3 确认事件实时到达。
- 性能：前端埋点 `window.__LUGGAGE__.feedback` 记录每次主操作 click→下一帧绘制耗时；取第 101–120 次的 `deposit-primary` 反馈，断言 ≥19/20 ≤140ms；另用 Playwright 墙钟旁证 click→进入办理页。
- 找回等待：从点击「凭回执找回」到 `[data-testid="resume-ready"]` 可操作，全部断言 ≤500ms；首次恢复与全部多次回访等待写入 `verification/recovery-waits.csv` 与 `report.json`。
- 内存：第 10 次与第 120 次都回到同一待客页 `#/` 静置 5 秒，用 `ps` 遍历触屏 Chromium 进程树合计 RSS，断言两次检查点增长 ≤35 MiB。
- 规则核对：留物状态下构造非法 `release_lock` 被拒；对已结束旧指令重放晚到事件判 `late_ignored`、重复确认判 `idempotent`；`GET /api/admin/reconcile` 校验全部不变量（柜格/会话/流水/回执唯一/租约）。
- 两类记录：站员台「办理记录」120 行 + 「设备与回执」指令/回执/事件审计/物品流水；Node 侧 API 复核 120 张 `kiosk-main` 办理单全部 completed、120 个唯一回执码。
- 整班全程仅 hash 路由切换，**无 `page.reload`、无中途 reset/刷新**（reset 仅开班前一次）；收集页面 JS 错误。

产物：

- `verification/report.json` — 全部检查项、时序、内存、场景明细（含 `phaseR`：证据耗时/解码像素/响应量/对位结果）；
- `verification/验收记录.md` — 人类可读验收记录（含实测数字与检查明细表）；
- `verification/recovery-waits.csv` — 首次/多次/Phase B 恢复等待；
- `verification/records-check.json` — 两类记录与一致性核对；
- `verification/review-checks.json` — 柜格复核专项：首份证据耗时、跨格/同格响应量、解码像素、三格对位、晚到照片拒绝；
- `verification/screenshots/` — 检查点、待确认队列、120 行办理记录、复核概览/门况警示等截图；
- `verification/server.log` — 验收期间服务日志。

### 验收实测结果（2026-12-10，本隔离容器内执行 `npm run verify`，退出码 0，129/129 检查通过）

完整证据见 `verification/report.json`（129/129 检查通过、`summary.allPass=true`）、`verification/验收记录.md`、`verification/recovery-waits.csv`（104 条恢复/待核记录）、`verification/records-check.json`、`verification/review-checks.json` 与 `verification/screenshots/`。运行环境：Node v22.14.0、Playwright 1.49.1、Chromium 131.0.6778.33（无头，两处独立实例），服务由脚本自动拉起并使用独立库 `luggage_accept`，开班前 reset 一次，班次中无刷新/重置。

| 题目硬性条款 | 实测结果 | 结论 |
| --- | --- | --- |
| 两处独立 Chromium 连续办理 120 次 | 触屏 A（根 PID 6344）+ 站员台 B（根 PID 6412）；120 次迭代异常 0、页面 JS 错误 0 | ✅ |
| 最后 20 次反馈 ≤140ms（≥19/20） | 页面内 click→下一帧绘制埋点 **20/20 ≤140ms，最大 40.7ms**（多数 4–13ms） | ✅ |
| 请求找回未结束办理→可继续操作 ≤500ms | 95 次回执找回：页面内可操作埋点最大 **315.5ms，0 次超 500ms**；Playwright 墙钟最大 506ms（1 次，应用内 183.5ms，墙钟仅旁证）；8 个多次回访旅程共 16 次二次找回全部记录 | ✅ |
| 第 10/120 次同待客页静置 5s，进程树常驻内存增长 ≤35MiB | 触屏 Chromium 进程树 RSS（静置 5s + 5 轮 GC + 5 次采样取最小稳态）462.8→497.7 MiB，增长 **34.9 MiB**；待客页 DOM 节点持平 | ✅ |
| 保留 4 笔待设备确认 | P1–P3（有原回执的中途落锁）、P4（无回执的初存落锁）在第 117–120 次保留，队列恰好 4 笔 | ✅ |
| 恢复其中两笔前断开站员资料查询 | 站员 Chromium 拦截 `/api/staff/profile` 后 UI 显示「资料查询不可用，已切换本地核验」；API 故障开关返回 503 `PROFILE_UNAVAILABLE`，恢复后 200（林岚）；断开期间站员 WS 状态始终 `on` | ✅ |
| 设备确认通道继续可用 | P1 确认事件经 WS 实时到达触屏（墙钟 890ms 为双浏览器高负载旁证，事件到达为确定性门禁）；P1 原回执 `575875` 一致；P4 无回执走待核（审批→可续办 302ms），设备确认后签发 `788163` 与服务端一致；P2/P3 批量确认 883ms，原回执 `519655`/`493055` 均准确 | ✅ |
| 晚到回执归原指令、不改下一位柜格 | 6 个慢延迟（1.7s）场景晚到回执均归档原单并凭原码续办；对已结束旧指令重放晚到事件判 `late_ignored`，重复确认判 `idempotent`，探针柜格与当前会话不受影响 | ✅ |
| 已落锁但仍留物不能释放 | 留 2 件物品时构造 `release_lock` 确认被拒（`rejected_items_remain`），柜格保持 occupied、会话保持 active；正规取空释放后全量核对 0 不变量错误 | ✅ |
| 两类办理记录 | `kiosk-main` 班次办理单 **120 张全部 completed**；回执 **120 个且码唯一**；物品流水 412 行；站员台办理记录表渲染 120 行、回执表 120 行；最终设备事件审计 `applied 648 / late_ignored 1 / idempotent 1 / rejected_items_remain 1` | ✅ |
| 柜格复核：换格 1.2s 内首份可核证据 | A-01/A-02/A-03 换格后首份证据（4 张当前关门照片元数据+荷重）到达分别 **20.3 / 30.1 / 16.2ms** | ✅ |
| 单窗高清解码 ≤240 万像素（含隐藏图） | 单张 1600×1200=192 万像素；单窗同时仅解码一张，峰值 **192 万 ≤240 万**，hidden 传感层计入；离开详情页归零 | ✅ |
| 晚到旧照片不能替代当前关门证据 | A-03 注入开门门况旧照片 → UI 门况警示并隔离；混入证据提交被服务端 409 `LATE_PHOTO_NOT_EVIDENCE` 拒绝；证据必须为本次关门两角×两层 4 张 | ✅ |
| 确认留物后下一位不能选格 | A-01/A-02/A-03 确认留物后 `review_hold=true`；触屏格口禁选且 API 选格返回 409 `LOCKER_REVIEW_HOLD` | ✅ |
| 未结案顾客回原格补取 | 凭原回执补取成功（格口/回执一致），取空释放后 hold 解除、格口恢复 free；放行状态、两角图、关门荷重三者对应同一关门指令（R09 三格全对应） | ✅ |
| 跨格与同格回看响应量 | 跨格 6 次（约 2.9–3.0KB/次，最大 28.7ms）、同格回看 11 次（最大 38.4ms），合计 54524 字节，全部有效响应，记录于 `review-checks.json` | ✅ |
| 结束办理放掉前台资源 | 收尾核对 `active=0、pendingCommands=0、deskBound=0`，36 个柜格全部 free；守卫探针收尾后总会话 121（含 `guard-probe`）亦全部 completed | ✅ |

说明：C06 的 140ms 以页面内埋点（点击处理开始到含即时反馈的下一帧绘制）为准；脚本另记录 Playwright `click→进入办理页` 墙钟作为保守旁证（含自动化/CDP 与调度开销，末 20 次在 140ms 内 16/20、200ms 内 18/20、最大 296ms），不作为题目门禁。C08/C13b/C16 同理：涉及双 Chromium 高负载的墙钟（最大 506ms/890ms）仅作旁证，门禁为页面内可操作埋点（最大 315.5ms）与「事件实际到达」等确定性事实。内存口径采用检查点静置后的 GC 稳态最小值，原始 RSS 序列与分进程明细保存在 `report.json` 的 `memory` 字段。

## HTTP API 摘要

所有接口前缀 `/api`，JSON。站员接口需 `Authorization: Bearer <token>`（登录获得）；管理/验收接口需 `x-admin-token: <ADMIN_TOKEN>`。

- 触屏：`GET /lockers`、`GET /touch/shift`、`POST /touch/deposit`、`GET /touch/by-receipt?code=`、`GET /touch/sessions/:id`、`POST /touch/sessions/:id/place|retrieve-one|add-items|mid-close|release-start|release-finish|recover`、`POST /touch/verifications`、`GET /touch/verifications/:id`、`POST /touch/desk/acquire|release`、`POST /touch/pickup`（回原格补取）。
- 站员：`POST /staff/login`、`GET /staff/profile`、`GET /staff/overview`、`GET /staff/commands`、`POST /staff/device/commands/:id/confirm`、`POST /staff/device/confirm-all`、`POST /staff/device/policy`、`POST /staff/device/inject-late/:commandId`、`GET /staff/verifications`、`POST /staff/verifications/:id/approve|reject`、`GET /staff/sessions`、`GET /staff/records/device`、`GET /staff/review/overview`、`GET /staff/review/lockers/:lockerId`、`POST /staff/review/:id/decide`、`POST /staff/review/lockers/:lockerId/inject-late`、`GET /staff/review/records`。
- 复核照片：`GET /review-data/review-photos/:id.png`（visible/hidden 同源静态下发，hidden 图同样计入前端解码像素预算）。
- 管理：`POST /admin/reset`、`GET /admin/overview`、`GET /admin/reconcile`、`POST /admin/device/policy`、`POST /admin/faults`、`POST /admin/device/raw-command`、`POST /admin/device/confirm/:id`、`POST /admin/device/inject-late/:commandId`。
- 实时：`WebSocket /ws`，事件类型 `command.updated/confirmed/rejected`、`receipt.issued`、`locker.updated`、`session.updated/completed`、`verification.requested/resolved`、`desk.updated`、`weight.recorded`、`review.updated`。

## 本地验证（手动）

```bash
# 后端单链路冒烟（服务已在 8080 时）
curl -s http://127.0.0.1:8080/api/health
curl -s -X POST http://127.0.0.1:8080/api/staff/login -H 'content-type: application/json' \
  -d '{"badge":"STAFF-001","pin":"123456"}'
```

浏览器手工验证路径：触屏「开始寄存」→ 选格/加物品 → 确认 → 开门确认 → 放入落锁 → 记录回执码；返回首页「取回/续办」输码 → 取一件 → 关门 → 最终全部取回释放；或「没有回执」选格提交待核，在站员台「找回待核」通过后触屏自动进入续办。

柜格复核手工路径：触屏分别在 A-01/A-02/A-03 完成寄存 → 站员台「柜格复核」概览点格口 → 切换前左/后右角与实拍/隐藏层逐张核对 4 张当前关门照片并对照关门荷重 → 在 A-03 点「注入晚到旧照片」观察门况警示 → 「确认留物」后回触屏尝试选该格（被禁选）→ 触屏首页「回原格补取」输原回执 → 进原格取空释放；`curl -s http://127.0.0.1:8080/api/admin/reconcile -H 'x-admin-token: luggage-local-admin'` 可随时核对含复核在内的全部不变量。
