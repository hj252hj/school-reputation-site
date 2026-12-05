# 择校口碑站 · 核心模块（代码-DeepSeekFlash 赛马实现）

知乎黑客松 S3「择校口碑站」关键模块独立实现：**口碑归纳 / 五维聚合 / 防编造回链校验**。

- 纯 ESM 标准 JS，`core/` 零 Node 专属依赖，可直接被 Cloudflare Worker 导入
- 零外部 npm 依赖，测试用 Node 原生 `node:sqlite` 只读本地缓存，**全程不联网**
- 密钥只从调用方注入，不进代码、不进日志、错误信息一律打码

## 目录

```
core/
  text.js         纯文本工具：HTML 剥离、比对归一化、最长公共子串、n-gram、数字抽取与中文数字换算
  classifier.js   归一化 / 五维归类 / 时间分层 / 排序 / 去重
  summarizer.js   DeepSeek（OpenAI 兼容）归纳 + 有限重试 + 结构化失败
  verifier.js     四道防编造闸门 + 规则原文摘录降级
  mentor.js       导师口碑卡（只收正面公开帖，无任何评分/排名）
  index.js        统一导出 + buildSchoolCard / buildCompareCard
tests/
  fixtures.mjs    只读 SQLite 抽三校真实数据 + mock fetch 工厂
  run_tests.mjs   264 条自动化用例
  demo_real.mjs   真实数据端到端演示（无 Key 全链路降级）
```

## 运行

```bash
node tests/run_tests.mjs    # 自测：264 用例
node tests/demo_real.mjs    # 真实缓存数据端到端演示
```

## 核心设计

### 1. 五维聚合（classifier.js）

| 维度 | key | 关键词示例 |
|---|---|---|
| 宿舍 | `dorm` | 宿舍、寝室、上床下桌、独卫、空调 |
| 食堂 | `food` | 食堂、饭菜、伙食、打饭、窗口 |
| 就业 | `career` | 就业、校招、实习、保研、offer、薪资 |
| 学习氛围 | `study` | 学习、自习、图书馆、学风、绩点、科研 |
| 城市生活 | `city` | 城市、地铁、商圈、生活成本、气候 |

- **一条多主题帖子可同时归入多个维度**，同 `id`/`url` 去重
- **时间分层严格按 `EditTime`**（最后编辑时间）：`recent3m` ≤90 天 / `within1y` 91–365 天 / `older` >365 天或缺失
- **排序**：`voteUp` 降序 → `commentCount` 降序 → `editTime` 降序（第三级保证确定性）
- **`voteUp === 0` 冷门帖全量保留**，绝不按赞过滤；每个维度单独统计 `zeroVoteCount` 供审计
- **样本 < 3 → `sufficient: false`、`insufficientNote: "数据不足"`，绝不调 AI**

### 2. 防编造回链校验（verifier.js）—— 本实现的核心

每条 LLM 结论必须依次通过四道闸门，任一失败整条丢弃：

**闸 1 · 引用完整性**
`refs` 非空；每个索引为整数且在 `[0, posts.length-1]`；映射出的帖子必须带非空 `url`（回链不可为空）。越界、负数、空引用直接毙。

**闸 2 · 字面依据**（拦「看着合理但原文没说」）
- claim 按 `，。；！？、` 切成分句
- 每个分句归一化（去标点/空白/大小写，仅留中英文数字）后与引用帖的 `title + plainExcerpt` 比对
- 单分句「被支撑」判定（任一满足）：最长公共子串 ≥ 6 字；或 2-gram 覆盖 ≥ 50%；或至少 2 组 3-gram 命中
- 整条 claim 需满足：**≥60% 分句被支撑** 且 **至少一处 8 字以上强命中**（后者防止靠「宿舍」「学校」等泛词拼凑）

**闸 3 · 数字一致性**（拦凭空捏造的数字/评分/排名）
- 抽取 claim 中全部阿拉伯数字（含全角转半角）与中文数量词（`三块钱`、`四人间`、`12元`）
- 允许集合 = 引用帖正文里的所有数字 + 该帖 `voteUp` / `commentCount` / 编辑年份
- 任一数字无法追溯（容差 ±0.05）→ 整条毙，原因精确到 `unsupported_number:800`
- **闸 3 排在闸 2 之前**：编造数字是最严重的幻觉，必须报出精确原因而不是被笼统归为「依据不足」

