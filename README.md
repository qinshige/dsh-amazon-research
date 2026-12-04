# dsh-amazon-research

## v0.10.0：卖家精灵 MCP 迁移到 v2（v1 于 2026-12-08 下线）

v2 不是「只换 URL」：工具集从 49 个重构成 32 个，类目链路的工具名、参数与返回结构全部变了。插件已整体切到 `https://mcp.sellersprite.com/v2/mcp`。

| 关注点 | v1（已下线） | v2（现在） |
| --- | --- | --- |
| 节点解析 | `product_node` | `category_search`（`categoryId` 必须是完整路径） |
| 类目大盘 | `market_research`（细分市场列表） | `category_report_detail`（单类目扁平对象） |
| 分布 | 6 个 `market_*_distribution` | `category_trend` 一次传 9 个 `metrics`（价格带/评分/评分数/上架时间/卖家类型/卖家国别/A+/行业销量/上架趋势） |
| 品牌榜 | `market_brand_concentration` | `category_top_list(dimension:'brand')`，份额用 `revenueShare` |
| 退货率 | `market_research.returnRatio` | `category_demand_report.ratioComparison.returnRatio`（**365 天**口径，不再是 30 天） |
| 头部商品 | `product_research` | `asin_list` + `bestSellingVariant:true`（每个父体一条代表） |
| 调用次数 | 9~11 次 | **6 次**（显式给 `nodeIdPath` 时 5 次）；实测一次完整跑计费 3~4 units，以返回 `billing.chargedUnits` 为准 |

新增能力（都已在 v2 工具箱里，可用 `mcp_call`）：`asin_review_list` 差评挖掘、`keyword_batch_info` 关键词量/CPC、`asin_sales_trend` 销量趋势、`ads_insights_lookup` 广告洞察、`quota_remaining` 免费查额度、`external_*` 免费发现目录外能力。v2 **没有**商标/专利检索，FTO 仍走 `research_page` 或外部检索。

修复的数据口径问题：

1. **变体重复计销量**：`asin_list` 同一父体多行共享父体销量，未加 `bestSellingVariant` 时 Top3 商品集中度虚高（实测 16.24% → 12.31%）。现在强制按父体去重，并在 `warnings` 标注「父体代表变体口径」。
2. **品牌份额分母**：品牌榜只到 Top10，报告列名改为「Top10 内份额」，不再假装是类目全量；HHI 标 `estimated`。
3. **分布样本口径**：`category_trend` 是 TopN=100 样本，报告第五节新增「分布口径：TopN=100 样本分桶」。
4. **退货率口径**：来源改成选品指南针 365 天，报告与 warning 都写明「非 30 天」，避免与月销数据混比。
5. **月份回退**：指定 `month` 未归档时自动回退 `LAST_30_DAYS` 并留 warning，不静默换月。

## v0.9.0：沙特可到 Amazon.sa 找品（销售仍在 Trendyol.sa）

沙特站新增找品通道 `research_saudi_discovery`：在 **沙特亚马逊（amazon.sa）** 前台找品，但销售平台仍然只有 **Trendyol.sa**。Amazon.sa 只做需求交叉验证，不产生候选、不参与利润、退货或评分。

| 关注点 | 规则 |
| --- | --- |
| 销售平台 | 固定 `trendyol-sa`；候选 `pool.url` 必须是 Trendyol.sa 商品链接 |
| 找品来源 | `amazon.sa` 前台；`research_saudi_discovery` 的 `plan / collect / prepare` |
| 需求门槛 | 4 项至少 2 项通过，**且至少 1 项必须来自 Trendyol.sa**；Amazon.sa 只能交叉验证 |
| 证据结构 | `candidate.demand.observations[]` + 信号用 `observationIds` 引用；引擎自行判定，不接受直接给 `passed` |
| 待匹配池 | Amazon.sa 找到但 Trendyol.sa 无对应商品 → 只进「找品待匹配池」，不进候选池 |
| 1688 | 逻辑不变：`research_saudi_source` 的 SKU/数量档/报价/计费重/额外费用校验原样保留 |
| 美国站 | 完全不动：92 分模型、FBA、`research_unit_cost`、MCP 采集、`{platform:'amazon',marketplace:'SA'}` 仍被拒绝 |

```json
{"action":"plan","platform":"amazon-sa","marketplace":"SA"}
{"action":"collect","platform":"amazon-sa","marketplace":"SA","mode":"search","keyword":"cup holder","pages":1}
{"action":"prepare","platform":"amazon-sa","marketplace":"SA","observations":[...]}
```

`collect` 会真实打开网页：调用前需说明最多 `pages`（1–3）个页面请求；遇验证码、登录、限流、拒绝访问立即停止，不换标签、不重试。抓不到就写「未取到」，不估算价格、不换算销量。

## v0.8.0：支持 Windows / Linux（CDP 驱动），macOS 保持全功能

浏览器层按平台分流：**插件自己从不启动 Chrome**，只驱动你已经开着的浏览器或连接你开的调试端口。

| 平台 | 可用驱动 | 说明 |
| --- | --- | --- |
| macOS | CDP 或 AppleScript | `auto` 先探测 CDP，不可用回落 AppleScript（需「View → Developer → Allow JavaScript from Apple Events」） |
| Windows 10/11 | 仅 CDP | 必须用 `--remote-debugging-port` 启动 Chrome；未开端口时 `research_page` 报 `CDP_REQUIRED` 并给出完整启动命令，不会误报「osascript 不存在」 |
| Linux | 仅 CDP | 同上 |

Windows 启动示例（自己执行，插件不代跑）：

```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="%LOCALAPPDATA%\dsh-chrome"
```

平台差异只影响浏览器层，选品计算、Sellersprite/Trendyol 数据入口、报告与 xlsx 落盘在三个平台一致。实时画面（`record:true`）在 macOS 默认截 Chrome 窗口，在 CDP 下改用 `Page.captureScreenshot`（跨平台、不再需要「屏幕录制」权限，面板仍读 `live/frame.jpg`，服务端自动回退到 `live/frame.png`）。

## v0.7.0：内建 dsh-browser 风格能力（安全快照 + 固定后端句柄 + CDP）

`research_page` 在插件内部提供浏览器读取与受控交互；不安装、不调用外部 Lum1104 插件或 Chrome 扩展。Amazon 非沙特与 Trendyol.sa 的业务规则保持不变，高层采集器仍优先使用确定性选择器。

