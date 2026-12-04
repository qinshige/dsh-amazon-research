/**
 * dsh-amazon-research —— 亚马逊选品研究（DeepSeek Harness 插件）。
 *
 * 能力：
 *   1. 7 个模型工具：research_provider_status / research_category_select /
 *      research_product_select（四途径 + 九策略 + 十维 + 差异化）/ research_unit_cost / research_runs /
 *      research_page（文本快照 + 编号点击 + 导航/截图，AppleScript 或 CDP 驱动）/ mcp_call；
 *   2. 2 个内嵌技能：amazon-category-selection / amazon-product-selection；
 *   3. 侧栏「选品研究」面板 + 设置页的 HTTP API（host/routes.js）；
 *   4. 数据落盘：$DSH_HOME/amazon-research/（密钥、配置、缓存、运行目录）。
 *
 * 约定（与 dsh-knowledge-base 一致）：
 *   - apply() 同步；可选服务（skills/systemPrompt/webServer）必须经 ctx.inject 惰性挂载；
 *   - 工具注册在 ctx.effect 上，卸载即注销。
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readConfig, resolveDataDir, resolveOutputRoot, outputRootCandidates as outputRootCandidatesFor } from './host/paths.js';
import { Secrets } from './host/credentials.js';
import { Providers } from './host/providers.js';
import { createTools } from './host/tools.js';
import { registerRoutes } from './host/routes.js';
import { resetBrowserCache } from './host/web/chrome.js';

export const name = 'dsh-amazon-research';
export const version = '0.11.0';

/** 工具是硬依赖；缺了它插件没有意义。 */
export const inject = ['tools'];

const SKILLS_DIR = fileURLToPath(new URL('./skills/', import.meta.url));
/** 随包技能的 rank（dsh-skill-filesystem 的 bundled 档位）。 */
const BUNDLED_SKILL_RANK = 600;

/** 反引号常量：系统提示里的工具名用反引号包起来（避免模板字符串转义噪音）。 */
const bt = String.fromCharCode(96);

const GUIDANCE_TEXT = [
  '## Amazon 选品研究（插件 dsh-amazon-research）',
  '本插件只做 Amazon：platform 固定 amazon，站点 US / UK / DE / FR / IT / ES / CA / JP / MX / AU / IN / AE / BR（13 个，卖家精灵 v2 全部支持）。默认站点取插件配置，调用前显式传 marketplace，避免沿用上次站点。',
  '### 类目研究',
  '先加载 amazon-category-selection 技能。research_provider_status 确认 Sellersprite 配置（顺带返回工具数与剩余额度）；未配置 key 时到「选品研究→设置」填写 Secret Key。',
  'research_category_select(platform=amazon, marketplace=US, category 或 nodeIdPath, limit, 可选 unitCost)：v2 链路 6 次调用（category_search → 大盘/分布/品牌榜/需求/头部商品），调用前说明次数。92 分制：normalized=total/92*100，≥80 优秀 / ≥60 良好 / ≥40 一般 / <40 较差，同时报告 score/max 与归一化值。',
  '### 单品研究',
  '先加载 amazon-product-selection 技能。research_product_select(action=plan) 出四途径、九策略、十维与差异化路线；collect 走卖家精灵网页抓 Top 商品生成采集表；screen 做十维体检 + 采购闸门（需求验证→样品验证→小批量测试→可补货），任一明确失败进入停止/淘汰，未知不批准采购。',
  '成本必须自己算清，别抄竞品的毛利率：净利率 = 售价 − 采购 − 头程 − FBA − 关税 − 佣金 − 广告 − 退货 − 其它。用用户指定 costProfile / freightMode / freightPerKgCNY；缺失真实报价写「未取到」，不补零。佣金未显式给时取渠道默认（Amazon 15%、TikTok 6%）；广告 10%、退货 5%、其它 0 是用户假设，不是平台费率。关税按 HTS 申报价计征，税率未知时主表标「未计关税」并给 7.5%/25% 敏感性；FBA 先按包装尺寸判分段，大件/超大件不给费率、净利率记「未知」；退货率给 5%/8%/10.1%/15% 敏感性。竞品变体数只描述竞争结构，我方计划 SKU 数才影响库存复杂度；销售单位（套/对/副）与采购单位不一致时必须给包装对齐件数。',
  '市场证据进闸门：竞品清单（≥5）、关键词结构（月搜索量 + CPC + 首页评论中位数）、差评挖掘（≥10 条 1–3 星）、多周期趋势（≥3 个月）、FTO 检索；缺任一项只停在样品验证。',
  '### 取数纪律',
  'research_runs 读产物；research_page 操作已登录页面，不绕过验证码、登录、限流或付费墙；mcp_call 走卖家精灵 MCP v2（32 工具，参数平铺、无需 request 包裹），优先用高层工具。所有商品数字来自实际数据并记录来源与时间，不编造 ASIN、销量、排名或 HTS 税率。1688/Alibaba 只用于供应链，Google/TikTok/Instagram 只用于解释需求。',
  '读页面用 research_page：先 snapshot 拿编号控件（ref 如 e12，跨快照稳定），再 click/type 传 ref；长页面用 delta=true。navigate/back/forward/reload 做导航，screenshot 只在 CDP 驱动下可用。',
  '浏览器驱动默认 auto：Chrome 开了 --remote-debugging-port 就走 CDP（真实输入、可截图），否则 macOS 回落 AppleScript（需「允许 Apple Events 执行 JavaScript」）；Windows/Linux 只支持 CDP，未开调试端口会直接提示启动命令（插件不会自行启动浏览器）。action=backend 可查看当前驱动与端口。',
].join('\n');