**闸 4 · 合规词**
命中 `高赞评论 / 综合评分 / 排名 / 星级 / 第一` 等任一定性词 → 整条毙。

**通过后**每条结论挂载 `citations: [{ id, title, url, author, editTime, voteUp, commentCount }]`。

### 3. 自动降级（verifier.js）

| 触发条件 | 输出 |
|---|---|
| `posts.length < 3` | `mode: "insufficient"`，`claims: []`，`notice: "样本少于 3 条，数据不足，不做归纳"` |
| 样本 ≥ 3 但 LLM 不可用/超时/无 Key/校验后 0 条 | `mode: "fallback_rule"`，`degraded: "llm"`，`notice: "以下为原文摘录，未经 AI 归纳"` |

降级取排序 Top 3 原帖摘录，**逐条绑定该帖 `url` + `author`**。摘录句优先选含维度关键词且有实质内容的句子（去掉关键词后仍 ≥6 字），避免摘到跑题首句；始终是原文逐字摘录，不做任何改写。

### 4. LLM 调用（summarizer.js）

- DeepSeek 官方 OpenAI 兼容接口，默认 `deepseek-chat`、`temperature: 0`、`response_format: { type: "json_object" }`、超时 15s
- 只传归一化字段 `{idx,title,plainExcerpt,author,voteUp,commentCount,editTime}`，Prompt 明令禁止外部先验知识
- **重试策略**（绝不死循环）：4xx/401/403/429/JSON 解析失败 **0 重试**；超时/网络/5xx **最多 1 次**，然后结构化返回
- 任何路径不抛未捕获异常；错误信息中 `apiKey` 与任何 `sk-` 长串一律打码为 `[REDACTED]`

### 5. 导师卡（mentor.js）

- 正向词命中 **且** 不含任何负向/避雷词才收录；负向词优先剔除
- 先摘掉「不push」「不pua」等否定式，避免正向表述被负向词误伤
- **输出对象不含任何 score/rating/rank/star/level 字段**
- 固定 `note: "口碑推荐，非全面评价"`、`disclaimer: "仅收录公开正面讨论，未收录不代表负面"`

### 6. 两校对比（index.js）

5 维并排；任一侧 `sufficient === false` → 该维 `comparable: false`、`note: "样本不足，不做对比"`；顶层 `verdict: null`，**不做谁赢判决**。

## 自测覆盖（264 用例）

| 组 | 内容 |
|---|---|
| A 真实数据 | 三校真实缓存：归一化字段契约、空作者兜底、精选评论标注、五维聚合、排序、0 赞帖全保留、时间分层边界、跨主题去重 |
| B 防编造 | 正常通过、空/越界 ref、虚构 URL、幻觉句、编造数字、合规词、全拦后降级、部分通过、样本不足 |
| C 异常降级 | 无 Key（0 调用）、样本不足（0 调用）、401/429（0 重试）、500（1 重试）、超时（受控）、网络错误、非法 JSON、Key 不泄露、越界 refs 清洗、端到端降级 |
| D 样本不足 | `<3` 不触发 LLM、冷门校不崩 |
| E 导师卡 | 正面保留、避雷/压榨剔除、无打分排名字段、固定免责、精选透传、不push 不误判 |
| F 两校对比 | 正常可比、单侧不足降级、参数校验 |
| G 安全配置 | core 零 Node 依赖、无硬编码密钥、默认无 mock 假数据、默认配置契约、文案合规、五维关键词 |

## 三处必查自审

1. **config 默认值**：`resolveLlmConfig` 中 `apiKey` 默认空串，只能外部注入；默认 endpoint/model/temperature/json_object/timeout 全部符合任务书；不存在任何内置假数据冒充真实数据（G3/G4 用例锁定）。
2. **密钥隔离**：core 全文件无 `sk-` 硬编码（G2）；错误信息经 `scrub()` 打码（C9 断言返回对象不含明文 Key 及片段）；Key 只经 `Authorization` 头传给 `fetchFn`，不落任何日志。
3. **校验与降级缺失分支**：`refs` 空/越界/负数、引用帖缺 url、分句无依据、数字不可追溯、合规词命中、LLM 各类失败、样本不足 —— 每条都有独立用例，且全部落到明确的结构化输出而非抛异常。
