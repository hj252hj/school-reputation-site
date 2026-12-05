#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从本地 SQLite 缓存（只读）提取三校真实帖子与真实热榜，生成前端可直接读取的预置 JSON。

硬规矩：
  * 仅读取 zhihu_cache.sqlite3，绝不联网、绝不编造、绝不写入源目录；
  * 只提取 probe.py 已实测的三所学校 × 宿舍/食堂/就业的真实查询；
  * 其余热门学校仅登记目录条目 status=pending_sync，不含任何帖子或假链接；
  * 不读取、不打印任何密钥。

用法：python scripts/extract_presets.py
"""
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections import OrderedDict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SOURCE_DB = os.path.join(
    os.path.dirname(ROOT), "zhihu_probe", "zhihu_cache.sqlite3"
)
OUT_SCHOOLS = os.path.join(ROOT, "web", "data", "presets.json")
OUT_HOT = os.path.join(ROOT, "web", "data", "hot.json")

SCHOOLS = ["清华大学", "安徽师范大学", "芜湖职业技术学院"]
TOPICS = [
    ("宿舍", "dorm"),
    ("食堂", "canteen"),
    ("就业", "career"),
]
# 其余热门校：仅登记目录，禁止任何预置帖子/链接
PENDING_SCHOOLS = [
    "北京大学", "浙江大学", "复旦大学", "南京大学",
    "上海交通大学", "武汉大学", "华中科技大学",
]

# probe.py 中查询标签 -> cache_key 的算法（sha256(label|argv 空格拼接)）
def cache_key_for(label, argv):
    return hashlib.sha256(
        ("%s|%s" % (label, " ".join(argv))).encode("utf-8")
    ).hexdigest()


def expected_keys():
    keys = {}
    for school in SCHOOLS:
        for topic_cn, dim in TOPICS:
            query = "%s %s" % (school, topic_cn)
            label = "知乎搜索-" + query
            argv = ["search", "zhihu", "--query", query, "--count", "10"]
            keys[cache_key_for(label, argv)] = (school, dim, query)
    # 热榜探路：hot --limit 20（标签为“热榜”）
    keys[cache_key_for("热榜", ["hot", "--limit", "20"])] = ("__hot__", "hot", "热榜")
    return keys


def clean_text(value, limit=None):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:limit] if limit else text


def normalize_post(item, school, dim, query, ts):
    """将知乎真实 Item 归一化为前端结构；不做任何主观归纳。"""
    edit_time = int(item.get("EditTime") or item.get("CreateTime") or 0)
    return {
        "id": str(item.get("ContentID") or ""),
        "title": clean_text(item.get("Title"), 200),
        "excerpt": clean_text(item.get("ContentText") or item.get("Headline"), 420),
        "url": str(item.get("Url") or ""),
        "author": clean_text(item.get("AuthorName"), 40) or "知乎用户",
        "voteUpCount": int(item.get("VoteUpCount") or 0),
        "commentCount": int(item.get("CommentCount") or 0),
        "editTime": edit_time,
        "date": (
            datetime.fromtimestamp(edit_time).strftime("%Y-%m-%d") if edit_time else ""
        ),
        "contentType": clean_text(item.get("ContentType"), 30),
        "comments": [
            {"content": clean_text(c.get("Content"), 300)}
            for c in (item.get("CommentInfoList") or [])
            if isinstance(c, dict) and c.get("Content")
        ][:3],
        "dimension": dim,
        "school": school,
        "query": query,
        "capturedAt": datetime.fromtimestamp(ts).strftime("%Y-%m-%d") if ts else "",
    }


def sort_posts(posts):
    # VoteUpCount 主排序、CommentCount 次排序；0 赞冷门帖保留，不按赞过滤
    return sorted(
        posts,
        key=lambda p: (p["voteUpCount"], p["commentCount"], p["editTime"]),
        reverse=True,
    )


def main():
    if not os.path.isfile(SOURCE_DB):
        print("错误：未找到只读缓存 %s" % SOURCE_DB, file=sys.stderr)
        return 1

    con = sqlite3.connect("file:%s?mode=ro" % SOURCE_DB.replace("\\", "/"), uri=True)
    rows = list(con.execute("SELECT cache_key, ts, payload FROM resp"))
    con.close()

    wanted = expected_keys()
    buckets = OrderedDict()
    hot_items = []
    hot_fingerprints = set()
    for key, ts, payload in rows:
        meta = wanted.get(key)
        is_hot = False
        if not meta:
            # 热榜记录的真实 cache_key 由 CLI 生成，按结构特征识别（仅识别真实缓存）。
            try:
                _probe = json.loads(payload)
                _items = (_probe.get("Data") or {}).get("Items") or []
                is_hot = (
                    _probe.get("Code") == 0
                    and bool(_items)
                    and all(
                        set(it.keys()) <= {"Title", "Url", "ThumbnailUrl", "Summary"}
                        for it in _items
                        if isinstance(it, dict)
                    )
                )
            except Exception:
                is_hot = False
            if not is_hot:
                continue
        try:
            data = json.loads(payload)
        except Exception:
            continue
        if data.get("Code") != 0:
            continue
        items = (data.get("Data") or {}).get("Items") or []
        if meta and meta[0] == "__hot__":
            is_hot = True
        if is_hot:
            for it in items:
                if it.get("Title") and it.get("Url") and it["Url"] not in hot_fingerprints:
                    hot_fingerprints.add(it["Url"])
                    hot_items.append({
                        "title": clean_text(it["Title"], 200),
                        "url": str(it["Url"]),
                        "summary": clean_text(it.get("Summary"), 300),
                        "thumbnailUrl": str(it.get("ThumbnailUrl") or ""),
                    })
            continue
        school, dim, query = meta
        posts = [
            normalize_post(it, school, dim, query, ts)
            for it in items
            if isinstance(it, dict) and it.get("Url")
        ]
        buckets.setdefault((school, dim), []).extend(posts)

    generated_at = datetime.now().astimezone().isoformat(timespec="seconds")
    schools = []
    for school in SCHOOLS:
        dims = OrderedDict()
        school_posts = []
        for topic_cn, dim in TOPICS:
            posts = sort_posts(buckets.get((school, dim), []))
            dims[dim] = {
                "label": topic_cn,
                "postCount": len(posts),
                "posts": posts,
            }
            school_posts.extend(posts)
        schools.append({
            "name": school,
            "status": "ready" if school_posts else "missing",
            "source": "real_cached_probe",
            "dimensions": dims,
            "posts": sort_posts(school_posts),
            "postCount": len(school_posts),
        })
    for name in PENDING_SCHOOLS:
        schools.append({
            "name": name,
            "status": "pending_sync",
            "source": "none",
            "dimensions": {},
            "posts": [],
            "postCount": 0,
        })

    preset_doc = {
        "generatedAt": generated_at,
        "source": "zhihu_cache.sqlite3 (probe.py 实测缓存，仅只读提取)",
        "notice": "本文件只含已实测的真实帖子；pending_sync 学校无任何预置内容。",
        "dimensionLabels": {"dorm": "宿舍", "canteen": "食堂", "career": "就业"},
        "schools": schools,
    }
    hot_doc = {
        "generatedAt": generated_at,
        "source": "zhihu_cache.sqlite3 热榜探路快照（只读提取）",
        "notice": "热榜为采集时点快照，非实时；实时热榜请访问 /api/hot。",
        "items": hot_items[:20],
    }

    for path, doc in [(OUT_SCHOOLS, preset_doc), (OUT_HOT, hot_doc)]:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
            f.write("\n")

    print("预置提取完成：")
    for s in schools:
        print("  %-12s %-14s 帖子 %d 条" % (s["name"], s["status"], s["postCount"]))
    print("  热榜快照 %d 条" % len(hot_items))
    print("输出：%s" % OUT_SCHOOLS)
    print("输出：%s" % OUT_HOT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