| 能力 | 说明 |
| --- | --- |
| `snapshot` | 有界文本快照：标题/URL/正文 + **编号控件清单**（如 `[e12] button "加载更多"`）。password/OTP/PIN/CVV/token 等值与可访问名称均脱敏；误入正文的 CSS/JS 代码块（如 `#root{…}`）会被剔除；`delta=true` 同时返回正文增删分块 |
| 稳定 `ref` | 页面私有 `WeakMap` 注册表保存编号，不写 `data-dsh-ref`、不污染 DOM；支持 open Shadow DOM 与同源 iframe。CDP 还能只读补采跨域 iframe，编号形如 `f1:e2`，跨域 ref 默认禁止自动点击 |
| 固定后端句柄 | 标签页 ID 为 `apple:<id>` / `cdp:<id>`，句柄创建后固定驱动，避免 `auto` 状态变化把操作发送到错误后端；强制 CDP 不可达时立即报 `CDP_UNREACHABLE` |
| 原生交互 | CDP 真实鼠标/键盘输入；回退到页面脚本时返回 `degradedFrom` / `fallbackReason`。`requireNative=true` 可禁止回退，点击只触发一次激活 |
| 页面等待 | 支持 `waitForSelector`、`waitForUrl`、`waitUntil=dom-settled`，避免仅靠固定 sleep 判断页面完成 |
| 风险守卫 | 快照识别 CAPTCHA、登录墙、限流、拒绝访问与付费墙；写操作命中后停止，不绕过风控 |
| 截图 | 仅 CDP；只允许写入插件数据目录的 `screenshots/*.png`，拒绝路径穿越、非 PNG 和覆盖现有文件 |
| 证据 | 快照返回 URL、标题、时间、后端、方法、置信度与页面风险；Trendyol/1688 结构化结果增加 `pageContract` 与字段级 `fieldEvidence`，证据索引不会冒充截图 |
| 驱动自检 | `action=backend` 返回驱动、端口、可用性、错误与句柄格式；插件卸载或端口变化会关闭连接池 |

### 两种驱动

- **CDP（推荐增强）**：Chrome 带 `--remote-debugging-port=9222` 启动时自动启用。支持真实输入、截图和跨域 iframe 只读补采，且不需要 Chrome 的「View → Developer → Allow JavaScript from Apple Events」。配置：`{"browser":{"driver":"cdp","cdpPort":9222}}`。
- **AppleScript（已登录浏览器兜底）**：默认 `auto` 在调试端口不可用时回落；页面内交互会明确标注方法，不支持截图。若配置强制 `cdp`，不会静默回落。

> **Chrome 136+ 限制**：官方 Chrome 会忽略默认用户目录的 `--remote-debugging-port`（安全策略）。启用 CDP 必须同时指定独立 `--user-data-dir`（新目录通常需要重新登录），或使用 Chrome for Testing。端口只监听本机；插件不会改 UA，也不会绕过验证码、登录、限流或付费墙。

### 浏览器回归测试

- 常规：`node --test test/*.test.mjs`（真实浏览器用例默认跳过）。
- 真实 Chrome/CDP：`DSH_BROWSER_INTEGRATION=1 node --test test/browser-integration.test.mjs`。测试启动本地 fixture HTTP 服务和临时 Chrome profile，验证快照、Shadow DOM、同源/跨域 frame、单次点击、原生输入与安全截图，结束后清理全部临时资源。


## v0.5.2：沙特候选 → 1688同产品寻源 → 核价回填 → 沙特利润

新增独立工具 `research_saudi_source`，不复用Amazon FBA利润模型、不修改美国功能：

1. `plan` 免费返回完整选定SKU/采购数量/报价/计费重/额外费用模板。
2. `collect` 用1688中文关键词搜索并读详情；默认上限1个搜索页+3个详情页。调用前必须说明会占网页查询次数，验证码/登录/限流立即停止，不换标签绕行。页面资源加载请求另计。
3. 人工确认同款与BB/LD路线、所选SKU、销售单位、MOQ和采购数量档位、供应商报价日期及真实计费重证据。搜索卡片价、区间价、最低净重不直接进测算。
4. `prepare` 校验并回填candidate，返回按前置关卡执行的沙特评估；不得自动批准身份或合规。国内运费/包装按每销售单位CNY、来源日期和包含关系单列，缺失不补0。
5. 将返回candidate交沙特 `research_product_select(action=screen)` 生成标准报告；新增工作簿“1688寻源追溯”，保留原始offer/selection及SHA-256输入追溯。

**迁移：** 旧沙特候选重跑须补齐寻源证据，缺失或成本与报价不一致暂停在sourcing，不使用旧成本绕过。原历史报告不重写。固定贡献利润公式不改，额外费用独立披露、未在固定公式中扣除，不能称完整净利润；ready不等于可以囤货，仍须样品/测试。工具不下单。

## v0.5.1：美国 Amazon 保留；仅沙特站限定 Trendyol.sa

**“仅 Trendyol.sa”指的是沙特市场的销售平台。** 美国站 Amazon US 的原类目研究、单品筛选、成本测算、技能、密钥设置与历史记录均保留；原有 Amazon 非沙特站点继续保留。沙特市场销售平台只有 **Trendyol.sa / SA / SAR / trendyol-web**；从 v0.9.0 起可以用 `research_saudi_discovery` 在沙特亚马逊（amazon.sa）找品，但 Amazon.sa 不是销售平台、不产生候选、不参与利润与评分。Temu、AliExpress 仍不参与。工具调用建议明确 `platform` 与 `marketplace`，不混用市场模型。

- `research_provider_status`：保留 Amazon 数据源及 Trendyol 浏览器状态检查；Trendyol 无需密钥。
- `research_category_select(platform=amazon, marketplace=US)`：原美国类目研究及92分口径；`platform=trendyol, marketplace=SA`：仅沙特关键词需求池，旧92分代理不用于定品。
- `research_product_select`：美国分支保留原 plan/screen/collect 与 ASIN 数据模板；沙特分支 plan 返回严格嵌套模板，screen 接受 candidates，按需求→路线→身份→合规→物流→经济→退货→质量→100分→样品→测试→扩货执行。未知暂停，不跳步，不伪造证据。
- `research_unit_cost`：恢复原 Amazon 供应链/FBA 测算，不套用到沙特。`mcp_call`：恢复 Amazon 数据能力，不用于沙特研究。
- `research_runs` / `research_page`：保留原历史产物/页面核验能力。
- 沙特多平台 `research_market_macro` 不注册。

### 以下利润和输出规则只适用于 Trendyol.sa

固定贡献利润：`售价SAR/1.15 - 售价SAR*0.22 - ((采购CNY+计费重kg*68)/1.8+10+5)`。利润≤0或利润率<10%淘汰/谈价，标准件暂估退回15SAR，未知仓库费用不置0。BB评分30/30/15/15/10，仅接受有依据人工分；LD独立页面、独立机会池、不共用排名。样品和实际小批量数据不可能由工具自动替代。

输出：`最终对标品.md`、`淘汰候选.md`、`利润测算.xlsx`、`evidence/`索引、原始输入及SHA-256。三档场景必须提供真实输入，缺失写待确认；工作簿为计算结果快照，手改不自动重算。证据索引不代表已取得截图。

依据用户指定工作流正文实现；其引用的`references/output-templates.md`读取被拒绝，尚未核对该附件。包内沙特技能为标明来源的执行摘要，不冒充原文副本。

---

## 以下为原 Amazon 能力与版本历史（平台范围以 v0.5.1 说明为准）

