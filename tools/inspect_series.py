#!/usr/bin/env python3
"""
每 10 天一次的系列巡检：
1. 从环境变量 INSPECT_CATALOG_URL 指定的外部目录 CSV 拉取目录数据（未配置时自动跳过）；
2. 与本库中已有的系列逐卷比对，找出站上更新的卷；
3. 把结果写进管理端「活动日志」（type=inspect），并落一份 Markdown 报告。

用法：
  inspect_series.py            # 距上次巡检不足 10 天则跳过
  inspect_series.py --force    # 立即执行
  inspect_series.py --dry-run  # 只打印，不写日志/报告
"""
import csv
import datetime as dt
import io
import json
import os
import re
import sys
import unicodedata
import urllib.parse
import urllib.request

BASE = os.environ.get("INSPECT_BASE_URL", "http://127.0.0.1:4321").rstrip("/")
APP_DIR = os.environ.get("APP_DIR") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.environ.get("DATA_DIR") or os.path.join(APP_DIR, "data")
ENV_FILE = os.path.join(APP_DIR, ".env")
REPORT_DIR = os.environ.get("REPORT_DIR") or os.path.join(APP_DIR, "reports")
MARKER = os.path.join(DATA_DIR, ".inspect-last")
CATALOG_URL = os.environ.get("INSPECT_CATALOG_URL", "").strip()
DL_BASE_URL = os.environ.get("INSPECT_DL_BASE_URL", "").strip().rstrip("/")
UA = "wenku-inspector/1.0"
INTERVAL_DAYS = 10

CN = {c: i for i, c in enumerate("零一二三四五六七八九", 0)}
CN_UNITS = {"十": 10, "百": 100, "千": 1000}


def norm(text):
    text = unicodedata.normalize("NFKC", text or "").lower()
    return re.sub(r"[\s._\-·—、,:：;；~～/\\|（）()【】\[\]！!？?]+", "", text)


def cn_number(s):
    """解析 一 / 十二 / 二十三 / 8.5 这类卷号。"""
    s = s.strip()
    if re.fullmatch(r"\d+(?:\.\d+)?", s):
        return float(s)
    if not s:
        return None
    total, section, number = 0, 0, 0
    for ch in s:
        if ch in CN:
            number = CN[ch]
        elif ch in CN_UNITS:
            unit = CN_UNITS[ch]
            section += (number or 1) * unit
            number = 0
        elif ch == "两":
            number = 2
        else:
            return None
    return float(total + section + number)


def volume_order(volume_text):
    m = re.search(r"第\s*([0-9]+(?:\.[0-9]+)?|[零〇一二三四五六七八九十百千两]+)\s*[卷巻册冊部集篇]", volume_text or "")
    if not m:
        return None
    return cn_number(m.group(1))


def read_token():
    env_tok = os.environ.get("ADMIN_TOKEN", "").strip()
    if env_tok:
        return env_tok
    with open(ENV_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("ADMIN_TOKEN="):
                return line.split("=", 1)[1].strip().strip("'\"")
    raise SystemExit("未在 .env 找到 ADMIN_TOKEN")


def api(method, path, token, payload=None):
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    req.add_header("User-Agent", UA)
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8") or "{}")


def fetch_catalog():
    req = urllib.request.Request(CATALOG_URL, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=90) as resp:
        raw = resp.read()
    return list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))))


def our_series(books):
    groups = {}
    for b in books:
        name = (b.get("series") or "").strip()
        if not name:
            continue
        g = groups.setdefault(name, {"name": name, "volumes": [], "count": 0})
        g["count"] += 1
        order = volume_order(b.get("volume") or "") or volume_order(b.get("title") or "")
        if order is not None:
            g["volumes"].append(order)
    for g in groups.values():
        g["maxVolume"] = max(g["volumes"]) if g["volumes"] else None
    return groups


def match_row(groups, rows):
    by_key = {}
    for r in rows:
        for field in ("main", "alt"):
            key = norm(r.get(field) or "")
            if key:
                by_key.setdefault(key, []).append(r)
    matched = {}
    for name, g in groups.items():
        key = norm(name)
        cands = by_key.get(key, [])
        if not cands:
            continue
        cands.sort(key=lambda r: (r.get("dl_update") or "", r.get("update") or ""), reverse=True)
        matched[name] = cands[0]
    return matched


