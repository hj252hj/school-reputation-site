#!/usr/bin/env node
/**
 * demo_real.mjs —— 用真实缓存数据跑一遍端到端，人工检视输出质量。
 * 不联网、不调 LLM（无 Key），验证「无 Key 全链路降级为规则摘录」的表现。
 *
 * 运行：node tests/demo_real.mjs
 */

import { buildSchoolCard, buildCompareCard, aggregateMentor } from "../core/index.js";
import { loadSchoolPosts, SCHOOLS, closeDb } from "./fixtures.mjs";

function line(c = "─", n = 60) {
  return c.repeat(n);
}

async function main() {
  for (const school of SCHOOLS) {
    const card = await buildSchoolCard({
      school,
      rawPosts: loadSchoolPosts(school),
      llmConfig: { apiKey: "" }, // 无 Key → 全链路降级
    });

    console.log("\n" + line("═"));
    console.log(`【${card.school}】帖子 ${card.totalPosts} 条 | 充足维度 ${card.sufficientDimensions}/5 | 模型 ${card.meta.model}`);
    console.log(line("═"));

    for (const key of card.dimensionOrder) {
      const d = card.dimensions[key];
      const layers = `${d.timeLayers.recent3m}/${d.timeLayers.within1y}/${d.timeLayers.older}`;
      console.log(
        `\n▌${d.label}(${key})  帖子 ${d.count} 条 | ${d.sufficient ? "✅充足" : "⚠️" + d.insufficientNote}` +
          ` | 时间分层(近3月/1年内/更早) ${layers} | 0赞帖 ${d.zeroVoteCount} | 精选评论帖 ${d.featuredCommentPosts}`
      );
      if (!d.sufficient) {
        console.log(`   → ${d.notice}`);
        continue;
      }
      console.log(`   模式: ${d.mode}${d.degraded ? " (降级:" + d.degraded + ")" : ""}${d.notice ? " | " + d.notice : ""}`);
      d.claims.forEach((c, i) => {
        const cite = c.citations && c.citations[0];
        const tail = cite ? `  ← ${cite.author} | 赞${cite.voteUp} 评${cite.commentCount} | ${cite.url.slice(0, 52)}…` : "";
        console.log(`   ${i + 1}. ${c.text}`);
        if (tail) console.log(`      ${tail}`);
      });
    }
  }

  // 两校对比
  console.log("\n" + line("═"));
  console.log("【两校对比】清华大学 vs 安徽师范大学");
  console.log(line("═"));
  const a = await buildSchoolCard({ school: "清华大学", rawPosts: loadSchoolPosts("清华大学"), llmConfig: { apiKey: "" } });
  const b = await buildSchoolCard({ school: "安徽师范大学", rawPosts: loadSchoolPosts("安徽师范大学"), llmConfig: { apiKey: "" } });
  const cmp = buildCompareCard({ cardA: a, cardB: b });
  console.log("说明: " + cmp.note);
  for (const key of cmp.dimensionOrder) {
    const r = cmp.rows[key];
    console.log(`  ${r.label}: A=${r.sideA ? r.sideA.count : 0}条 B=${r.sideB ? r.sideB.count : 0}条 → ${r.comparable ? "可比" : r.note}`);
  }

  // 导师卡（用真实数据里任意导师名做演示：取清华就业维度的作者）
  console.log("\n" + line("═"));
  console.log("【导师卡】演示：以清华真实帖子中出现的一个作者名做过滤");
  console.log(line("═"));
  const posts = loadSchoolPosts("清华大学");
  const firstAuthor = posts.find((p) => p.AuthorName)?.AuthorName;
  const m = aggregateMentor({ school: "清华大学", mentor: firstAuthor, rawPosts: posts });
  console.log(`  导师过滤词: ${firstAuthor} | note: ${m.note} | disclaimer: ${m.disclaimer}`);
  console.log(`  命中 ${m.count} 条（扫描 ${m.meta.scanned}，负向剔除 ${m.meta.excludedNegative}，无正向信号 ${m.meta.excludedNoSignal}）`);

  closeDb();
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