**历史 DeepSeek Harness 插件 · 多平台选品研究（Amazon + Trendyol P0/P1）**

把「这个美国站类目能不能进」从经验判断变成可复核的数据结论：类目节点解析 → 市场大盘与分布数据 → 五维评分 → 全成本净利测算 → 中文选品报告 → 侧栏面板查看。

```
卖家精灵（MCP / 网页登录态）        1688（详情页验证）
        ↓                                  ↓
   类目大盘 · 分布 · Top 商品         采购价 · 起批量 · 件重
        └──────────────┬───────────────────┘
                       ↓
          五维评分（92 分制归一化）+ 全成本净利率
                       ↓
        report.md · scores.json · dashboard.html · tables/*.csv
```

---

## v0.4.9：用户费用口径 + 海空运报价

- 单品筛选（screen / collect 后筛选）和 1688 成本测算默认：**广告 10%、退货损耗 5%、佣金 6%、其它费用 0**。这是用户假设，非平台官方费率。行内明确费用优先于口径档。
- `costProfile` 可覆盖费率，比率用小数（如 0.10）。
- `freightMode: "sea" | "air"` 选择海运/空运；`freightPerKgCNY` 手动报价优先，否则用 `freightApiUrl`。缺失/失败不套估价、不补零；需有件重或逐件头程报价才算净利。
- 接口协议 **CNY/kg**，示例：`{"rates":{"sea":20,"air":50},"currency":"CNY","unit":"kg","quotedAt":"2026-11-17","validUntil":"2026-11-18"}`。数字仅为协议示例，不是当前报价。不支持直接套用每立方米报价；线路、体积重、最低计费重与附加费需向报价方确认。
- 没有内置通用货代服务，需提供适用线路接口或确认后的报价；报告区分报价日期、抓取时间、来源，缺日期显示未取到。
- 汇率取接口最新公布值，最多缓存30分钟；尊重手动汇率。失败保持6.7/6.6回退并标注default，不冒充实时。
- FBA/履约成本仍独立列示，不包含在其它费用0内；这是指定成本项下的利润测算，不等于完整财务利润。低层旧模型保留显式估算兼容路径，工具入口使用上述缺数保护。
- 宿主模块修改需重新加载插件或重启当前DSH。本次未改前端资源，不需另起Web服务。

## v0.4.8：汇率默认走实时

用户口径「汇率可以按照实时的计算」，所以**实时汇率成为默认**：

- 每次体检启动时取一次实时汇率（`open.er-api.com` → `frankfurter.app` 依次兜底），实测取到 **6.6793**；
- 进程内缓存 **30 分钟**：228 个候选共用一次请求，不会把接口打挂（实测首取 3.3s，命中缓存 0ms）；
- 手动传 `costFx` / `settleFx` → **直接用手动值且不再发网络请求**，来源标 manual；
- 实时取不到 → 回落默认值（成本 6.7 / 结算 6.6），来源标 default，**不报错、不中断体检**；
- 报告头部写明两个汇率**及其来源**（实时/手动/默认）与取数时间，`provenance.json` 同步记录。

## v0.4.7：双汇率（成本 6.7 / 结算 6.6）+ 人民币利润

用户口径：**成本按 6.7 折算，结算（利润）按 6.6**。两者不同会导致系统性偏差：
成本项按高汇率折美元会**低估**成本，美元收入按低汇率折人民币会**低估**回款 —— 两头都往不利方向偏。

新增 `host/fx.js`：

| 概念 | 默认 | 用途 |
| --- | --- | --- |
| 成本汇率 costFx | **6.7** | 把人民币成本（1688 采购价、头程 ¥/kg）折成美元 |
| 结算汇率 settleFx | **6.6** | 把美元收入与利润折成人民币结算 |

- 计算仍以**美元**为基准做成本/收入相减（净利率口径不变），只是在输出层多给人民币金额：
  `netProfitCNY` / `totalCostCNY` / `priceCNY_settle`；
- 净利率**不受结算汇率影响**（收入与成本同在美元口径），但人民币利润额会随结算汇率变；
- 采购价上限倒推（`maxPurchaseCNYForNetMargin`）按**成本汇率**折算 —— 采购是人民币成本，与结算汇率无关；
- 工具参数：`costFx` / `settleFx` / `liveFx`（取实时汇率，取不到自动回落默认值并在报告标注来源）；
- 实时汇率走 `open.er-api.com` 与 `frankfurter.app`，实测取到 6.6793；取不到**不报错**，回落默认值；
- 报告新增列：渠道对照「单件净利¥ / 单件总成本¥」、优先候选与全部候选「单件净利¥」、
  净利率输入「总成本¥ / 净利¥」。

## v0.4.6：报告默认「只看数据」

用户明确要求「我只需要看数据，不需要那些没必要的废话解释」，所以默认版式改成**数据版**：

- 只保留表与数字：决策单 / 安全边际 / 首批 / 分档 / 分段利润 / 渠道对照 / 优先候选 /
  数据可信度 / 类目级风险 / 一票否决（含依据链）/ 全部候选 / 净利率计算输入 / 待复核；
- 去掉的是**解释性文字**（四途径路线、九策略步骤、教练层、术语表、读法、免责声明），**不省略任何数字**；
- 实测同一批 228 个候选：report.md 从 **360,586 字节降到 161,048 字节（−55%）**，表格行占 85%+；
- 想看完整版传 `reportStyle: "full"`，老版式原样保留。

## v0.4.5：页面操作层（自己点击 / 滚动 / 拖滚动条 / 输入 / 读表）

新增 `host/web/page-actions.js` + 模型工具 `research_page`，让插件能像人一样操作你已经登录的 Chrome 页面：

| action | 做什么 | 实测 |
| --- | --- | --- |
| `tabs` | 列出标签页（id + URL） | 18 个标签页 |
| `state` | 页面概况：URL / 标题 / 滚动高度 / 可视高度 / 链接数 / 表格行数 | — |
| `click` | 按 **CSS 选择器 / 可见文字 / XPath** 点击；自动上升到最近的 `a`/`button`；派发 pointerdown → mousedown → pointerup → mouseup → click 完整序列 | 点 example.com 的 `<a>` → 跳到 iana.org |
| `type` | 原生 value setter 写值 + input/change 事件（React 受控组件可识别），可选回车提交 | 百度搜索框写「手套夹 1688」+回车 → 结果页 |
| `press` | 按键（Enter / Escape / ArrowDown…） | — |
| `scroll` | 滚到指定位置或按像素步进（元素或整页） | 1688 搜索页 0 → 3768（到底） |
| `drag` | 拖滚动条：先派发指针拖拽，没动就退回分步滚动，`method` 字段如实说明用的哪种 | bilibili 1038px 到底 |
| `read` | 读可见文本或表格行（`rows:true`） | 1688 搜索页读到「手套夹 / 不锈钢」 |
| `wait` | 等元素出现 | — |
| `scrollAll` | 反复滚到底直到高度不再增长，返回 `stable`（拿不到全部就返回 false，不谎报） | bilibili 滚动加载 2046 → 17341 |