/** 去掉 YAML frontmatter，模型只需要正文（name/description 由技能目录提供）。 */
function stripFrontmatter(raw) {
  if (!raw.startsWith('---')) return raw;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/u.exec(raw);
  return match ? raw.slice(match[0].length).replace(/^\r?\n/u, '') : raw;
}

/** 解析 SKILL.md 的 frontmatter（只取 name/description）。 */
function parseFrontmatter(raw) {
  const meta = {};
  if (!raw.startsWith('---')) return meta;
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return meta;
  const head = raw.slice(3, end);
  for (const line of head.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    meta[match[1]] = value;
  }
  return meta;
}

/** 扫描 skills/ 目录，构造技能候选（每个技能一个目录 + SKILL.md）。 */
async function discoverSkills() {
  let entries = [];
  try {
    entries = await readdir(SKILLS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !['amazon-category-selection', 'amazon-product-selection'].includes(entry.name)) continue;
    const dir = join(SKILLS_DIR, entry.name);
    const file = join(dir, 'SKILL.md');
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      const raw = await readFile(file, 'utf8');
      const meta = parseFrontmatter(raw);
      const skillName = meta.name || entry.name;
      const description = meta.description || 'Amazon 品类选品研究：市场大盘、五维评分、选品报告。';
      skills.push({
        name: skillName,
        description,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: 'dsh-amazon-research',
        source: 'bundled',
        resourceBase: { kind: 'directory', path: dir },
        rank: BUNDLED_SKILL_RANK,
        locator: file,
        body: stripFrontmatter(raw),
      });
    } catch {
      /* 单个技能读取失败不影响其它技能 */
    }
  }
  return skills;
}

let skillCache = null;
const skillProvider = {
  name: 'dsh-amazon-research',
  async list() {
    if (!skillCache) skillCache = await discoverSkills();
    return skillCache.map(({ body, ...candidate }) => candidate);
  },
  async get(candidate) {
    const hit = skillCache?.find((skill) => skill.name === candidate.name);
    if (hit) {
      const { body, locator, ...rest } = hit;
      return { ...rest, content: body };
    }
    const raw = await readFile(candidate.locator, 'utf8');
    return {
      name: candidate.name,
      description: candidate.description,
      invocation: candidate.invocation,
      provider: 'dsh-amazon-research',
      source: 'bundled',
      resourceBase: candidate.resourceBase,
      content: stripFrontmatter(raw),
    };
  },
};

/**
 * @param {any} ctx - 宿主 Cordis 上下文
 * @param {{ dataDir?: string }} [config] - cordis.patch.yml 中本行的 config
 */
export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(config?.dataDir);
  const secrets = new Secrets(ctx, dataDir);
  const providers = new Providers({ secrets });
  const deps = { ctx, dataDir, secrets, providers, version };

  // ① 工具
  ctx.effect(() => {
    const disposers = createTools(deps).map((tool) => ctx.tools.register(tool));
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* 已注销 */
        }
      }
      // 关闭 CDP WebSocket，避免插件重载后旧连接和 pending 请求继续存活。
      resetBrowserCache({ closeConnections: true });
    };
  }, 'dsh-amazon-research: tools');

  // ② 可选能力：技能目录、系统提示、面板 HTTP 路由
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (host) => {
      try {
        const skills = host.skills || host.get?.('skills');
        if (skills && typeof skills.registerProvider === 'function') skills.registerProvider(() => skillProvider);
      } catch (error) {
        console.warn('[dsh-amazon-research] 技能注册失败：' + String(error?.message ?? error));
      }
    });

    ctx.inject(['systemPrompt'], (host) => {
      try {
        const service = host.get?.('systemPrompt');
        if (service && typeof service.section === 'function') {
          service.section({ name: 'dsh-amazon-research', order: 3060, text: GUIDANCE_TEXT });
        }
      } catch {
        /* 说明缺失只影响可发现性 */
      }
    });

    ctx.inject(['webServer'], (host) => {
      try {
        const dispose = registerRoutes(host, deps);
        if (typeof dispose === 'function') host.effect(() => dispose, 'dsh-amazon-research: routes');
      } catch (error) {
        console.warn('[dsh-amazon-research] 面板路由注册失败：' + String(error?.message ?? error));
      }
    });
  }

  // ③ 预热读配置 + 自愈：把历史运行的绝对路径补登记到运行登记表，
  //    这样即使宿主 cwd 不是工作区、产物写在别处，面板也能列出来。
  void (async () => {
    try {
      const cfg = await readConfig(dataDir);
      resolveOutputRoot(cfg);
      const { backfillRunIndex } = await import('./host/runs.js');
      await backfillRunIndex(dataDir, outputRootCandidatesFor(cfg));
    } catch {
      /* 自愈失败不影响主流程 */
    }
  })();
}

export { Secrets, Providers };
