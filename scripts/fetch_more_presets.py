# -*- coding: utf-8 -*-
"""可选：为 pending_sync 学校真采预置数据（用户显式运行 + 配置密钥时才联网）。

硬规矩：
  * 默认零联网；只有用户显式执行本脚本且环境变量 ZHIHU_API_KEY 非空时才请求；
  * 直接调用知乎开放平台真实 HTTP 接口（Bearer + 秒级 X-Request-Timestamp）；
  * Count=10 上限、不翻页；仅网络错误/超时/5xx 重试 ≤2 次；
    401/403/429/配额耗尽 0 重试；24h SQLite 缓存；全局硬上限 MAX_CALLS；
  * 绝不编造帖子或链接；失败条目保持 pending_sync；
  * 密钥只从环境变量读取，绝不写入缓存/代码/日志。

用法：
  ZHIHU_API_KEY=<你的密钥> python scripts/fetch_more_presets.py
"""
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PRESETS = os.path.join(ROOT, "web", "data", "presets.json")
CACHE_DB = os.path.join(ROOT, ".fetch_cache.sqlite3")  # .gitignore 已忽略

API = "https://developer.zhihu.com/api/v1/content/zhihu_search"
TOPICS = [("宿舍", "dorm"), ("食堂", "canteen"), ("就业", "career")]
CACHE_TTL = 24 * 3600
MAX_CALLS = 7 * 3      # 7 校 × 3 关键词的硬上限；无翻页
MAX_RETRIES = 2
CALLS = {"network": 0, "cache": 0, "blocked": 0}


def secret():
    return os.environ.get("ZHIHU_API_KEY", "").strip()


def db():
    con = sqlite3.connect(CACHE_DB)
    con.execute(
        "CREATE TABLE IF NOT EXISTS resp "
        "(cache_key TEXT PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL)"
    )
    con.commit()
    return con


def cache_get(con, key):
    row = con.execute("SELECT ts, payload FROM resp WHERE cache_key=?", (key,)).fetchone()
    if row and time.time() - row[0] < CACHE_TTL:
        try:
            return json.loads(row[1])
        except Exception:
            return None
    return None


def cache_put(con, key, payload):
    con.execute(
        "INSERT OR REPLACE INTO resp(cache_key,ts,payload) VALUES(?,?,?)",
        (key, int(time.time()), json.dumps(payload, ensure_ascii=False)),
    )
    con.commit()


def request(query, key):
    """真实 HTTP 请求；返回 (payload|None, from_cache)。无密钥/超限时零调用。"""
    cached = cache_get(CACHE, key)
    if cached is not None:
        CALLS["cache"] += 1
        return cached, True
    token = secret()
    if not token:
        print("  跳过：未配置 ZHIHU_API_KEY，保持 pending_sync，绝不编造数据。")
        return None, False
    if CALLS["network"] >= MAX_CALLS:
        CALLS["blocked"] += 1
        print("  跳过：已达硬上限 %d 次，停止请求。" % MAX_CALLS)
        return None, False

    params = urllib.parse.urlencode({"Query": query, "Count": 10})
    url = API + "?" + params
    for attempt in range(MAX_RETRIES + 1):
        CALLS["network"] += 1
        req = urllib.request.Request(url, method="GET")
        req.add_header("Authorization", "Bearer " + token)
        req.add_header("X-Request-Timestamp", str(int(time.time())))
        req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            code = exc.code
            if code in (401, 403, 429) or code == 402:  # 鉴权/限流/配额：0 重试
                print("  上游返回 %d，鉴权/限流/配额类错误，不重试。" % code)
                return None, False
            if 500 <= code <= 599 and attempt < MAX_RETRIES:
                print("  上游 %d，第 %d 次重试。" % (code, attempt + 1))
                continue
            return None, False
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if attempt < MAX_RETRIES:
                print("  网络错误（%s），第 %d 次重试。" % (type(exc).__name__, attempt + 1))
                continue
            return None, False
        if payload.get("Code") == 0:
            cache_put(CACHE, key, payload)
            return payload, False
        # 业务错误码：20001 鉴权 / 30001 限流，一律不重试
        print("  业务错误 Code=%s，停止。" % payload.get("Code"))
        return None, False
    return None, False


def normalize(item, school, dim, query):
    edit = int(item.get("EditTime") or item.get("CreateTime") or 0)
    text = " ".join(str(item.get("ContentText") or item.get("Headline") or "").split())
    return {
        "id": str(item.get("ContentID") or ""),
        "title": " ".join(str(item.get("Title") or "").split())[:200],
        "excerpt": text[:420],
        "url": str(item.get("Url") or ""),
        "author": str(item.get("AuthorName") or "知乎用户").strip()[:40] or "知乎用户",
        "voteUpCount": int(item.get("VoteUpCount") or 0),
        "commentCount": int(item.get("CommentCount") or 0),
        "editTime": edit,
        "date": datetime.fromtimestamp(edit).strftime("%Y-%m-%d") if edit else "",
        "contentType": str(item.get("ContentType") or "")[:30],
        "comments": [
            {"content": " ".join(str(c.get("Content") or "").split())[:300]}
            for c in (item.get("CommentInfoList") or [])
            if isinstance(c, dict) and c.get("Content")
        ][:3],
        "dimension": dim,
        "school": school,
        "query": query,
        "capturedAt": datetime.now().strftime("%Y-%m-%d"),
    }


def main():
    global CACHE
    if not secret():
        print("未配置 ZHIHU_API_KEY：本次不联网、不改动预置文件。")
        return 0
    with open(PRESETS, "r", encoding="utf-8") as f:
        doc = json.load(f)
    CACHE = db()
    changed = 0
    try:
        for school in doc["schools"]:
            if school.get("status") != "pending_sync":
                continue
            all_posts = []
            for topic_cn, dim in TOPICS:
                query = "%s %s" % (school["name"], topic_cn)
                key = "%s|%s|%s" % (school["name"], dim, query)
                payload, _ = request(query, key)
                if not payload:
                    continue
                items = (payload.get("Data") or {}).get("Items") or []
                posts = [
                    normalize(it, school["name"], dim, query)
                    for it in items
                    if isinstance(it, dict) and it.get("Url")
                ]
                posts.sort(key=lambda p: (p["voteUpCount"], p["commentCount"]), reverse=True)
                school.setdefault("dimensions", {})[dim] = {
                    "label": topic_cn, "postCount": len(posts), "posts": posts
                }
                all_posts.extend(posts)
            if all_posts:
                school["status"] = "ready"
                school["source"] = "real_api_fetch"
                school["posts"] = sorted(
                    all_posts, key=lambda p: (p["voteUpCount"], p["commentCount"]), reverse=True
                )
                school["postCount"] = len(all_posts)
                changed += 1
                print("  %s：真采 %d 条。" % (school["name"], len(all_posts)))
            else:
                print("  %s：无可用真实数据，保持 pending_sync。" % school["name"])
    finally:
        CACHE.close()
    if changed:
        doc["generatedAt"] = datetime.now().astimezone().isoformat(timespec="seconds")
        with open(PRESETS, "w", encoding="utf-8", newline="\n") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
            f.write("\n")
    print("调用计数：%s" % json.dumps(CALLS, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