**为什么需要**：卖家精灵扩展面板是 vxe-table 虚拟滚动（只渲染视口行、付费列懒加载）、网页版要选筛选和翻页、1688 要滚到才加载下一屏。只会「开页面 + 读一次 DOM」的采集器永远只能拿到首屏。

**边界（写在代码里）**：只操作已登录页面，不绕过验证码 / 登录 / 付费墙；`read` 命中「验证码 / 人机验证 / captcha / access denied」会在返回值里带 `warning`，交给人工处理。

顺带修好一个真 bug：`focusTab` 调用的 AppleScript `focus` 动词**根本不存在**，此前是静默空操作（扩展面板需要前台标签页才渲染）。

## v0.4.2：数据可信度体系（全量采集 + 采价校验 + 分段利润 + 依据链）

针对「分析结果必须准确、数据必须找齐、不要一上来就否决」的要求，新增四道机制：

**1. 采价校验器 `host/selection/verify.js`** — 任何 1688 报价进利润测算前必须过三道闸：
- 同一性：1688 标题必须命中该 Amazon 品的品类词，且不得命中排除词
  （实测事故：关键词「手套夹 20个装」搜到「5-10人装扎染材料包…一次性手套(50双)」，含「手套」被误匹配）；
- 件数一致：Amazon 件数 与 1688 规格件数一致，否则按「单件价 × 件数」折算
  （实测事故：¥1.70/个 当成 20 个装整包价 → 采购成本低估 20 倍，净利率 13.8% 虚报成 48.4%）；
- 重量一致：Amazon 包装重 ÷ 件数 ≈ 1688 单重（±50%），两边独立数据交叉验证。

通过后给出置信度 high / medium / low；low 及以下**不参与利润测算**，报告显示「未通过校验」。

**2. 全量采集 `host/selection/collect-full.js` + `detail-enrich.js`** — 多关键词 × 多页 Amazon 搜索 + 逐个详情页补齐
（件数、包装尺寸重量、品牌、上架日期、BSR、卖家、变体选项）。目标 Top 50–100+，不再只看前几个。
复用同一个标签页循环导航（每页开新标签会把 Chrome 堆到上百个）。

**3. 分段利润 `host/selection/segments.js`** — 回答「第 50–100 名还有没有利润」：
按销量切四段（头部 1–10 / 腰部 11–30 / 中长尾 31–50 / 长尾 51–100），
每段给平均售价、评论数、变体数、平均与中位净利率、正利润占比、以及**能不能做 + 为什么**。
头部集中度高往往说明**头部很贵**（评论壁垒高），机会常在腰部与长尾。

**4. 否决依据链 `host/selection/evidence.js`** — 每条否决给出：依据数值、阈值、数据来源、可信度；
报告新增「数据可信度总览」（高/中/低各多少个、缺什么）。

**5. 画像适配分级** — 画像不适配区分「硬性冲突」（认证、大件）与「可换切入点」（售价带、变体、季节、利润），
后者给可操作建议而不是一句「不做」。
## v0.4.1：实时画面（不产出视频文件）

- 按你的要求改成**只做实时预览**：插件运行期间实时显示 Chrome 窗口面板，**不落帧序列、不调 ffmpeg、不产出 mp4**。
- 只保留最新一张 `live/frame.jpg`（覆盖写，sips 压到 1100px 宽，约 130KB），磁盘占用恒定。
- 默认刷新 2 fps（`recordFps` 可调）；录屏权限不足时自动退化为「只有事件流」，不中断取数。
- 面板「实时取数过程」卡片去掉视频链接，改显示已刷新帧数。

## v0.4.0：实时取数过程

- 新增 **实时取数过程**：插件驱动浏览器时，面板实时显示「当前在读哪个页面、读到第几步、抓到几行」，事件流写入 `live/snapshot.json` + `live/events.ndjson`，面板每 1.5 秒轮询。
- 新增 **实时画面**（默认关闭，需显式 `record: true`）：只截 **Chrome 窗口区域**（不截整屏），只保留最新一张 `live/frame.jpg`，**不产出视频文件**。
- 录屏失败（没给「屏幕录制」权限 / Chrome 不在前台）时**自动降级**为「只有事件流」，不中断取数。
- 新增 `host/live.js`（实时会话）与 `host/recorder.js`（区域实时截图）；`host/web/chrome.js`、卖家精灵网页链路、1688 采价都接入事件。
- 新增接口 `GET /amazon-research/api/live/session`；运行目录允许读 `live/*`。

```json
{ "action": "collect", "nodeIdPath": "...", "record": true, "recordFps": 2 }
```

> 隐私：实时画面只覆盖插件运行期间的前台 Chrome 窗口区域，不落视频、不留帧序列。

## v0.3.5：自动采集（action=collect）+ 修好卖家精灵网页解析

- **修好「查竞品」解析器**：卖家精灵页面改版后数据行从 22 列变成 17 列，旧代码硬编码 `tds.length !== 22` 把每一行都跳过 → **抓到 0 个父体**（这就是很多「未知」的根源）。现在改成表头驱动，页面再改列序也不会整页失配。
- **修好类目名与卖家结构**：显式传 nodeIdPath 时，类目名从类目报告页的「市场名称」面包屑取。
- **新增 `action=collect`**：走卖家精灵「查竞品」页抓该细分类目的 Top 商品，**自动生成采集表行**：ASIN、售价、月销、月销售额、评分数、评分、变体数、FBA 费、毛利率、上架时间、BSR（大类+子类）、商品重量（克）、包装尺寸（厘米）、卖家数、LQS，外加类目级的品牌集中度 / 新品占比（含窗口口径）/ 前十评价数 / 退货率。采集完可直接接 `action=screen` 出报告，不用再手工填 CSV。
- **新增 `host/selection/from-products.js`**：重量/尺寸单位换算（pounds/ounces/kg/inches → 克/厘米）与类目聚合。
- 新增 `host/selection/collect.js`：基于 Amazon 搜索页 + 卖家精灵扩展的关键词采集器（扩展不可用时明确报错，不返回空表）。

> **仍然最该先做的一件事**：卖家精灵 MCP 密钥当前返回 `401 secret_unauthorized`。
> 密钥修好后，插件可直接拿到 MCP v2 的类目大盘 + 9 类分布（价格带 / 评论数分桶 / 上架时间 / 卖家类型 / 卖家国别 / A+视频 / 行业销量）+ 品牌 TopN + 类目需求（退货率、搜索购买比、热门词搜索量）+ ABA + 关键词 + 评论，覆盖掉绝大多数「未知」，比任何网页抓取都稳。

## v0.3.4：渠道成本模型（同一品，换渠道结论相反）

