# SellerSprite 市场取数指南（MCP v2 / v0.2）

本文件是 `references/sellersprite-market-guide.md`，供三类场景使用：

1. **理解一次 `research_category_select` 到底取了哪些数**（内部固定调用链、参数、口径）；
2. **用 `mcp_call` 手工补数/排查**时，查到正确的原始工具名、参数与字段刻度；
3. **网页登录态（`sellersprite-web`）取数**时，查三个页面各自能取到什么、网页版缺哪些字段、样本推导的局限（第 8 节）。

> **MCP v1 已于 2026-12-08 下线。** 插件只走 v2：端点 `https://mcp.sellersprite.com/v2/mcp`。v1 的 `product_node`、`market_research`、`market_*_distribution`、`product_research` 等工具在 v2 **不存在**，文档里出现这些名字只用于对照历史口径。

> 重要：下文的 `category_search`、`category_report_detail`、`asin_list` 等是**数据源原始工具名**，不是插件工具。它们 **只能**作为 `mcp_call` 的 `tool` 参数出现（配 `provider:'sellersprite'`），模型不能直接调用。插件工具只有四个：`research_provider_status`、`research_category_select`、`research_runs`、`mcp_call`。

## 1. 连接与认证（v2）

| 项 | 值 |
| --- | --- |
| 数据源 | 卖家精灵 SellerSprite，MCP v2 端点 `https://mcp.sellersprite.com/v2/mcp` |
| 认证 | 请求头 `secret-key`（也接受 `?secret-key=` 查询参数）；密钥由插件凭证层托管 |
| 配置入口 | 左侧栏「选品研究」→ 设置页「亚马逊选品研究」填写 Secret Key |
| key 环境变量名 | `SELLERSPRITE_SECRET_KEY`（仅插件内部回退用，不要展示给用户） |
| 计费查询 | `quota_remaining`（免费），返回 `remainingUnits` |

- 不要向用户索要 key，不要把 key 写进报告、日志或 `mcp_call.args`。
- 密钥未配置时，任何取数都会返回 `NO_CREDENTIAL`；先 `research_provider_status` 确认再收费。
- **v2 不再用 `{"request": {...}}` 包裹**：参数直接平铺。老的 `request` 包裹写法会被当成未知字段，轻则忽略、重则报参数错误。

## 2. 插件内部调用链（v2 固定 6 次）

`research_category_select` 的执行顺序（`host/category.js` → `host/providers/sellersprite-v2.js`）：

| # | 原始工具 | 参数 | 作用 | 失败影响 |
| --- | --- | --- | --- | --- |
| 1 | `category_search` | `{marketplace, keyword}` | 关键词 → 类目节点，取 `productCount` 最多且 `nodeIdPath` 完整的候选 | 致命：`NODE_NOT_FOUND`（无候选） |
| 2 | `category_report_detail` | `{marketplace, categoryId, dataRange:'LAST_30_DAYS', sampleCount:100, currentMonth?}` | 类目大盘：商品数/销量/销额/均价/均值/品牌与卖家集中度/卖家国别/新品 | 致命：`EMPTY_MARKET` |
| 3 | `category_trend` | `{marketplace, categoryId, metrics:[9 个], topN:100, months:6, dataMonth?}` | 一次拿全 9 类分布（价格带/评分/评分数/上架时间/卖家类型/卖家国别/A+/行业销量/上架趋势） | 只记 warning |
| 4 | `category_top_list` | `{marketplace, categoryId, dimension:'brand', topN:10, dataMonth?}` | 品牌 TopN（份额/销量/销额/均价/评分） | 只记 warning |
| 5 | `category_demand_report` | `{marketplace, categoryId}` | **退货率**、搜索购买比、月度浏览/销量、热门词搜索量 | 只记 warning（退货率降级为未知） |
| 6 | `asin_list` | `{marketplace, categoryId, bestSellingVariant:true, orderField:'total_units', desc:true, page:{size:limit}}` | 头部商品明细（每个父体一条代表） | 只记 warning |

- 显式传 `nodeIdPath` 时跳过第 1 步，共 **5 次**调用。
- **计费**：每次返回都带 `billing.chargedUnits`。实测（2026-12）一次完整运行 charged 3~4 units（`category_trend` / `category_top_list` 常常 0 计费，`category_search` / `category_report_detail` / `category_demand_report` / `asin_list` 各 1）。**报价按 6 次调用说，实际扣费以 billing 为准**，不要自己编一个固定额度。
- **月份口径**：`month` 参数会拆成两种入参——大盘用 `currentMonth`（数字 `202610`），分布/品牌/商品用 `dataMonth`（字符串 `"202610"`）。若该月未归档，大盘会先失败一次，插件自动回退 `LAST_30_DAYS` 并写 warning；不要手动重试第二次。
- 第 3、4 步用 `dataMonth`，第 5 步退货率是**近 365 天**口径（`days:365`）：报告里禁止把退货率说成「近 30 天」。