def source_info(row):
    url = (row.get("download_url") or "").strip()
    if url:
        return {"type": "github", "url": url, "pwd": ""}
    label = (row.get("dl_label") or "").strip()
    pwd = (row.get("dl_pwd") or "").strip()
    if label and DL_BASE_URL:
        return {"type": "external", "url": f"{DL_BASE_URL}/{label}", "pwd": pwd}
    return {"type": "none", "url": "", "pwd": ""}


def source_text(row):
    info = source_info(row)
    if info["type"] == "github":
        return info["url"]
    if info["type"] in ("external", "lanzou"):
        return info["url"] + (f"（密码 {info['pwd']}）" if info["pwd"] else "")
    return "无下载链接"


def main():
    force = "--force" in sys.argv
    dry = "--dry-run" in sys.argv

    if not CATALOG_URL:
        print("[skip] 未配置 INSPECT_CATALOG_URL，跳过系列巡检。")
        return 0

    if not force and not dry and os.path.exists(MARKER):
        last = dt.datetime.fromtimestamp(os.path.getmtime(MARKER))
        if dt.datetime.now() - last < dt.timedelta(days=INTERVAL_DAYS - 0.5):
            print(f"[skip] 距上次巡检不足 {INTERVAL_DAYS} 天（上次 {last:%Y-%m-%d %H:%M}）")
            return 0

    token = read_token()
    books = api("GET", "/api/admin/books?limit=1000", token).get("books", [])
    groups = our_series(books)
    rows = fetch_catalog()
    matched = match_row(groups, rows)

    today = dt.date.today().isoformat()
    lines = []
    meta_items = []
    new_count = 0
    for name in sorted(groups):
        g = groups[name]
        row = matched.get(name)
        ours = g["maxVolume"]
        ours_text = f"本库最高第 {ours:g} 卷" if ours is not None else f"本库 {g['count']} 本"
        if not row:
            lines.append(f"· {name}：{ours_text}；站上未找到该系列")
            meta_items.append({"series": name, "ours": ours, "status": "not_found"})
            continue
        remote = volume_order(row.get("volume") or "")
        remote_vol = (row.get("volume") or "—").strip()
        update = (row.get("dl_update") or row.get("update") or "—").strip()
        status = "new" if (remote is not None and (ours is None or remote > ours)) else "up_to_date"
        if status == "new":
            new_count += 1
            head = "有更新"
        else:
            head = "无新卷"
        lines.append(
            f"· {name}：{ours_text}｜站上 {remote_vol}（{update}）→ {head}｜{source_text(row)}"
        )
        meta_items.append(
            {
                "series": name,
                "ours": ours,
                "remote": remote,
                "remoteVolume": remote_vol,
                "updated": update,
                "status": status,
                "source": source_info(row),
            }
        )

    summary = f"巡检完成：{len(groups)} 个系列，{new_count} 个有新卷。"
    detail = summary + "\n" + "\n".join(lines)

    if dry:
        print(summary)
        print("\n".join(lines))
        return 0

    os.makedirs(REPORT_DIR, exist_ok=True)
    report_path = os.path.join(REPORT_DIR, f"series-inspect-{today}.md")
    with open(report_path, "w", encoding="utf-8") as f:
        f.write(f"# 系列巡检报告 {today}\n\n")
        f.write(summary + "\n\n")
        for line in lines:
            f.write(line.lstrip("· ") + "\n")
        f.write(f"\n数据源：{CATALOG_URL}\n")

    api(
        "POST",
        "/api/admin/logs",
        token,
        {
            "type": "inspect",
            "title": f"系列巡检 {today}",
            "detail": detail,
            "meta": {"date": today, "series": meta_items, "report": report_path, "newCount": new_count},
        },
    )
    os.makedirs(os.path.dirname(MARKER), exist_ok=True)
    open(MARKER, "w").close()
    print(summary)
    print(f"报告：{report_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