- 新增 `host/sourcing/channels.js`：渠道模型表。
  - `amazon-fba`：佣金 15%、FBA 配送费按件重档、头程 ¥35/kg、广告 10%、退货 5%；
  - `amazon-fbm`：自发货，无平台配送费（买家运费与退货处理需自行承担）；
  - `tiktok-shop`：佣金 **6%**（TikTok Shop 美国站 2026-10 费率表）、**无 FBA 费**、跨境直发物流（默认 $2.20/件 + $8/kg 估算）、达人佣金/广告 12%、退货 8%。
- `research_product_select` 新增 `channel` 参数；平台佣金随渠道走（采集表里的类目佣金只用于 Amazon 渠道）。
- 卖家画像价格带按渠道切换（新手带：Amazon $15–35 / TK $8–25）。
- 报告新增「1.3 渠道对照」：同一个品在三个渠道的净利率并排，并标注各行口径警告。
- 修复：TK 渠道下首批资金漏算跨境运费（头程已并入履约成本）。

> **为什么必须有**：实测 Work Glove Holders 4 件装（售价 $5.49、56g）：
> Amazon FBA 的小号标准件配送费 $3.22 吃掉 **59% 收入** → 必亏（−5.2%）；
> TikTok Shop 佣金 6%、无 FBA 费 → **+25.7%**。同一个品，换渠道结论完全相反。
> 只按一个渠道判生死，会对做 TK / 独立站 / 线下渠道的卖家系统性误判。

## v0.3.3：实测修复（手套夹类目实跑发现）

- 未检索 / 待确认的专利与认证此前会被判「达标」或误触发否决，现一律记**未知**（不编造、也不误杀）。
- 安全边际在结构不可行时不再输出负数阈值（曾出现「采购价上限 ¥-11」「广告上限 -25%」），改为「不可达」并给出售价下限。
- 品牌集中度触发不达标时，「可攻击面」不再写「头部未完全垄断」。

## v0.3.2：卖家画像 + 决策单 + 新手教练层

- `research_product_select` 新增 `profile`（beginner / operator / factory）与 `targetMonthlyUnits`：画像决定售价带、重量、变体、认证、季节、利润红线的适配判断。
- 报告开头改为**决策单**：结论（做 / 小批量测 / 先补数 / 不做）、致命项、安全边际（采购上限、售价下限、广告上限、退货上限）、首批资金与回本、可攻击面、改变结论的条件。
- 新手画像额外输出**教练层**：为什么是这个结论、这个类目的坑、今天/本周/下周动作、术语解释；进阶/工厂型自动省略。
- 十维明细保留为证据层，决策单在前、证据在后。

## v0.3.1：选品报告可追溯

- `research_product_select`（action=screen）新增 `provenance.json`：原样保存输入行、逐项判定、SHA-256 输入指纹；`manifest.json` 同步记录指纹。
- 报告第八章重写为追溯链：8.1 运行 ID/输入指纹、8.2 逐品链接与采集时间、8.3 每个 KPI 的输入列与证据类型、8.4 净利率计算输入。
- `selection.csv` 增加商品链接、1688 链接、采集时间、来源标注四列。
- README 新增「使用方法」与「数据可追溯」两节。

## v0.3.0：四途径 → 九策略 → 十维 → 差异化（选品全流程）

- 新增工具 `research_product_select`：
  - `action=plan`：按站点/类目生成 Best Sellers、New Releases、Movers & Shakers、Most Wished For、Gift Ideas、Today's Deals、热搜词 7 个站内入口（带榜单链接），外加站外/软件/线下渠道、九种选品策略的适用性与步骤、十维采集清单；免费、不取数。
  - `action=screen`：候选 ASIN 逐品十维体检（市场容量、集中度、评价门槛、新品占比、价格、趋势、季节、退货、物流、供应链、侵权认证、利润），输出达标/警戒/不达标/未知、一票否决、一档/二档/三档/待复核/淘汰、全成本净利率与敏感性、差异化方向；落盘 report.md / selection.csv；免费、不耗数据服务额度。
- 类目报告新增第九章「选品落地」：四途径入口、九策略适配、类目级十维体检、差异化方向、落地动作与精铺闭环。
- 内置技能新增 `amazon-product-selection`（选品全流程），与 `amazon-category-selection`（类目五维）分工：单品级 vs 类目级。
- 修复：1688 成本行此前丢失 `smallVolume`，导致「小体量净利率 > 30%」红线不触发；报告里对「外观专利结构差异」的表述改为「需专业检索，不作免责结论」。

## v0.2.1：平台抽象、官网国家目录与 Trendyol 沙特优先

- 保留原插件 ID、工具名及 Amazon 路径；历史无 platform 的记录按 Amazon 展示。
- 设置页联动选择平台 → 数据源 → 站点，面板可切换默认平台、过滤历史平台。
- Amazon：Sellersprite MCP / Sellersprite 网页；Sorftime 仍是预留能力，不能设为品类报告默认源。
- Trendyol：土耳其 TR（www.trendyol.com，TRY/TL）与沙特阿拉伯 SA（www.trendyol.sa/en，SAR），数据源 trendyol-web，无需密钥。当前驱动依赖 Google Chrome（macOS 可 AppleScript，Windows/Linux 需 CDP 调试端口），并在目标官网确认国家；不会自动切国或悄悄退回 TR。
- 国家目录来自官网公开 storefrontList：2026-11-13 快照中 47 项、启用 39 项，全部用中文展示。按 ISO 国家代码区分（storefrontId 可重复），只展示 enabled=true；8 个禁用国家不展示。币种遵循官网而非当地法币推测。来源快照在 host/platforms/trendyol-countries.snapshot.json。
- 39 个国家不等于 39 个抓取器：当前仅 TR / SA 接通，其余显示“抓取待接通”，调用在访问浏览器前返回 UNSUPPORTED_SITE。官网后续增减需更新快照及中文映射。
- 轻量状态探测只列标签页，不打开数据页；它不是登录、国家或页面可抓取的验证结果。
- 主机插件代码、工具 schema、系统引导更新需要**完全退出并重新打开 DSH**，之后刷新原 GUI。未运行同 checkout 的 dev:web watcher 时不要依赖客户端 HMR；不要另起服务器替代当前 GUI。

### Trendyol 工具调用

```json
{"platform":"trendyol","provider":"trendyol-web","marketplace":"TR","category":"tencere","pages":2,"limit":60,"detailTopN":3}
```

沙特示例：

```json
{"platform":"trendyol","provider":"trendyol-web","marketplace":"SA","category":"cup holder","pages":1,"limit":30,"detailTopN":1}
```

将以上参数传给 research_category_select。pages 为 1–5（默认 2），limit 为 10–100 个去重商品（默认取配置，初始 50），detailTopN 为 0–5（默认 5）。达到 limit 可提前停止翻页。

调用前告知最多 pages 个搜索页 + detailTopN 个详情页读取，不消耗 MCP 额度；国家选择/加载另有浏览器请求。验证码、限流、拒绝访问或国家/域名/币种与目标不符时停止并提示人工处理，不绕过风控。普通详情字段缺失可保留部分结果并警告。nodeIdPath、month、unitCost、costs 是 Amazon 参数，Trendyol P1 拒绝使用。