## 3. 参数总表

### 3.1 通用参数

| 参数 | 类型/取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `marketplace` | `US/UK/DE/FR/IT/ES/CA/JP/MX/AU/IN/AE/BR` | US | 站点；不同站点类目树不同，不能跨站拼数 |
| `categoryId` | 冒号分隔**完整路径**，如 `228013:511228:2380871011:511238` | 无 | v2 必填；只给末段 ID 会报 `CATEGORY_NOT_FOUND` |
| `keyword` | 英文类目/商品词 | 无 | 只有 `category_search` 与 `asin_list` 支持关键词入口 |
| `dataMonth` | 字符串 `"202610"` | 最近可分析月 | 分布/品牌/商品明细分月 |
| `currentMonth` | 数字 `202610` | 最近月 | 仅 `category_report_detail` |
| `dataRange` | `LAST_30_DAYS` / `LAST_24_MONTHS` | `LAST_30_DAYS` | 大盘与 `category_stats_list` 的时间窗 |
| `topN` | int，常用 10/100 | 10（趋势/榜单 100） | 样本规模；比较集中度前必须确认 topN 一致 |

### 3.2 `category_search`

```json
{"marketplace":"US","keyword":"drawer slides"}
```

返回 `{items:[{categoryId, name, nodePath:[...], productCount}], page}`。`nodePath` 是**中文**路径，`categoryId` 才是完整英文节点路径；挑 `productCount` 最大且有 4 段的候选。

### 3.3 `category_report_detail`（大盘）

返回**扁平对象**（没有 `items` 包裹）：`productCount`、`totalSales`、`totalRevenue`、`avgPrice/avgSales/avgRevenue/avgBsr/avgRating/avgReviews`、`brandConcentration`、`sellerConcentration`、`newCount/newSalesRatio`、`peerAvg*`、`sellerNationRatios[{code,nation,ratio}]`、`availableMonths`、`periodStart/periodEnd`、`dataMonth`。

- `brandConcentration` 是**品牌销额份额**口径（0~1），与 `category_top_list` 品牌 `revenueShare` 前 3 之和一致（实测 0.4733 vs 0.4728）。
- v2 **不提供**：商品级集中度、FBA/AMZ/EBC 占比、退货率（前两者用第 3 步分布，退货率用第 5 步）。

### 3.4 `category_trend`（9 类分布，必传 metrics）

`metrics` 从这 9 个里选，至少 1 个、最多 9 个、不可重复：`industrySales`、`shelfTime`、`shelfTrend`、`ratingsCount`、`ratingValue`、`price`、`sellerType`、`sellerNation`、`apVideo`。不传 `metrics` 直接 `INVALID_ARGUMENT: metrics 至少需要一个指标`。

返回 `{dataMonth, metrics:[{metric, buckets:[{key,label,products,sales,revenue,productShare,salesShare,revenueShare}]}], periodStart, periodEnd}`。

- **所有占比都是 0~1**（`productShare/salesShare/revenueShare`），与 v1 的 `unitsRatio` 同刻度。
- `industrySales` 的 bucket 是月份（`key:"202605"`，含 `sales/revenue`），其他指标的 bucket 是分桶标签。
- `shelfTime` 是**互斥区间**（1个月/3个月/半年/1年/1年半/…），可以直接累加成 `l1/l3/l6/l12`：插件用 `newRatioFromShelfTime` 累加，得到 0.02/0.05/0.07/0.17 这类值。不要把区间当累计值直接取单项。
- `sellerType` 标签有 `NA`（未知）与 `AMZ`（0）两个空桶，分母包含它们，占比相加可能不足 100%。

### 3.5 `category_top_list`（品牌/商品/卖家榜）

```json
{"marketplace":"US","categoryId":"...","dimension":"brand","topN":10,"dataMonth":"202610"}
```

- `dimension:'brand'` → `{brand, products, sales, revenue, revenueShare, salesShare, newProducts, newSalesRatio, ranking, rating, reviews, avgPrice}`；`revenueShare` 是类目销额份额（0~1）。
- `dimension:'product'` → `{asin, title, avgPrice, rating, reviews, sales, revenue, salesShare, revenueShare, ranking}`，**没有** brand / sellerName / launchDays，需要品牌与卖家请用 `asin_list`。
- `dimension:'seller'` → 卖家维度，字段同品牌。

### 3.6 `category_demand_report`（退货率与需求）

返回 `{asinCount, days:365, ratioComparison:{returnRatio, avgReturnRatio, searchToPurchaseRatio}, goodsTrendItems:[{date, glanceViews, unitSold}], popularKeywordItems:[{keyword, searchVolume}], searchPerformanceItems:[{date, searchVolume, clickCount}], lastUpdatedTime, nodePath}`。

