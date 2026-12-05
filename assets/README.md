# 发布素材说明（assets/）

## 封面图

- `assets/cover-16x9.png` — **1600 × 900（16:9）**，241,510 bytes（约 236 KB，远低于 5 MB）。
- 底图为**站点真实界面无头浏览器截图**（公网首页，包含品牌标识、检索区与真实卡片布局）；下半部叠加渐变遮罩与模糊，对含真实校名的卡片区域做了脱敏处理，不会在封面中读出真实学校名称。
- 主文案：「择校口碑站 / 归纳是索引，原文才是答案」；副文案标注赛道路线与产品约束（不打分 · 不排名 · 不编造）。

## ICON 正方形候选（3 个）

| 文件 | 尺寸 | 大小 | 设计含义 |
|---|---|---|---|
| `assets/icon-a.png` | 512 × 512 | 117,081 bytes | **印章字标**：品牌红圆角印章 + 「择」字，与站点页头图标一致，适合 favicon / 应用图标 |
| `assets/icon-b.png` | 512 × 512 | 27,767 bytes | **五维花瓣**：五色花瓣对应五个口碑维度，中心「择」字，适合赛事展板与宣传物料 |
| `assets/icon-c.png` | 512 × 512 | 108,272 bytes | **原文回链**：双对话气泡 + 「原文 ↗」，呼应「归纳是索引，原文才是答案」的核心主张 |

三者均为纯 SVG/CSS 自绘后截图，不含真实人名、校名、联系方式或密钥。

## 生成方式（可复现）

```bash
# 1) 抓站点真实界面截图（Windows 绝对路径；Chrome 写文件需要绝对路径）
"/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new \
  --disable-gpu --hide-scrollbars --window-size=1600,900 \
  --virtual-time-budget=12000 \
  --screenshot="C:/.../assets/_site_raw.png" \
  "https://<站点首页>/"

# 2) 生成 4 个 HTML 画布（封面 + 3 个 ICON）
python scripts/build_release_assets.py

# 3) 逐个截图为 PNG
"/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new \
  --disable-gpu --hide-scrollbars --window-size=1600,900 \
  --screenshot="C:/.../assets/cover-16x9.png" \
  "file:///C:/.../assets/_build/cover.html"
```

`assets/_build/` 与 `assets/_site_raw.png` 为中间产物，已在 `.gitignore` 中忽略，不入库。

## 脱敏与规格核对

- 全部 4 张 PNG 已核验：尺寸分别为 1600×900（16:9）与 512×512（正方形），单文件均 < 5 MB。
- `PLAN-FINAL.md` 已复扫：无真实姓名、无真实学校名称、无手机号、无邮箱、无任何密钥；封面底图的真实校名区域已模糊脱敏。