### 数据与评分边界

关键词搜索结果是样本，非全类目；抓取顺序不是畅销排名。月销量、月销额、平台自营占比、卖家集中度及利润未取到，不补零、不推算。

实验模型 trendyol-review-proxy-v1：市场活跃度用样本累计计数（TR 评论数；SA 评价数，含仅评分、非文字评论）；增长/机会用计数 <100 的商品数占比（仅以有计数字段的样本为分母）；CR3/HHI 用已知品牌计数权重并披露覆盖率。自营缺数占位 3/10，利润缺数 0/12，不代表真实利润为零。总分仍为92，归一化 total/92×100；**与 Amazon 以及不同国家样本不可横比，评级不构成进入建议**。价格随目标国家使用 TRY/TL 或 SAR，不套用美元利润档位。沙特搜索卡片展示价可能附带结算折扣；会员专享价不混入普通价格统计，缺失保持未取到。具体阈值见独立报告说明。

报告输出：Markdown、HTML 表格看板、market/manifest/scores JSON、商品及品牌 CSV。保存原始抓取时间、生成时间、来源链接、样本覆盖和缺失说明。

### 离线重建与回归

```sh
node scripts/regenerate-trendyol.mjs /绝对路径/market.json /绝对路径/选品研究
node --test test/*.test.mjs
node --check index.js && node --check client.js
```

重建脚本不调用浏览器/数据服务，保留原始 fetchedAt，新增带 Trendyol 前缀的运行，不覆盖原始快照；原始字段未重新在线验证会明确标注。第三个可选参数为插件数据目录，用于登记到面板历史。

以下方法论与成本模型适用于 **Amazon**；Trendyol 当前不支持全成本利润测算。

## 这个插件解决什么问题

跨境选品里最贵的错误不是「选错品」，而是**用错口径算出来的利润**。市面上的选品报告普遍有两个洞：

1. **利润用毛利率冒充净利率** —— 毛利率只扣采购成本，不扣佣金、广告、退货、头程、FBA。一个毛利率 60% 的品，算完全成本可能是 −9%。
2. **采购价拿单件价对多件装售价** —— 1688 上脚垫 ¥0.25/个是单件价，Amazon 卖的是 48/104/162 片装。直接相减会把采购成本低估 10~100 倍。

本插件的每一个数字都带口径标注，取不到就写「未取到」，**不用经验值补齐**。

---

## 能力

| 工具 | 作用 | 消耗 |
|---|---|---|
| `research_provider_status` | 检查数据源密钥/连通与插件配置 | 免费 |
| `research_category_select` | 品类选品全流程（类目级） | MCP v2 链路 6 次调用 ／ 网页链路 3 次页面读取 |
| `research_product_select` | 选品全流程：四途径路线 + 九策略 + 十维体检 + 差异化（单品级） | 免费 |
| `research_unit_cost` | 1688 采价：搜货源 + 进详情页验证阶梯价/起批量/材质/件重/代发 | 1688 网页端查询次数 |
| `research_runs` | 列出/读取历史运行与报告产物 | 免费 |
| `mcp_call` | 直接调用数据源 MCP 工具（逃生口） | 消耗额度 |

内嵌技能（装好即可被模型发现，无需手动拷贝到 `~/.dsh/skills`）：

- `amazon-category-selection`：类目级五维评分与市场调研；
- `amazon-product-selection`：四途径 → 九策略 → 十维 → 差异化的单品级选品全流程（含浏览器取数手册、KPI 否决清单、利润模型、合规入口）。

## 使用方法

### 1. 先确认数据源

左侧栏「选品研究」→ 设置页填 SellerSprite Secret Key；网页链路则先在 Chrome 登录 www.sellersprite.com。然后调：

    research_provider_status

返回里看 providers[].configured 与 config.marketplace。

### 2. 类目级：这个类目值不值得进

    research_category_select {
      "category": "vases",
      "nodeIdPath": "11091801:11974521:8882489011",
      "marketplace": "US",
      "limit": 50
    }

MCP v2 链路 6 次调用（计费次数以返回 `billing.chargedUnits` 为准）；返回 runId 与报告目录。报告含五维评分、大盘、集中度、价格带、风险与第九章选品落地。

### 3. 单品级：四途径找品 → 十维体检

先出路线图（免费）：

    research_product_select {
      "action": "plan",
      "marketplace": "US",
      "category": "vases",
      "nodeIdPath": "11091801:11974521:8882489011"
    }

按返回的 7 个榜单入口抓候选，填采集表（模板：skills/amazon-product-selection/assets/selection-table-template.csv），再体检（免费）：

    research_product_select {
      "action": "screen",
      "title": "Vases 候选",
      "source": "BS 榜 / 竞品店铺",
      "profile": "beginner",
      "channel": "tiktok-shop",
      "targetMonthlyUnits": 100,
      "rows": [
        {
          "ASIN": "B0XXXXXXX",
          "商品名称": "Ceramic Vase",
          "链接": "https://www.amazon.com/dp/B0XXXXXXX",
          "售价USD": 29.99,
          "采购价CNY": 22,
          "重量g": 180,
          "类目路径": "Home & Kitchen > Home Décor > Vases",
          "品牌集中度%": 35,
          "前10评价数": 800,
          "新品占比%": 15,
          "评分": 4.5,
          "变体数": 2,
          "退货率": 5,
          "广告占比": 10,
          "采集时间": "2026-11-16T12:00:00Z",
          "来源": "Best Sellers"
        }
      ]
    }

### 4. 采价与利润重算

    research_unit_cost {
      "subMarkets": [
        { "name": "Ceramic Vase", "keyword": "ceramic vase", "avgPriceUSD": 29.99 }
      ]
    }

采到 1688 详情页阶梯价后，把采购价、件重回填采集表，再跑一次 screen。

### 5. 看历史报告

    research_runs { "action": "list" }
    research_runs { "action": "get", "runId": "20261116_Vases_US" }

### 渠道选择：先定渠道，再看利润

`channel` 决定利润模型，**先定渠道再谈赚不赚钱**：

| channel | 佣金 | 履约 | 适用 |
| --- | --- | --- | --- |
| `amazon-fba`（默认） | 15% | FBA 配送费按件重档（≤4oz $3.22 起） | 客单 ≥ $15 的品 |
| `amazon-fbm` | 15% | 无平台配送费（买家运费自理） | 大件 / FBA 费占比过高的品 |
| `tiktok-shop` | 6% | 跨境直发物流（估算 $2.20/件 + $8/kg） | 客单 $8–25 的冲动消费品 |

平台佣金随渠道走；采集表里的「佣金占比」只在 Amazon 渠道生效。报告的「1.3 渠道对照」会并排列出三个渠道的净利率。

### 渠道选择：先定渠道，再看利润

`channel` 决定利润模型，**先定渠道再谈赚不赚钱**：