- `ratioComparison.returnRatio` 是**百分数原值**（如 `9.6765` 表示 9.68%），不要 ÷100 再用 `fmtPercentPoint`。
- `popularKeywordItems` 的 `searchVolume` 是类目热门词的月搜索量——这是**唯一**能免费拿到的关键词搜索量入口，需要 CPC 再用 `keyword_batch_info`。

### 3.7 `asin_list`（头部商品）

- 必填锚点之一：`keyword` / `asins` / `categoryId` / `brandInclude`。
- **`bestSellingVariant:true`**：每个父体只返回畅销代表变体——做集中度和头部表时**必须传**，否则同一父体的多个子 ASIN 会各带一份父体销量，Top3 集中度会被放大 2~3 倍（实测 0.1624 → 0.1231）。
- `orderField` 枚举：`total_amount`（默认降序）、`total_units`、`price`、`reviews`、`rating`、`bsr`、`available_date` 等；`bsr` 升序要传 `desc:false`。
- 行字段：`asin/title/brand/price/rating/reviewCount/monthlySales/monthlyRevenue/availability…`，外加 `parent`、`bestSellingVariant`、`monthlySalesScope`。
- **`monthlySalesScope:"representative_variant"`**：`monthlySales` 是父体代表变体口径，不是该子 ASIN 独立销量。写报告必须标口径，插件已写进 `warnings`。

## 4. v2 工具箱（32 个，按族）

| 族 | 工具 | 用途 / 关键参数 |
| --- | --- | --- |
| 类目 | `category_search` | 关键词/节点 ID → 节点候选 |
| 类目 | `category_report_detail` | 类目大盘（见 3.3） |
| 类目 | `category_trend` | 9 类分布（见 3.4，**必传 metrics**） |
| 类目 | `category_top_list` | 品牌/商品/卖家 TopN（见 3.5） |
| 类目 | `category_demand_report` | 退货率/搜索购买比/月度需求/热门词（见 3.6） |
| 类目 | `category_demand_trend` | 24 个月关键词需求趋势（按 `keyword` 或 `categoryId`） |
| 类目 | `category_stats_list` | **筛选式**类目行（`LAST_30_DAYS`/`LAST_24_MONTHS`，`orderField` 含 `ebc_ratio`/`fba_ratio`/`amz_ratio`；`returnRatio` 只有 24 个月口径） |
| 类目 | `category_ai_feature_list` | 类目 AI 卖点/特征标签 |
| 商品 | `asin_list` | 商品筛选与头部表（见 3.7） |
| 商品 | `asin_detail` | `{marketplace, asins:[1~20], includeFields?}`；`includeFields` 决定返回哪些指标（默认 42 个里的常用项），**不传就没有** `dimensions/weight/variations/profit/coupon` |
| 商品 | `asin_sales_trend` | `{marketplace, asin, metrics:[parentSales/childSales]}`，日期 `yyyy-MM` |
| 商品 | `asin_related_list` | 关联/相似商品 |
| 商品 | `asin_content_list` | listing 内容（标题/五点/A+/视频） |
| 商品 | `asin_coreKeyword_trend` | 核心词排名趋势 |
| 商品 | `asin_prediction_sales` | 销量预测 |
| 商品 | `bsr_prediction_sales` | 按 BSR 预测销量 |
| 商品 | `keepa_trend` | Keepa 价格/BSR 历史 |
| 评论 | `asin_review_list` | `{marketplace, asin}`，最多 100 条，分页 |
| 评论 | `asin_review_list_extended` | 最多 500 条，耗时约 2 分钟 |
| 关键词 | `keyword_batch_info` | ≤20 个关键词批量：搜索量/CPC/供需/点击集中度 |
| 关键词 | `keyword_related_list` | 相关词扩展（`seedKeyword`、`includeFields`） |
| 关键词 | `keyword_asin_list` | ASIN → 流量词（`orderDesc`、`trafficWordType`、`dataRange`） |
| 关键词 | `keyword_trend` | 关键词搜索量趋势 |
| 关键词 | `keyword_google_trend` | Google Trends 对照 |
| 关键词 | `keyword_conversion_analysis` | `keyword` + `timeType`：PPC 的 ACOS/CPA/建议竞价 |
| 关键词 | `keyword_aba_list` | ABA 排名（`keyword` 或 `asins` + `dateType`/`date`） |
| 关键词 | `keyword_aba_trend` | ABA 排名趋势 |
| 广告 | `ads_insights_lookup` | `{marketplace, asin}`：该 ASIN 的 SP 广告洞察 |
| 通用 | `quota_remaining` | 剩余额度（免费） |
| 通用 | `external_search` / `external_detail` / `external_call` | **免费**检索/查看/调用目录外的扩展能力；不知道工具名时先用它 |

- v2 **没有**商标/专利检索工具：FTO 仍走 `research_page` 或外部检索，报告里照旧标「未检索」。
- v1 的 `market_*` 分布工具已全部由 `category_trend` 的 9 个 metric 覆盖，不要再去试旧名字。

### 4.1 与官网口径对齐（2026-12-04 实测）

