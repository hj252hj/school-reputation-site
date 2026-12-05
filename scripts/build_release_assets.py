# -*- coding: utf-8 -*-
"""生成发布材料用的 HTML 画布（封面 + 3 个 ICON 候选），再由无头 Chrome 截图为 PNG。

封面以站点真实界面截图做底，并对含真实校名的卡片区域做遮罩+模糊脱敏；
ICON 全部为纯 SVG/CSS 自绘，不含任何真实人名、校名、联系方式或密钥。
"""
import base64
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
BUILD = os.path.join(ASSETS, "_build")
os.makedirs(BUILD, exist_ok=True)

raw_path = os.path.join(ASSETS, "_site_raw.png")
with open(raw_path, "rb") as f:
    b64 = base64.b64encode(f.read()).decode("ascii")

FONT = '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif'

cover = """<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:1600px;height:900px;overflow:hidden}
body{position:relative;font-family:%s;color:#fff;background:#0e121b}
.bg{position:absolute;inset:0;background-image:url(data:image/png;base64,%s);background-size:1600px 900px;background-position:top left}
.veil{position:absolute;left:0;right:0;top:380px;bottom:0;
  background:linear-gradient(180deg,rgba(14,18,27,.55) 0%%,rgba(14,18,27,.93) 18%%,rgba(14,18,27,.975) 60%%,rgba(14,18,27,.985) 100%%);
  backdrop-filter:blur(9px)}
.accent{position:absolute;left:0;top:380px;width:12px;height:520px;background:linear-gradient(180deg,#c0392b,#f0a08e)}
.tag{position:absolute;right:74px;top:414px;font-size:22px;letter-spacing:2px;color:rgba(255,255,255,.78)}
.block{position:absolute;left:96px;top:466px;width:1240px}
.kicker{font-size:22px;color:#f3b7ac;letter-spacing:4px;margin-bottom:12px}
h1{font-size:82px;line-height:1.1;letter-spacing:6px;font-weight:800;margin-bottom:14px}
.sub{font-size:34px;letter-spacing:3px;color:rgba(255,255,255,.92);margin-bottom:26px}
.chips{display:flex;gap:16px;margin-bottom:24px}
.chips span{font-size:22px;padding:8px 22px;border:1px solid rgba(255,255,255,.42);border-radius:999px;
  background:rgba(255,255,255,.08);letter-spacing:1px}
.foot{font-size:20px;color:rgba(255,255,255,.7);letter-spacing:1px}
.rule{position:absolute;left:96px;right:74px;bottom:88px;height:1px;background:rgba(255,255,255,.22)}
.bottom{position:absolute;left:96px;bottom:38px;font-size:19px;color:rgba(255,255,255,.72);letter-spacing:1px}
</style></head><body>
<div class="bg"></div><div class="veil"></div><div class="accent"></div>
<div class="tag">知乎黑客松 S3 · AI × 知识与探索</div>
<div class="block">
  <div class="kicker">基于公开真实讨论的择校口碑参考</div>
  <h1>择校口碑站</h1>
  <div class="sub">归纳是索引，原文才是答案</div>
  <div class="chips"><span>五维口碑</span><span>逐条溯源</span><span>不打分 · 不排名 · 不编造</span></div>
  <div class="foot">按最后编辑时间分层 · 数据不足明示 · 平台精选非按赞排序</div>
</div>
<div class="rule"></div>
<div class="bottom">静态预置零等待 · 24 小时缓存 · 密钥隔离 · 全程可零成本运行</div>
</body></html>
""" % (FONT, b64)

with open(os.path.join(BUILD, "cover.html"), "w", encoding="utf-8") as f:
    f.write(cover)

# ---------------- ICON 候选 A：印章式品牌字标 ----------------
icon_a = """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:512px;height:512px;background:transparent}
svg{display:block}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#d04635"/><stop offset="1" stop-color="#96281b"/></linearGradient></defs>
  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#g)"/>
  <rect x="42" y="42" width="428" height="428" rx="90" fill="none" stroke="rgba(255,255,255,.32)" stroke-width="4"/>
  <text x="256" y="304" text-anchor="middle" font-size="228" font-weight="800" fill="#ffffff"
        font-family="Microsoft YaHei, SimSun, serif">择</text>
  <g fill="rgba(255,255,255,.9)">
    <circle cx="176" cy="386" r="9"/><circle cx="216" cy="386" r="9"/><circle cx="256" cy="386" r="9"/>
    <circle cx="296" cy="386" r="9"/><circle cx="336" cy="386" r="9"/>
  </g>
</svg></body></html>"""

# ---------------- ICON 候选 B：五维花瓣 ----------------
icon_b = """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:512px;height:512px;background:transparent}
svg{display:block}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect x="0" y="0" width="512" height="512" rx="112" fill="#fdf3f1"/>
  <g opacity=".95">
    <circle cx="256" cy="126" r="62" fill="#c0392b"/>
    <circle cx="380" cy="216" r="62" fill="#e08b3e"/>
    <circle cx="332" cy="358" r="62" fill="#0f6fc1"/>
    <circle cx="180" cy="358" r="62" fill="#2f8f65"/>
    <circle cx="132" cy="216" r="62" fill="#7a5cc4"/>
  </g>
  <circle cx="256" cy="252" r="96" fill="#ffffff" stroke="#e5d3cf" stroke-width="6"/>
  <text x="256" y="282" text-anchor="middle" font-size="104" font-weight="800" fill="#c0392b"
        font-family="Microsoft YaHei, SimSun, serif">择</text>
  <text x="256" y="464" text-anchor="middle" font-size="26" fill="#6b7280"
        font-family="Microsoft YaHei, sans-serif" letter-spacing="6">五维口碑</text>
</svg></body></html>"""

# ---------------- ICON 候选 C：原文回链对话 ----------------
icon_c = """<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:512px;height:512px;background:transparent}
svg{display:block}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs><linearGradient id="b" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#1f2a44"/><stop offset="1" stop-color="#0f6fc1"/></linearGradient></defs>
  <rect x="0" y="0" width="512" height="512" rx="112" fill="url(#b)"/>
  <rect x="66" y="126" width="268" height="164" rx="42" fill="rgba(255,255,255,.94)"/>
  <path d="M126 288 L104 350 L190 288 Z" fill="rgba(255,255,255,.94)"/>
  <g fill="#9aa7bd"><rect x="106" y="170" width="184" height="14" rx="7"/>
    <rect x="106" y="204" width="150" height="14" rx="7"/>
    <rect x="106" y="238" width="118" height="14" rx="7"/></g>
  <rect x="186" y="238" width="268" height="164" rx="42" fill="#c0392b"/>
  <path d="M366 402 L392 458 L404 402 Z" fill="#c0392b"/>
  <text x="320" y="320" text-anchor="middle" font-size="76" font-weight="700" fill="#fff"
        font-family="Microsoft YaHei, sans-serif">原文 ↗</text>
  <circle cx="92" cy="418" r="26" fill="none" stroke="rgba(255,255,255,.7)" stroke-width="8"/>
  <path d="M78 418 h28 M106 418 l-12 -12 M106 418 l-12 12" stroke="rgba(255,255,255,.7)" stroke-width="8" fill="none" stroke-linecap="round"/>
</svg></body></html>"""

for name, doc in [("icon-a.html", icon_a), ("icon-b.html", icon_b), ("icon-c.html", icon_c)]:
    with open(os.path.join(BUILD, name), "w", encoding="utf-8") as f:
        f.write(doc)

print("生成画布：", os.listdir(BUILD))