| channel | 佣金 | 履约 | 适用 |
| --- | --- | --- | --- |
| `amazon-fba`（默认） | 15% | FBA 配送费按件重档（≤4oz $3.22 起） | 客单 ≥ $15 的品 |
| `amazon-fbm` | 15% | 无平台配送费（买家运费自理） | 大件 / FBA 费占比过高的品 |
| `tiktok-shop` | 6% | 跨境直发物流（估算 $2.20/件 + $8/kg） | 客单 $8–25 的冲动消费品 |

平台佣金随渠道走；采集表里的「佣金占比」只在 Amazon 渠道生效。报告的「1.3 渠道对照」会并排列出三个渠道的净利率。

### 数据可追溯：每个数字怎么核

每次运行是一个独立目录，产物固定：

    <outDir>/<runId>/
      manifest.json          运行元信息（runId、站点、时间、输入指纹）
      provenance.json        原始输入行 + 逐项判定 + 输入指纹（新增）
      selection-scores.json  分档、KPI、否决、差异化
      report.md              中文报告
      selection.csv          可直接回填的明细表

报告第八章给出四条追溯链：

| 小节 | 内容 | 用途 |
| --- | --- | --- |
| 8.1 追溯信息 | 运行 ID、输入指纹（SHA-256）、候选数、来源、汇率、产物清单 | 核对报告是否对应同一批输入 |
| 8.2 逐品来源 | 每个 ASIN 的商品链接、1688 链接、采集时间、来源标注、缺失字段 | 回到原页面复核 |
| 8.3 指标取数列 | 每个 KPI 来自哪一列、证据类型（采集值/计算值/人工判断） | 知道数字从哪来 |
| 8.4 净利率计算输入 | 售价、采购价、件重、FBA、广告、退货、佣金、头程、其它 | 复算利润 |

输入指纹规则：对输入行做键排序后 SHA-256；同一份采集表 + 同一汇率得到同一个指纹，改任一字段指纹就变。报告被改过、或换了数据，用指纹一比就知道。

缺失字段的处理：一律写「未取到 / 未知」，不计入命中率分母，不按 0 处理，也不用行业常识补。估算值（FBA、头程、汇率、默认广告/退货率）在报告里单独标注「估」；采购价、件重等必须来自 1688 详情页或页面实测。

---


## 方法论

### 〇、选品全流程（四途径 → 九策略 → 十维 → 差异化）

```
四途径（从哪找）   站内 7 个榜单/热搜 + 站外平台 + 软件 + 线下
      ↓
九策略（怎么筛）   细分 / 竞品店铺 / 跨站点 / 关联 / 交叉 / 同场景 / 高单价 / 新型市场 / 热门载体
      ↓
十维（看什么数）   容量与竞争、趋势、价格、评分评价、新品、季节、质量退货、物流、供应链、侵权认证（+ 利润）
      ↓
定品与差异化       一票否决 → 一档/二档/三档/待复核/淘汰 → 差异化方向 → 小批量测款
```

| 步骤 | 工具 |
|---|---|
| 出路线图（榜单链接、九策略适用性、十维清单） | `research_product_select { action: "plan" }` |
| 类目大盘与五维评分 | `research_category_select` |
| 候选 ASIN 十维体检与报告 | `research_product_select { action: "screen", rows: [...] }` |
| 1688 采价与净利重算 | `research_unit_cost` |
| 读历史报告 | `research_runs` |

**一票否决**：大类目（< 3 级）、品牌集中度 > 70%、前 10 评价 > 10000、变体 > 3、专利/商标风险、易碎/抛货、退货 > 10% 且差评不可解决、净利率 < 15%。

**分档**：一档 = 无否决 + 命中率 ≥ 80% + 净利率 > 30%；二档 = 无否决 + 命中率 ≥ 60% + 净利率 ≥ 25%（小体量 > 30%）；其余三档；缺净利率或可判定 KPI < 6 项为待复核。

**差异化**：外在（颜色、数量、SKU、包装、主图、说明书）+ 内在（人群、场景、材质、外观、功能组合、防退货、认证前置），每条建议必须挂真实证据。

### 一、五维评分（92 分制）

五个维度独立打分，**原始上限 92 分**（不是 100），归一化后给出评级：

| 维度 | 满分 | 看什么 |
|---|---|---|
| 市场规模 | 20 | 月销额、销量、在售商品数 |
| 增长潜力 | 22 | 低评论商品销量占比（评论数 < 300，非趋势、非新品占比） |
| 竞争烈度 | 18 | Top3 品牌/商品/卖家集中度、品牌 HHI |
| 进入壁垒 | 20 | Amazon 自营占比、新品占比、评论壁垒 |
| 利润空间 | 12 | 全成本净利率（见下） |

```
归一化 = 总分 ÷ 92 × 100
评级：≥80 优秀 ／ ≥60 良好 ／ ≥40 一般 ／ <40 较差
```

**缺数不编造**：某维度取不到数据就按该维度最低档计，并在报告里写明「按最低档计（不编造数据）」。缺 ≥2 个维度时结论降级为「数据质量 C，补数后再评」，不再输出「强烈推荐」。

**HHI 是品牌级口径**（0~10000）。按商品级份额算 HHI 是常见错误，会把集中度严重低估。

### 二、全成本净利测算

利润空间维度用**净利率**而非毛利率：

```
净利率 = (售价 − 采购 − 头程 − FBA − 佣金 − 广告 − 退货 − 其它) ÷ 售价
```

判定红线：

| 红线 | 阈值 |
|---|---|
| 净利率 | > 25% 才考虑；体量小（100~200 单）需 > 30% |
| 物流占售价（头程+FBA） | 10%~15% 为理想带；> 20% 提示放弃 |
| 采购价占售价 | ≤ 25% |
| $15~20 售价段 | 采购价 ≤ ¥30 且 FBA < $4.5 |

估算参数（汇率、头程 ¥/kg、佣金、广告、退货、其它）全部在报告里标注「估算值」；采购价、件重、起批量、材质、代发来自详情页真实文本，标注「实测值」。

### 三、包装规格对齐（最容易出错的一环）

1688 的入口价几乎都是**单件价**，Amazon 售价对应的是**一个可售单位**。插件的处理：

1. 从 1688 详情页取**多件装档**（例：`4个装¥1 / 8个装¥2.2 / 16个装¥4.5 / 20个装¥5.5`）
2. 从 Amazon 前台搜索页标题**实测包装数**（每细分约 48 条结果取中位）
3. 按目标包装数选整包数，算出「一个可售单位的真实采购成本」

三种特殊档位都单独处理：规格写成「1件/20个」的（脚垫，¥0.35 是整件价）、按面积计价的（篷布，¥5.5/9 平方）、物流包装当售卖规格的（拉手，200个/盒）。

推导过程写入 `tables/pack_alignment.csv`。

### 四、数据来源与频率

| 数据 | 来源 | 频率 |
|---|---|---|
| 类目大盘、分布、Top 商品 | 卖家精灵 | 每次运行 |
| 采购价、阶梯价、件重、材质 | 1688 详情页 | 每次采价 |
| Amazon 可售单位包装数 | Amazon 前台搜索页 | 每次对齐 |