官网 MCP 介绍页（[sellersprite.com/cn/v3/mcp](https://www.sellersprite.com/cn/v3/mcp)）写「28 个 MCP 工具」，六族数量为：商品 4 / 销量与价格 4 / 类目市场 8 / 关键词 9 / 评论 2 / 竞品 SP 广告 1。实测 `tools/list` 返回 **32 个**，差集恰好是：

| 多出的 4 个 | 说明 |
| --- | --- |
| `external_search` / `external_detail` / `external_call` | 目录外能力发现与调度（免费） |
| `quota_remaining` | 查剩余额度（免费） |

官方把它们当「通用/免费辅助能力」，不计入 28 个数据工具；写文档时用「28 个数据工具 + 4 个通用能力」，不要写成 32 个数据工具。

**v1（45 个）→ v2 的能力缺口**（这部分不是改名，是真的没有，别去猜工具名）：

| v1 工具 | v2 状态 | 替代办法 |
| --- | --- | --- |
| `trademark_country_list` / `trademark_detail` / `trademark_list` / `trademark_stats` | **无** | FTO 走 `research_page` 或外部检索库，报告标「未检索」 |
| `asin_coupon_trend` / `asin_detail_with_coupon_trend` | **无** | `keepa_trend` 价格序列 + 前台页面快照 |
| `traffic_source` / `traffic_listing_stat` | **无** | `keyword_asin_list`（流量词）+ `asin_related_list`（关联） |
| `asin_competitor` | 无独立工具 | `asin_related_list` 的相似/看了又看关系 |
| `product_node` / `market_research` / 6 个 `market_*_distribution` | 已改名 | 见第 2 节调用链 |

**站点支持（实测 `category_search` 逐个试）**：接受 `US JP UK DE FR IT ES CA IN MX AU AE BR` 共 13 个；拒绝 `SA`、`NL`（报 `INVALID_ARGUMENT: marketplace 必须且必须属于支持站点`，`chargedUnits:0`）。官网只写 10 个站点，实测多出 `AU / AE / BR` 三个；插件 `host/platforms/index.js` 的 Amazon 站点表正好也是这 13 个，无需映射。**`SA` 不在插件站点内**（v0.11.0 起插件只做 13 个站点，不含沙特）。

> 计费实测：参数错误、站点不支持、查到 0 条结果都返回 `chargedUnits:0`；只有真的取到数据才扣 1 次。v1 时代失败也计费，v2 不要沿用旧假设。

### 4.2 目录外能力（`external_*`，免费发现）

`external_search` 不传 `query` 时列出全部（实测 `totalMatched: 10`）：

| id | 用途 | 必填 |
| --- | --- | --- |
| `live_asin_detail` | 实时抓 Amazon 详情页（此刻价格/评分/库存/卖家），5~30s | `marketplace`,`asin` |
| `live_category_bestsellers` | 实时 Best Sellers 榜（ASIN/排名/价格/评分） | `marketplace`,`categoryKeyword` |
| `live_category_newreleases` | 实时 New Releases 榜 | 同上 |
| `live_keyword_search` | 实时搜索结果页：自然位 `rank` + 广告位 `spRank` + 销量角标，5~30s | `marketplace`,`keyword` |
| `social_instagram_comments` / `social_instagram_post_detail` / `social_instagram_search` | Instagram 评论/帖子/检索 | `mediaId` / `postUrl` / `query` |
| `social_reddit_comments` / `social_reddit_post_detail` / `social_reddit_search` | Reddit 评论/帖子/检索（需求挖掘） | `postId` / `postIds` / `query` |

选品里的正确用法：`live_keyword_search` 只做「这个词首页现在被谁占着、广告位是谁」的现场核对，不能当关键词库指标；`social_reddit_*` 用来找未被满足的需求原话，属定性证据。`external_call` 的计费未实测，调用前先 `quota_remaining` 记一笔，事后看 `billing.chargedUnits`。

## 5. 刻度与陷阱（最高频错误）

### 5.1 两类刻度，必须分清

| 类别 | 字段例子 | 读数规则 |
| --- | --- | --- |
| **0~1 小数** | `brandConcentration`、`sellerConcentration`、`revenueShare`、`salesShare`、`productShare`、`brandCoverage` 相关份额 | 展示 ×100 加 % |
| **已是百分数** | `ratioComparison.returnRatio`（9.68）、`sellerNationRatios[].ratio`（78）、`newSalesRatio`（v2 实测为 0.0237 小数，需按字段判） | 先看量级：>1.5 视为百分数，≤1.5 视为小数 |

> 归一层的 `pct()` 就是这么判的（`≤1.5` 当比例 ×100）。引用原始响应时先用同一规则验一遍，再决定要不要 ×100。

### 5.2 实测陷阱清单

1. **`categoryId` 必须是完整路径**：`228013:511228:2380871011:511238`。只传末段 `511238` 会 `CATEGORY_NOT_FOUND`。
2. **`category_trend` 必传 `metrics`**：不传就是参数错误，不是「返回空」。
3. **`asin_list` 变体重复计销量**：不传 `bestSellingVariant:true` 时同一父体多行共享父体销量，集中度会虚高；插件默认传 true 并再按 `parent` 去重一次。
4. **`monthlySalesScope` 不是独立销量**：`representative_variant` 表示「父体代表变体」，报告必须标口径。
5. **`category_search` 的 `nodePath` 是中文**：写报告时用 `category_report_detail.name/nodePath`（也是中文）或 `asin_list.nodeLabelPath`（英文），不要中英混拼成一条路径。
6. **退货率是 365 天口径**：`category_demand_report.days=365`；不要与 30 天销量并列成「同期」。
7. **`shelfTime` 是互斥区间**：`l1/l3/l6/l12` 要累加，不能取单项；累加后 ≤1。
8. **分布是 TopN 样本**：`category_trend` / `category_top_list` 默认 `topN=100`，占比分母是**样本**销量，不是类目全量。报告第五节必须标「TopN=100 样本分桶」。
9. **品牌榜只到 Top10**：HHI 只能用样本内份额算并标 `estimated`；品牌表「份额」分母是 Top10 合计，不是类目全量（报告已把列名改成「Top10 内份额」）。
10. **`category_stats_list` 返回的是筛选行**，不是单类目汇总；要单类目汇总用 `category_report_detail`。
11. **`asin_detail` 的 `includeFields`**：不传就没有 `dimensions/weight/variations/profit`，别以为字段不存在。
12. **响应可能超大**：`mcp_call` 超过 60000 字符自动落盘（`savedTo`），用 read 工具读文件，不要把大 JSON 贴回对话。

## 6. MCP v2 字段 → `market.json` 归一字段

一次 `research_category_select` 后，报告以 `market.json` 为准。映射关系（`host/providers/sellersprite-v2.js` + `host/normalize.js`）：

| `market.json` 字段 | 来源（工具/字段） | 刻度约定 |
| --- | --- | --- |
| `provider` / `marketplace` / `month` / `nodeIdPath` / `label` | 参数 + 节点解析 | month 为 `yyyy-MM` 或空串 |
| `totals.products` | `category_report_detail.productCount` | 整数 |
| `totals.units` / `totals.revenue` | `category_report_detail.totalSales/totalRevenue` | 数量/金额（US 为 USD） |
| `avgs.*` | `category_report_detail.avg*` | 同原字段 |
| `concentration.top3BrandCrn` / `top5` / `top10` | `category_top_list(brand).revenueShare` 前 N 之和 | **0~1** |
| `concentration.top3ProductCrn` | `asin_list` 按父体去重后前 3 销量 ÷ `totalSales` | **0~1** |
| `concentration.top3SellerCrn` | **未取到（null）** | 需要时 `category_top_list(dimension:'seller')` |
| `structure.fbaProportion/fbmProportion/amazonSelfProportion` | `category_trend(sellerType)` 的 `productShare ×100` | **百分数（0~100）** |
| `structure.returnRatio` | `category_demand_report.ratioComparison.returnRatio` | **百分数（0~100）**，365 天口径 |
| `newRatio.l1/l3/l6/l12` | `category_trend(shelfTime)` 累加 | **0~1** |
| `distributions.price/rating/ratingsCount/listingDate/sellerCountry/sellerType/apVideo/industrySales/shelfTrend` | `category_trend` 同名 metric 的 `buckets` | `*Share` 0~1 |
| `distributions.brand` | `category_top_list(brand).items` | `revenueShare` 0~1；`brandCoverage:'sample'` |
| `distributions.product` | **空数组**（v2 无商品级分布） | 需要时用 `asin_list` + `price` 过滤推 |
| `distributions.demandTrend` | `category_trend(industrySales)` 按月 | `sales/revenue` |
| `demand.topKeywords[]` | `category_demand_report.popularKeywordItems` | `{keyword, searchVolume}` |
| `demand.monthly[]` | `category_demand_report.goodsTrendItems` | `{date, glanceViews, unitSold}`、`{date, searchVolume, clickCount}` |
| `products[]` | `asin_list`（按父体去重） | `asin/title/price/rating/reviews/brand/seller/sellerSource/units/revenue/listingDays/parentAsin/salesScope` |
| `fetchedAt` | 归一层写入 | ISO 8601 UTC |
| `warnings[]` | 节点层级、父体去重、代表变体口径、样本分布、月份回退、缺 unitCost | 数组 |

## 7. `mcp_call` 补数配方（按需，均付费）

补数前先读第 3 节参数与第 5 节刻度；每次调用前告知用户付费次数。**v2 参数平铺，不要 `request` 包裹。**

### 7.1 补差评挖掘（选品核心）

```json
{"provider":"sellersprite","tool":"asin_review_list","args":{"marketplace":"US","asin":"B0XXXXXXXX","page":{"size":50}}}
```

读法：按星级/时间筛 1~3 星，抽「安装/材质/承重/锈蚀/尺寸不符」主题；评论不足 10 条时标「样本不足」，不要编主题。需要更大样本用 `asin_review_list_extended`（≤500，约 2 分钟）。

### 7.2 补关键词量与 CPC（决定能不能赢）

```json
{"provider":"sellersprite","tool":"keyword_batch_info","args":{"marketplace":"US","keywords":["drawer slides","soft close drawer slides","undermount drawer slides"]}}
```

读法：一次 ≤20 个词，拿搜索量/CPC/供需比/点击集中度；`CPC > 售价 × 8%` 直接标「广告吃掉毛利」。词从 `category_demand_report.popularKeywordItems` 起手最省。

### 7.3 补单品真相（变体/尺寸/重量/利润）

```json
{"provider":"sellersprite","tool":"asin_detail","args":{"marketplace":"US","asins":["B0XXXXXXXX"],"includeFields":["asin","title","brand","price","rating","reviewCount","monthlySales","monthlyRevenue","variations","dimensions","weight","fbaFee","profit","coupon","nodeLabelPath","bsr"]}}
```

读法：`dimensions/weight` 直接喂 FBA 尺寸分段与头程计费重；`variations` 是竞品变体数（不是我方 SKU 数）；`profit` 是厂商毛利率口径，不能当净利率。

### 7.4 补销量与价格趋势

```json
{"provider":"sellersprite","tool":"asin_sales_trend","args":{"marketplace":"US","asin":"B0XXXXXXXX","metrics":["parentSales","childSales"]}}
```

读法：至少 3 个月才谈趋势；单月尖峰 + 其余月份低 = 强季节性。

### 7.5 补广告竞争度

```json
{"provider":"sellersprite","tool":"ads_insights_lookup","args":{"marketplace":"US","asin":"B0XXXXXXXX"}}
```

读法：看该 ASIN 的 SP 投放词与花费结构，判断新品能否用广告撬动；数据缺失就写「未取到」，不要推测 ACOS。

### 7.6 补类目筛选（多类目横向）

```json
{"provider":"sellersprite","tool":"category_stats_list","args":{"marketplace":"US","dataRange":"LAST_30_DAYS","page":{"size":20},"orderField":"fba_ratio","desc":true}}
```

读法：这是**筛选行**列表（可直接用作类目池），不是单类目汇总；`returnRatio` 只在 `LAST_24_MONTHS` 下返回。

### 7.7 查额度 / 发现能力

```json
{"provider":"sellersprite","tool":"quota_remaining","args":{}}
```
```json
{"provider":"sellersprite","tool":"external_search","args":{"limit":20}}
```
```json
{"provider":"sellersprite","tool":"external_detail","args":{"id":"live_keyword_search"}}
```

`quota_remaining` 免费——`research_provider_status` 现在也会顺带返回 `toolCount` 与 `quota.remainingUnits`，不用单独查。`external_search`/`external_detail` 免费（`chargedUnits:0`），用来确认某个能力在不在 v2 目录里，避免瞎试工具名；`external_search` 的 `limit` 上限是 20，传 50 会直接 `INVALID_ARGUMENT`（但**不计费**——v2 对参数错误一律 `chargedUnits:0`，这点和 v1 的失败计费不同）。

### 7.8 补数纪律

- 一次一个工具；同一参数失败最多重试 1 次。
- 补数结果要记：`provider`、`tool`、`args`、抓取时间、`billing.chargedUnits`、是否落盘（`savedTo`）。
- 补数只用于解释/交叉验证已有结论；**不要**用零散补数拼一份「替代 run」的报告。
- 若补数与 `market.json` 冲突：以 run 产物为准并写「口径差异待核」，把两边数值都列出来，不要悄悄选一个。

## 8. 网页登录态取数（sellersprite-web）

### 8.1 什么时候用、怎么用

- **触发条件**：卖家精灵 MCP（mcp.sellersprite.com）需要账号开通 MCP 服务权限；密钥本身有效但没开通时，MCP 侧会返回 `TOOL_NOT_ALLOWED` / `secret_unauthorized`。
- **用法**：把 `research_category_select` 的 `provider` 改成 `'sellersprite-web'`。插件驱动**用户自己**已登录 sellersprite.com 的 Chrome 标签页读取页面，走用户自己的登录态与网页端额度。
- **前提**：用户 Chrome 里已登录 sellersprite.com。未登录时返回 `NOT_LOGGED_IN`，让用户先登录再重试（**不要**尝试绕过登录/验证码/付费墙）。
- **费用口径**：**不消耗 MCP 额度**，但**占用卖家精灵网页端的查询次数**——调用前照样要告知用户。
- **性质**：这是同一数据源的另一条链路，不是绕过鉴权的手段，也不放宽任何数据纪律；未告知用户不要擅自切换链路。
- **注意**：`provider:'sellersprite-web'` 不支持 `month` 参数（网页版取最近可分析月，`manifest.month` 为空串）。

### 8.2 三个页面分别能取到什么

| # | 页面 | 页面形态 | 能取到的字段 | 取不到的东西 |
| --- | --- | --- | --- | --- |
| 1 | **选市场**（细分市场列表） | `/v2/market-research?marketplace=<站点>` | 每行：`rank`、`name`、`nodeIdPath`、样本量（商品/品牌/卖家数）、`totalUnits`（子市场月总销量）、`averageUnits`、`averagePrice`（均价）、`headAverageRevenue`（头部均销额）、`averageRatings`/`averageRating`、`concentration.brandCr3/productCr3/sellerCr3`（页面 Top3 占比）、`structure.fbaProportion/fbmProportion/amazonSelfProportion`、`newItems.count/ratio`、`goodsTotal`（商品总数）、`returnRate`（退货率） | 节点级**月销额**、CR5/CR10、任何分布类指标 |
| 2 | **类目报告**（类目大盘） | `/v2/market-research/1/<nodeIdPath>?topN=10&newReleaseNum=6&currentMonth=` | `sampleProducts`（样本商品数）、`sampleBrandsSellers`、`avgBsr`、`avgUnits`（近30天均销量）、`avgRevenue`（近30天均销售额）、`avgPrice`、`avgRatings`、`avgRating`、`avgSellers`、`grossMargin`（平均毛利率）、`newItems`（新品数量）、`newRatio`（新品占比 %）、`newAvgPrice/newAvgUnits/newAvgRevenue`、`firstListed/lastListed`、`productCr3/brandCr3/sellerCr3`（页面集中度 %）、`peer*Cr3`（同级类目对比）、`topProductsCount`、`goodsTotal` | 节点级**月销额**、`l3/l6/l12` 新品占比、任何 `market_*` 分布 |
| 3 | **查竞品**（Top 商品明细） | `/v3/competitor-lookup/?market=<站点>&nodeIdPathEqual=true&nodeIdPaths=[...]` | 每行：`rank`、`asin`、`parentAsin`、`title`、`brand`、`bsrBig`、`bsrCategory`、`units`（月销量）、`revenue`（月销售额）、`variants`、`price`、`qa`、`reviews`（评分数）、`rating`、`reviewRate`、`fbaFee`、`margin`（毛利率）、`listedDate`（上架时间）、`sellers`（卖家数）、`fulfillment`（FBA/FBM）、`buyBox`、`lqs`、`weight`、`packWeight` | 卖家国别、卖家类型分布、需求趋势、商品集中度 |

- 三次页面读取的来源会记在 `manifest.sources`（`sellersprite-web:选市场` / `:类目报告` / `:查竞品`），便于报告溯源。
- **节点推断的坑**：选市场页按关键词过滤后列出的是「所选节点的**下一级**细分市场」，插件用所有行的 `nodeIdPath` **最长公共前缀**反推所选节点，并在 `warnings` 里提示「若与页面实际选中项不符，请直接传 nodeIdPath」。**web 链路下最好直接传 `nodeIdPath`**，不要只靠关键词。
- 页面改版或渲染失败会导致某个数值取不到（工具会记 warning，如「Top 商品明细未取到」）：按「未取到」处理，不要用常识补。

### 8.3 网页版没有的字段（对照 MCP 的 `market_*` 分布工具）

> 下表左列是**v1 时代的原始工具名**（已下线，仅用于对照历史口径与网页版差异）；v2 的对应能力见第 3、4 节（分布统一走 `category_trend` 的 9 个 metric）。网页版本身没有对应页面。

| MCP 侧（v1 工具名，已下线） | 网页版能拿到的近似物 | 网页版口径 |
| --- | --- | --- |
| `market_price_distribution` | 查竞品页的价格 + 销量 | 由 Top N 样本分桶：0-15 / 15-30 / 30-50 / 50-100 / 100+ |
| `market_ratings_count_distribution` | 查竞品页评分数 | 由 Top N 样本分桶：0-50 / 51-100 / 101-300 / 301-1000 / 1001+ |
| `market_rating_distribution` | 查竞品页评分 | 由 Top N 样本分桶：<4.0 / 4.0-4.3 / 4.3-4.6 / 4.6-5.0 |
| `market_listing_date_distribution` | 查竞品页上架时间 | 由 Top N 样本按年月分组 |
| `market_brand_concentration` | 类目报告页 Top3 品牌占比 + Top 商品品牌聚合 | 类目级看页面 Top3；品牌明细由 Top N 聚合 |
| `market_seller_concentration` | 类目报告页 Top3 卖家占比 | 只有 Top3，无 CR5/CR10 |
| `market_seller_country_distribution` | —— | **无对应页面**，标「未取到」 |
| `market_seller_type_concentration` | 查竞品页 `fulfillment` 字段（FBA/FBM/AMZ） | **无页面级分布**，标「未取到」 |
| `market_product_concentration` | —— | **无对应页面**，标「未取到」 |
| `market_product_demand_trend` | —— | **无对应页面**，标「未取到」 |

结论：网页版的价格带/评论数/评分/上架时间分布是 **Top N 样本推导**，不是类目全量分布；报告里必须标「Top N 样本推导口径」。

### 8.4 从页面数值解析集中度与新品占比

- **集中度刻度**：页面文本形如 `品牌: 62.3%` / `商品: 41.0%` / `卖家: 28.5%`；插件解析时 **÷100 转成 0~1 小数**，与 MCP 版 `*Crn` 同刻度，写报告时再 ×100 加 %。
- **类目级品牌集中度以页面 Top3 品牌占比为准**（`concentration.top3BrandCrn`）；**Top5/Top10 品牌集中度网页版取不到**，标「未取到」，不要用 Top3 推算。
- **卖家集中度**同理取页面 Top3 卖家占比（`concentration.top3SellerCr3`）。
- **品牌 HHI 只能按 Top N 样本内的品牌销量份额计算**，并标 `estimated`：分母是样本内销量，不是类目全量销量。插件用 `market.json` 的 `distributions.brandCoverage='sample'` 标记，报告引擎据此把 HHI 标成估算值。写法：「品牌 HHI xxxx（Top N 样本内销量份额，估算值，非类目全量）」。
- **新品占比**来自类目报告页「新品占比 xx%」，其**窗口由页面当前设置决定（默认 1 个月）**；网页版只落到 `newRatio.l1`，`l3/l6/l12` 为空。写报告时注明窗口，不与 MCP 版的 6 个月口径并列比较，也不当成长趋势。

### 8.5 市场规模与销额的推导

- 网页版**没有节点级月销额**。插件优先用**选市场页的子市场月总销量求和**（`scaleBasis='submarket_sum'`），销额用「该销量 × 类目均价」**估算**。
- 取不到子市场销量时退化为**样本口径**（`scaleBasis='sample'`）：「样本商品数 × 近30天均量」，并写入 `warnings`。
- 两种口径都要在报告里写清公式与输入，不能直接写成「类目月销额 $x」。

### 8.6 Top N 样本推导的局限

1. **样本偏差**：Top N 是头部商品，头部价格带与头部品牌的权重被天然放大，不能代表长尾结构。
2. **分母不同**：样本分布的占比分母是「Top N 销量」，与类目全量销量不同，**不能**与 MCP 版分布占比并列或相加。
3. **N 以实际取到的行数为准**：页面表格行数、解析失败都会让实际行数小于 `limit`；报告里的 N 取 `market.json` 中的实际商品数，不是 `limit`。
4. **分桶是插件口径**：价格带/评论数/评分的分桶阈值由插件定义（见 8.3），与厂商口径不一定一致；报告写「按插件分桶」，不写「卖家精灵分布」。
5. **HHI 只能当参考**：样本 HHI 与类目全量 HHI 不同量级，不能直接与引擎的「品牌 HHI ≥2500」阈值硬比；要判断品牌垄断，用页面 Top3 品牌占比。
6. **新品占比不来自样本**：新品占比来自类目报告页大盘，不要用 Top N 的上架时间反推新品占比。

## 9. 取数质量自检（每次补数/排查后过一遍）

- [ ] `categoryId` 是完整路径（≥3 段），不是末段 ID。
- [ ] `category_report_detail.productCount/totalSales/totalRevenue` 不全为 0；为 0 说明节点不对，不是市场为 0。
- [ ] `category_trend` 调用带了 `metrics`；9 个指标按需取，缺的分布标「未取到」。
- [ ] 集中度/份额在 0~1，结构/退货率在 0~100；越界说明刻度理解错了。
- [ ] `asin_list` 传了 `bestSellingVariant:true`，且报告标注「父体代表变体口径」。
- [ ] 比较集中度时 `topN` 一致；`top3BrandCrn` 与 `category_top_list` 品牌 `revenueShare` 前 3 之和能对上。
- [ ] 退货率注明「近 365 天（选品指南针）」，不写成 30 天。
- [ ] 分布注明「TopN=100 样本分桶」；品牌份额注明「Top10 内份额」；HHI 标 `estimated`。
- [ ] 月份是 `dataMonth`/`currentMonth` 入参；报告不把空 month 写成具体月份，回退时保留 warning。
- [ ] `mcp_call` 参数是平铺的（没有 `request` 包裹），大响应已落盘并记路径。
- [ ] 没有在 args/日志/报告里出现密钥。
- [ ] 网页登录态 run：三个页面的来源都记进了 `manifest.sources`；缺哪个页面就按「未取到」写。
- [ ] 网页登录态 run：节点是显式传的 `nodeIdPath`；分布标了「Top N 样本推导」；HHI 标了样本口径 + 估算；月销额标了估算公式与输入。