---

## 数据源

### 卖家精灵：两条链路

| provider | 取数方式 | 消耗 | 何时用 |
|---|---|---|---|
| `sellersprite` | 卖家精灵官方 MCP | 9~11 次调用/次（额度） | 账号已开通 MCP 服务权限 |
| `sellersprite-web` | 你 Chrome 里已登录的卖家精灵**网页版** | 网页端查询次数 | MCP 报 `TOOL_NOT_ALLOWED` / `secret_unauthorized` 时 |

`research_category_select` 传 `provider` 切换。

网页链路读取**你自己的登录态**，不绕过任何鉴权、不过验证码、不破解限制。它能取到「选市场 / 类目报告 / 查竞品」三页数据，但没有 `market_*` 分布工具——价格带、评论数、上架时间分布由 **Top N 父体样本推导**，报告会显式标注口径。

> 两条链路的分布口径不同（一个是类目全量，一个是样本推导），**两次 run 的分数不可并列排名**。

### 1688

`research_unit_cost` 按子市场关键词搜索货源，进入详情页逐项验证：阶梯价、起批量、材质、SKU 变体、件重、包装尺寸、供应商、一件代发标识。

**搜索页有频控**（连跑约 5 个关键词会撞滑块验证码），插件命中即抛 `CAPTCHA` 并停手；详情页基本不拦。

---

## 安装

```bash
# 从 GitHub 克隆
git clone https://github.com/qinshige/dsh-amazon-research.git
cd dsh-amazon-research

# 装进 profile
dsh plugin --profile desktop add "$(pwd)"
dsh --profile desktop --dump-config | grep -A3 amazon-research

# 重启 DeepSeek Harness（Host 半必须重启；Client 半刷新页面即可）
```

---

## 配置

1. 左侧栏「选品研究」→ 设置页，填写卖家精灵 SellerSprite Secret Key
   （写入 `ctx.credentials`，不回显、不进日志）
2. 也可用环境变量 `SELLERSPRITE_SECRET_KEY` 或 `$DSH_HOME/amazon-research/secrets.json`（0600）
3. 默认站点、样本上限、输出目录在设置页修改，存 `$DSH_HOME/amazon-research/config.json`

输出目录不能设在宿主 profile 或应用包内部（设置页会拒绝）——那种路径报告写出来你也找不到。

---

## 产物

```
<输出目录>/<YYYYMMDD>_<slug>_<站点>/
  manifest.json              # 运行元数据、调用次数、警告、评分
  market.json                # 归一化市场数据（含原始行）
  scores.json                # 五维评分明细
  report.md                  # 中文选品报告（七章 + 采购测算章）
  dashboard.html             # 内联 CSS 看板
  tables/sub_markets.csv     # 细分市场
  tables/top_products.csv    # Top 商品明细
  tables/sourcing_1688.csv   # 1688 采价明细
  tables/profit_by_submarket.csv   # 全成本拆解与净利率
  tables/pack_alignment.csv  # 包装规格对齐推导
```

输出目录优先级：工具显式 `outDir` > 设置页 `outputRoot` > 宿主工作区下的 `选品研究/` > `$DSH_HOME/amazon-research/runs`。

每次运行会登记到 `$DSH_HOME/amazon-research/run-index.json`，因此**即使产物落在别处，侧栏面板也能列出**。

---

## 开发

```bash
npm test                # 90 条单测，全部离线不联网
node --check index.js
node --check client.js
```

```
index.js            # 插件入口（tools / skills / systemPrompt / routes）
host/               # 宿主半：MCP 客户端、数据源、归一化、评分、报告、采价、成本模型
host/web/           # 网页登录态链路（Chrome 驱动 + 页面抽取片段）
host/sourcing/      # 1688 采价 + 全成本模型
skills/             # 内嵌技能（SKILL.md + references）
client.js           # 侧栏面板（Client 半）
scripts/            # 开发期示例脚本（路径全部走环境变量）
test/               # node:test 单测与 fixtures
CONTRACTS.md        # 内部接口契约
CONTRACTS-2.md      # 采价与利润重算的接口契约
```

开发期示例脚本用于「不重复打数据源、只重算利润维度」：

```bash
DSR_PACKS_OUT=.cache/amazon-packs.json node scripts/fetch-amazon-packs.mjs
DSR_SKUS_OUT=.cache/offer-skus.json  node scripts/fetch-offer-skus.mjs
DSR_PACKS_IN=.cache/amazon-packs.json DSR_PROFIT_OUT=.cache/profit-input.json \
  node scripts/align-profit-input.mjs
DSR_CACHE_MARKET=<上一轮 market.json> DSR_PROFIT_INPUT=.cache/profit-input.json \
  DSR_OUTPUT_ROOT=<输出目录> node scripts/reprice.mjs
```

---

## 性能

面板的 `overview` 请求会顺带探测各数据源状态，因此所有探针都必须有超时保护：

| 探针 | 耗时 | 说明 |
|---|---|---|
| 卖家精灵 MCP | 视网络 | 只查密钥配置，不发网络请求 |
| 卖家精灵网页链路 | ~2.4s（首次）／~0ms（缓存） | 只列浏览器标签页判断登录态，**不打开数据页**；TTL 60 秒 |
| 运行记录扫描 | ~10ms | 扫候选根目录 + 读运行登记表 |

浏览器自动化探针一旦失控就会拖垮整个面板请求（前端超时 8 秒），因此：

- 网页链路的 `health()` **只列标签页**，不抓数据页；
- 状态探测有 60 秒 TTL 缓存；
- `routes.js` 与 `providers.js` 各有一层超时兜底（2.5 秒 / 2 秒）。

`test/panel-latency.test.mjs` 用静态断言守住这些不变量。

---

## 已知限制

- 当前只做**品类选品**；ASIN 体检 / 词库 / 差评分析 / Listing builder 在后续版本
- 只接入了卖家精灵（自备 key）；Sorftime 适配代码保留但未验收
- 利润维度未接 1688 采购成本时按价格带估算，报告会显式标注「仅供初筛」
- 网页登录态链路依赖 Google Chrome：macOS 可用 AppleScript 或 CDP，Windows/Linux 需以 `--remote-debugging-port` 启动 Chrome（见上方 v0.8.0 平台说明）
- 网页链路没有 `market_*` 分布工具，分布由 Top N 父体样本推导（已标注口径）
- 包装规格对齐依赖 Amazon 前台搜索页标题实测；样本不足的细分（如 Tarps 仅 1 条）已标注置信度低
- 1688 搜索页频控约 5 个关键词；命中验证码即停手报错，不绕过

---

## 数据纪律

本插件遵循三条硬规则：

1. **所有数字必须来自工具返回**，缺失写「未取到」并说明，不用常识补齐
2. **每次结论附数据来源与抓取时间**，估算值与实测值分开标注
3. **不用经验值代替缺失数据**——缺就降级结论，而不是猜一个

---

## License

MIT © qsg
