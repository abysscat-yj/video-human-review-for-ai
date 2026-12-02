#!/usr/bin/env python3
"""Video Human Review — pause any frame of a local video, draw on it, write a note,
and get a Markdown file + annotated screenshots that an AI assistant can read.

Video Human Review / 视频人工审片：本地看片，暂停在任意一帧圈画、写意见，
导出一份 Markdown 和带标注的截图，直接交给 AI 助手统一修改。

Usage / 用法:
    python3 video_human_review.py [VIDEO_DIR] [--port 8765] [--host 127.0.0.1] [--open]

No third-party packages. ffprobe (from FFmpeg) is optional but recommended,
it is used to read the real frame rate. 只用标准库；装了 ffprobe 能读出准确帧率。
"""
import argparse
import base64
import errno
import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

__version__ = "1.5.0"
APP_ID = "video-human-review"

HERE = Path(__file__).resolve().parent
WEB = HERE / "web"
VIDEO_EXT = {".mp4", ".mov", ".m4v", ".webm", ".mkv"}
SKIP_DIRS = {"node_modules", ".git", "__pycache__", ".venv", "venv"}
ROOT = Path.cwd()

# Review folder sits next to the video. "_审片 / 意见.md" is the legacy (v0) naming, still read if present.
DIR_SUFFIXES = ("_review", "_审片")
MD_NAMES = ("review.md", "意见.md")

TEXT = {
    "en": {
        "title": "Review notes: {name}",
        "video": "Video",
        "shots": "Screenshots",
        "count": "{n} notes, {open} open",
        "general": "Overall notes",
        "frames": "Frame notes (in time order; #numbers match the tool)",
        "frame": "frame {f}",
        "no_text": "(no text)",
        "marks": "On-screen annotations (numbers match the screenshot):",
        "no_label": "(no label)",
        "shot": "Screenshot",
        "annotated": " (annotated)",
        "clean": "Clean frame (no annotations)",
        "rect": "box ({where}, {rng})",
        "arrow": "arrow (pointing at {where}, x {x}, y {y})",
        "text": "text ({where}, x {x}, y {y})",
        "pen": "freehand ({where}, {rng})",
        "center": "center",
        "h": ("left", "middle", "right"),
        "v": ("top", "middle", "bottom"),
        "where": "{v}-{h}",
        "sep": ": ",
    },
    "zh": {
        "title": "审片意见：{name}",
        "video": "视频",
        "shots": "截图目录",
        "count": "共 {n} 条，未处理 {open} 条",
        "general": "整体意见",
        "frames": "逐帧意见（按时间顺序，#编号和工具里一致）",
        "frame": "第 {f} 帧",
        "no_text": "（没写字）",
        "marks": "画面标注（编号和截图上的一致）：",
        "no_label": "（没配字）",
        "shot": "截图",
        "annotated": "（带标注）",
        "clean": "原画面（无标注）",
        "rect": "框（画面{where}，{rng}）",
        "arrow": "箭头（指向画面{where} x {x}，y {y}）",
        "text": "文字（画面{where} x {x}，y {y}）",
        "pen": "手画圈（画面{where}，{rng}）",
        "center": "正中",
        "h": ("左", "中", "右"),
        "v": ("上", "中", "下"),
        "where": "{h}{v}",
        "sep": "：",
    },
}
CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"


# ---------------------------------------------------------------- paths
def safe_path(rel: str) -> Path:
    p = (ROOT / rel).resolve()
    if p != ROOT and ROOT not in p.parents:
        raise PermissionError(rel)
    return p


def review_dir(video: Path) -> Path:
    for suf in DIR_SUFFIXES:
        d = video.parent / f"{video.stem}{suf}"
        if d.exists():
            return d
    return video.parent / f"{video.stem}{DIR_SUFFIXES[0]}"


def md_path(rd: Path) -> Path:
    for name in MD_NAMES:
        if (rd / name).exists():
            return rd / name
    return rd / MD_NAMES[0]


def is_review_dir(name: str) -> bool:
    return any(name.endswith(s) for s in DIR_SUFFIXES)


def rel(p: Path) -> str:
    return p.relative_to(ROOT).as_posix()


# ---------------------------------------------------------------- data
def probe(video: Path) -> dict:
    if not shutil.which("ffprobe"):
        return {"fps": 30.0, "fpsGuessed": True}
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=r_frame_rate,width,height:format=duration",
             "-of", "json", str(video)],
            capture_output=True, text=True, timeout=15).stdout
        j = json.loads(out)
        st = j["streams"][0]
        num, den = st["r_frame_rate"].split("/")
        return {"fps": float(num) / float(den), "width": st["width"], "height": st["height"],
                "duration": float(j.get("format", {}).get("duration", 0))}
    except Exception:
        return {"fps": 30.0, "fpsGuessed": True}


def list_videos():
    items = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames
                       if d not in SKIP_DIRS and not d.startswith(".") and not is_review_dir(d)]
        for f in filenames:
            p = Path(dirpath) / f
            if p.suffix.lower() not in VIDEO_EXT or f.startswith("."):
                continue
            n = 0
            cj = review_dir(p) / "comments.json"
            if cj.exists():
                try:
                    n = len(json.loads(cj.read_text("utf-8"))["comments"])
                except Exception:
                    pass
            st = p.stat()
            items.append({"path": rel(p), "mtime": st.st_mtime, "size": st.st_size, "comments": n,
                          "assets": len(load_assets(p)) if (review_dir(p) / "assets").exists() else 0,
                          "publish": publish_status(p)})
    items.sort(key=lambda x: -x["mtime"])
    return items


def load_comments(video: Path) -> dict:
    f = review_dir(video) / "comments.json"
    if f.exists():
        return json.loads(f.read_text("utf-8"))
    return {"video": rel(video), "comments": []}


def fmt_time(t: float) -> str:
    m = int(t // 60)
    return f"{m}:{t - m * 60:06.3f}"


def circled(n: int) -> str:
    return CIRCLED[n - 1] if n <= len(CIRCLED) else f"({n})"


def where(x: float, y: float, T: dict) -> str:
    hi = 0 if x < 1 / 3 else (2 if x > 2 / 3 else 1)
    vi = 0 if y < 1 / 3 else (2 if y > 2 / 3 else 1)
    if hi == vi == 1:
        return T["center"]
    return T["where"].format(h=T["h"][hi], v=T["v"][vi])


def describe_mark(m: dict, T: dict) -> str:
    pts = m.get("pts") or [[0, 0]]
    xs = [min(max(p[0], 0), 1) for p in pts]
    ys = [min(max(p[1], 0), 1) for p in pts]
    pc = lambda a: f"{round(a * 100)}%"
    rng = f"x {pc(min(xs))}–{pc(max(xs))}" + ("，" if T is TEXT["zh"] else ", ") + f"y {pc(min(ys))}–{pc(max(ys))}"
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    t = m.get("tool")
    if t == "rect":
        return T["rect"].format(where=where(cx, cy, T), rng=rng)
    if t == "arrow":
        return T["arrow"].format(where=where(xs[-1], ys[-1], T), x=pc(xs[-1]), y=pc(ys[-1]))
    if t == "text":
        return T["text"].format(where=where(xs[0], ys[0], T), x=pc(xs[0]), y=pc(ys[0]))
    return T["pen"].format(where=where(cx, cy, T), rng=rng)


def write_md(video: Path, data: dict):
    T = TEXT.get(data.get("lang"), TEXT["en"])
    rd = review_dir(video)
    r = rel(rd)
    cs = sorted(data["comments"], key=lambda c: c["time"])
    lines = [
        "# " + T["title"].format(name=video.name), "",
        f"- {T['video']}{T['sep']}`{rel(video)}`",
        f"- {T['shots']}{T['sep']}`{r}/`",
        "- " + T["count"].format(n=len(cs), open=sum(1 for c in cs if not c.get("done"))), "",
    ]
    if data.get("general", "").strip():
        lines += ["## " + T["general"], "", data["general"].strip(), ""]
    lines += ["## " + T["frames"], ""]
    for c in cs:
        no = f"#{int(c['id'])}" if str(c.get("id", "")).isdigit() else "#?"
        mark = "[x]" if c.get("done") else "[ ]"
        fr = T["frame"].format(f=c["frame"])
        lines += [f"### {no} {mark} {fmt_time(c['time'])}" + (f"（{fr}）" if T is TEXT["zh"] else f" ({fr})"), ""]
        marks = c.get("marks") or []
        if c.get("text", "").strip():
            lines += [c["text"].strip(), ""]
        elif not marks:
            lines += [T["no_text"], ""]
        if marks:
            lines.append(T["marks"])
            for k, m in enumerate(marks, 1):
                lines.append(f"- {circled(k)} {describe_mark(m, T)}{T['sep']}{m.get('label') or T['no_label']}")
            lines.append("")
        if c.get("image"):
            lines.append(f"{T['shot']}{T['sep']}`{r}/{c['image']}`" + (T["annotated"] if marks else ""))
            if c.get("clean"):
                lines.append(f"{T['clean']}{T['sep']}`{r}/{c['clean']}`")
            lines.append("")
    md_path(rd).write_text("\n".join(lines), "utf-8")


def save_comments(video: Path, data: dict):
    rd = review_dir(video)
    rd.mkdir(exist_ok=True)
    keep = {c.get(k) for c in data["comments"] for k in ("image", "clean")}
    for png in rd.glob("*.png"):
        if png.name not in keep:
            png.unlink()
    (rd / "comments.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), "utf-8")
    write_md(video, data)


def info_payload(video: Path, data: dict) -> dict:
    rd = review_dir(video)
    return {**data, "reviewDir": rel(rd), "mdPath": rel(md_path(rd)), "mdAbs": str(md_path(rd))}


# ---------------------------------------------------------------- collected assets
# Boxes cut out of a frame to keep as reusable material. They live in <review folder>/assets/:
# assets.json (a list, one entry per box) plus <id>_crop.png and <id>_full.png for each entry.
# An AI assistant reads the "inbox" entries, rebuilds them, and writes back status "candidate"
# with "ai": {"render": "<id>_ai.png", ...}; the reviewer then approves or rejects in the tool.
ASSET_STATUS = ("inbox", "candidate", "approved", "rejected")


def assets_dir(video: Path) -> Path:
    return review_dir(video) / "assets"


def load_assets(video: Path) -> list:
    f = assets_dir(video) / "assets.json"
    if f.exists():
        try:
            data = json.loads(f.read_text("utf-8"))
            return data if isinstance(data, list) else data.get("assets", [])
        except Exception:
            pass
    return []


def save_assets(video: Path, items: list):
    ad = assets_dir(video)
    ad.mkdir(parents=True, exist_ok=True)
    items.sort(key=lambda a: a.get("id", ""))
    tmp = ad / "assets.json.tmp"
    tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), "utf-8")
    tmp.replace(ad / "assets.json")


def assets_payload(video: Path, items: list) -> dict:
    ad = assets_dir(video)
    return {"assets": items, "assetsDir": rel(ad), "assetsJson": str(ad / "assets.json")}


def write_png(path: Path, data_url: str):
    path.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))


def post_asset(video: Path, route: str, body: dict) -> dict:
    items = load_assets(video)
    ad = assets_dir(video)
    if route == "/api/asset":
        a = body["asset"]
        old = next((x for x in items if x["id"] == a["id"]), None)
        new = {
            "id": a["id"], "video": str(video), "t": round(float(a["t"]), 3), "frame": int(a["frame"]),
            "fps": a.get("fps"), "box": [round(float(x), 4) for x in a["box"]],
            "cat": a.get("cat", ""), "name": a.get("name", ""), "note": a.get("note", ""),
            "crop": f"{a['id']}_crop.png", "full": f"{a['id']}_full.png",
            "status": "inbox", "ai": None, "verdict": None,
            "created": (old or {}).get("created") or time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        if old:
            # renaming or re-noting keeps the AI's work; moving the box or the frame sends it back to the inbox
            same_cut = old.get("frame") == new["frame"] and old.get("box") == new["box"]
            for k in ("status", "ai", "verdict"):
                if same_cut and k in old:
                    new[k] = old[k]
            for k, v in old.items():  # keep fields an AI may have added
                new.setdefault(k, v)
        ad.mkdir(parents=True, exist_ok=True)
        if body.get("crop"):
            write_png(ad / new["crop"], body["crop"])
        if body.get("full"):
            write_png(ad / new["full"], body["full"])
        items = [x for x in items if x["id"] != a["id"]] + [new]
    elif route == "/api/asset/delete":
        items = [x for x in items if x["id"] != body["id"]]
        for f in ad.glob(f"{body['id']}_*"):
            f.unlink()
    elif route == "/api/asset/verdict":
        for x in items:
            if x["id"] == body["id"]:
                x["status"] = "approved" if body.get("ok") else "rejected"
                x["verdict"] = {"ok": bool(body.get("ok")), "text": body.get("text", ""),
                                "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    else:
        raise KeyError(route)
    save_assets(video, items)
    return assets_payload(video, items)


# ---------------------------------------------------------------- publish page
# One video, several platforms. Everything lives in <review folder>/publish/:
#   publish.json  the data. An AI assistant drafts it, the person edits it on the publish page.
#   publish.md    the same thing spelled out per platform (final text of every box, absolute
#                 file paths), which is what the AI reads when it fills in the upload pages.
# Shared fields: title, shortTitle, desc, tags, pinned, notes, covers {"4:3": path, ...},
# candidates {"title": [{"text", "note"}], "desc": [{"label", "text", "note"}]}.
# Per platform: platforms[id] = {"overrides": {field: text}, "state": "" | "filled" | "published", "url": ""}.
# A platform box is its template filled from the shared fields unless the person typed an override.
# A field may set "maxTags": only that many tags (the first ones) go into its {tags_hash} / {tags_space}.
# Put a publish_platforms.json (same shape as DEFAULT_PLATFORMS) in the video folder to use other platforms.
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}
SENTENCE_END = "。！？…!?.~～」”’）)"
PUB_STATES = ("", "filled", "published")
_ONE_BOX = "{title_sentence}\n{desc}\n\n{tags_hash}"
DEFAULT_PLATFORMS = [
    {"id": "bilibili", "name": {"zh": "B 站", "en": "Bilibili"},
     "url": "https://member.bilibili.com/platform/upload/video/frame", "covers": ["16:9", "4:3"],
     "fields": [
         {"key": "title", "label": {"zh": "标题", "en": "Title"}, "tpl": "{title}", "max": 80},
         {"key": "desc", "label": {"zh": "简介", "en": "Description"}, "tpl": "{desc}", "max": 2000},
         {"key": "tags", "label": {"zh": "标签（一个一个回车，最多 10 个）", "en": "Tags (enter one at a time, 10 at most)"}, "tpl": "{tags_space}", "maxTags": 10},
         {"key": "category", "label": {"zh": "分区（一级分区的名字，如「知识」；空着就不动）", "en": "Category (top-level name; empty leaves the page's choice)"}, "tpl": ""},
     ]},
    {"id": "xiaohongshu", "name": {"zh": "小红书", "en": "Xiaohongshu"},
     "url": "https://creator.xiaohongshu.com/publish/publish", "covers": ["4:3"],
     "fields": [
         {"key": "title", "label": {"zh": "标题", "en": "Title"}, "tpl": "{title}", "max": 20},
         {"key": "body", "label": {"zh": "正文和话题", "en": "Body and topics"}, "tpl": "{desc}\n\n{tags_hash}", "max": 1000},
     ]},
    {"id": "channels", "name": {"zh": "视频号", "en": "WeChat Channels"},
     "url": "https://channels.weixin.qq.com/platform/post/create", "covers": ["4:3", "3:4"],
     "fields": [
         {"key": "body", "label": {"zh": "描述（标题、简介、话题同一个框）", "en": "Description (title, text and topics in one box)"}, "tpl": _ONE_BOX, "max": 1000},
         {"key": "shortTitle", "label": {"zh": "短标题", "en": "Short title"}, "tpl": "{shortTitle}", "min": 6, "max": 16},
     ]},
    {"id": "douyin", "name": {"zh": "抖音", "en": "Douyin"},
     "url": "https://creator.douyin.com/creator-micro/content/upload", "covers": ["4:3", "3:4"],
     "fields": [
         {"key": "title", "label": {"zh": "作品标题（描述框的第一行）", "en": "Title (first line of the description box)"}, "tpl": "{title}", "max": 30},
         {"key": "body", "label": {"zh": "作品简介和话题（最多 5 个话题）", "en": "Text and topics (5 topics at most)"}, "tpl": "{desc}\n\n{tags_hash}", "max": 1000, "maxTags": 5},
     ]},
]
PUB_TEXT = {
    "en": {"title": "Publish info: {name}", "status": "Status", "draft": "draft (not confirmed yet)",
           "confirmed": "confirmed {at}", "video": "Video", "covers": "Covers", "missing": "(not set)",
           "state": {"": "not filled in yet", "filled": "filled in, waiting for the person to check and publish", "published": "published"},
           "page": "Upload page", "needs": "Covers this platform asks for", "pinned": "Pinned comment",
           "notes": "Notes before publishing", "empty": "(empty)", "sep": ": ",
           "rule": "For the AI: fill in the upload pages only when the status is confirmed. Never press the publish button; the person does that."},
    "zh": {"title": "发布信息：{name}", "status": "状态", "draft": "草稿（还没定稿）",
           "confirmed": "已定稿 {at}", "video": "视频", "covers": "封面", "missing": "（没选）",
           "state": {"": "还没填", "filled": "已填好，等本人检查后发布", "published": "已发布"},
           "page": "发布页", "needs": "这个平台要的封面", "pinned": "置顶评论",
           "notes": "发之前要知道的", "empty": "（空）", "sep": "：",
           "rule": "给 AI：状态是「已定稿」才去各平台的发布页填；发布按钮不要点，留给本人。"},
}


def publish_dir(video: Path) -> Path:
    return review_dir(video) / "publish"


def load_platforms() -> list:
    f = ROOT / "publish_platforms.json"
    if f.exists():
        try:
            d = json.loads(f.read_text("utf-8"))
            if isinstance(d, list) and d:
                return d
        except Exception:
            pass
    return DEFAULT_PLATFORMS


def norm_tags(x) -> list:
    if isinstance(x, str):
        x = re.split(r"[\s,，、#＃]+", x)
    out = []
    for t in x or []:
        t = str(t).strip().lstrip("#＃").strip()
        if t and t not in out:
            out.append(t)
    return out


def load_publish(video: Path) -> dict:
    pub = {"status": "draft", "title": "", "shortTitle": "", "desc": "", "tags": [], "pinned": "",
           "notes": "", "covers": {}, "candidates": {}, "platforms": {}}
    f = publish_dir(video) / "publish.json"
    if f.exists():
        d = json.loads(f.read_text("utf-8"))  # a broken file is reported, never silently replaced
        if not isinstance(d, dict):
            raise ValueError("publish.json must be an object")
        pub.update(d)
    pub["tags"] = norm_tags(pub.get("tags"))
    for k in ("covers", "candidates", "platforms"):
        if not isinstance(pub.get(k), dict):
            pub[k] = {}
    return pub


def fill_template(tpl: str, pub: dict, max_tags=None) -> str:
    title = str(pub.get("title") or "").strip()
    stop = "。" if re.search(r"[぀-鿿]", title) else "."
    tags = norm_tags(pub.get("tags"))[:max_tags or None]
    vals = {
        "title": title,
        "title_sentence": title if not title or title[-1] in SENTENCE_END else title + stop,
        "desc": str(pub.get("desc") or "").strip(),
        "shortTitle": str(pub.get("shortTitle") or "").strip(),
        "pinned": str(pub.get("pinned") or "").strip(),
        "tags_hash": " ".join("#" + t for t in tags),
        "tags_space": " ".join(tags),
    }
    out = re.sub(r"\{(\w+)\}", lambda m: vals.get(m.group(1), m.group(0)), tpl)
    return re.sub(r"\n{3,}", "\n\n", out).strip()


def compose(pub: dict, plats: list, with_overrides=True) -> dict:
    out = {}
    for p in plats:
        ov = ((pub.get("platforms") or {}).get(p["id"]) or {}).get("overrides") or {}
        out[p["id"]] = {}
        for f in p.get("fields", []):
            o = ov.get(f["key"]) if with_overrides else None
            out[p["id"]][f["key"]] = o if isinstance(o, str) and o.strip() else fill_template(f.get("tpl", ""), pub, f.get("maxTags"))
    return out


def abs_of(p: str) -> str:
    return str((ROOT / p).resolve()) if p else ""


def fence(text: str) -> list:
    return ["````text", text, "````", ""]


def write_publish_md(video: Path, pub: dict, plats: list):
    T = PUB_TEXT.get(pub.get("lang"), PUB_TEXT["en"])
    sep, final = T["sep"], compose(pub, plats)
    covers = pub.get("covers") or {}
    info = probe(video)
    size = f"{video.stat().st_size / 1e6:.0f} MB"
    dims = f"{info['width']}×{info['height']}, " if info.get("width") else ""
    status = T["confirmed"].format(at=pub.get("confirmedAt", "")) if pub.get("status") == "confirmed" else T["draft"]
    lines = ["# " + T["title"].format(name=video.name), "",
             f"- {T['status']}{sep}{status}",
             f"- {T['video']}{sep}`{video}` ({dims}{fmt_time(info.get('duration', 0))}, {size})"]
    ratios = []
    for p in plats:
        ratios += [r for r in p.get("covers", []) if r not in ratios]
    for r in ratios:
        lines.append(f"- {T['covers']} {r}{sep}" + (f"`{abs_of(covers.get(r))}`" if covers.get(r) else T["missing"]))
    lines += ["", T["rule"], ""]
    for p in plats:
        st = (pub.get("platforms") or {}).get(p["id"]) or {}
        name = p["name"].get(pub.get("lang")) or p["name"].get("en") or p["id"]
        lines += [f"## {name}", "",
                  f"- {T['page']}{sep}{p.get('url', '')}",
                  f"- {T['status']}{sep}{T['state'].get(st.get('state', ''), st.get('state', ''))}" + (f" {st['url']}" if st.get("url") else "")]
        if p.get("covers"):
            lines.append(f"- {T['needs']}{sep}" + "; ".join(
                f"{r} `{abs_of(covers.get(r))}`" if covers.get(r) else f"{r} {T['missing']}" for r in p["covers"]))
        lines.append("")
        for f in p.get("fields", []):
            label = f["label"].get(pub.get("lang")) or f["label"].get("en") or f["key"]
            lines += [f"### {label}", ""] + fence(final[p["id"]][f["key"]] or T["empty"])
    if str(pub.get("pinned") or "").strip():
        lines += [f"## {T['pinned']}", ""] + fence(pub["pinned"].strip())
    if str(pub.get("notes") or "").strip():
        lines += [f"## {T['notes']}", "", pub["notes"].strip(), ""]
    (publish_dir(video) / "publish.md").write_text("\n".join(lines), "utf-8")


def nearby_images(video: Path) -> list:
    """Images the person may want as covers: everything near the video, cover folders first."""
    base = video.parent.parent if video.parent != ROOT else ROOT
    found = []
    for dirpath, dirnames, filenames in os.walk(base):
        depth = len(Path(dirpath).relative_to(base).parts)
        dirnames[:] = [] if depth >= 3 else [d for d in dirnames if d not in SKIP_DIRS and not d.startswith((".", "_")) and not is_review_dir(d)]
        for f in filenames:
            p = Path(dirpath) / f
            if p.suffix.lower() in IMAGE_EXT and not f.startswith("."):
                r = rel(p)
                found.append((0 if re.search(r"cover|封面", r, re.I) else 1, -p.stat().st_mtime, r))
    return [r for _, _, r in sorted(found)[:300]]


def publish_payload(video: Path, pub: dict, full=False) -> dict:
    plats = load_platforms()
    pd = publish_dir(video)
    out = {"publish": pub, "platforms": plats, "final": compose(pub, plats), "auto": compose(pub, plats, False),
           "videoRel": rel(video), "root": str(ROOT), "exists": (pd / "publish.json").exists(),
           "jsonPath": str(pd / "publish.json"), "mdPath": str(pd / "publish.md"),
           "extDir": str(HERE / "extension")}
    if full:
        out["video"] = {"rel": rel(video), "abs": str(video), "size": video.stat().st_size, **probe(video)}
        out["images"] = nearby_images(video)
    return out


def save_publish(video: Path, pub: dict) -> dict:
    pub["tags"] = norm_tags(pub.get("tags"))
    if pub.get("status") != "confirmed":
        pub["status"] = "draft"
        pub.pop("confirmedAt", None)
    elif not pub.get("confirmedAt"):
        pub["confirmedAt"] = time.strftime("%Y-%m-%d %H:%M")
    for st in (pub.get("platforms") or {}).values():
        if isinstance(st, dict) and st.get("state") not in PUB_STATES:
            st["state"] = ""
    pd = publish_dir(video)
    pd.mkdir(parents=True, exist_ok=True)
    tmp = pd / "publish.json.tmp"
    tmp.write_text(json.dumps(pub, ensure_ascii=False, indent=2), "utf-8")
    tmp.replace(pd / "publish.json")
    write_publish_md(video, pub, load_platforms())
    return publish_payload(video, pub)


def publish_status(video: Path) -> str:
    f = publish_dir(video) / "publish.json"
    if not f.exists():
        return ""
    try:
        return "confirmed" if json.loads(f.read_text("utf-8")).get("status") == "confirmed" else "draft"
    except Exception:
        return "draft"


def reveal(p: Path):
    if sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(p)])
    elif os.name == "nt":
        subprocess.Popen(["explorer", "/select,", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p.parent)])


# ---------------------------------------------------------------- http
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _file(self, p: Path, ctype=None):
        size = p.stat().st_size
        ctype = ctype or mimetypes.guess_type(str(p))[0] or "application/octet-stream"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        m = re.match(r"bytes=(\d*)-(\d*)", rng or "")
        if m:
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        length = end - start + 1
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            with open(p, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        try:
            if u.path in ("/", "/index.html"):
                return self._file(WEB / "index.html", "text/html; charset=utf-8")
            if u.path == "/api/ping":  # lets a second launch find and restart this instance
                return self._json({"app": APP_ID, "pid": os.getpid(), "root": str(ROOT), "version": __version__})
            if u.path == "/api/videos":
                return self._json({"root": ROOT.name, "videos": list_videos()})
            if u.path == "/api/info":
                v = safe_path(q["v"][0])
                return self._json({**probe(v), **info_payload(v, load_comments(v))})
            if u.path == "/video":
                return self._file(safe_path(q["v"][0]))
            if u.path == "/api/assets":
                v = safe_path(q["v"][0])
                return self._json(assets_payload(v, load_assets(v)))
            if u.path == "/asset":
                v = safe_path(q["v"][0])
                return self._file(assets_dir(v) / Path(q["f"][0]).name)
            if u.path == "/shot":
                v = safe_path(q["v"][0])
                return self._file(review_dir(v) / Path(q["f"][0]).name)
            if u.path == "/api/publish":
                v = safe_path(q["v"][0])
                if not v.is_file():
                    raise FileNotFoundError(v)
                return self._json(publish_payload(v, load_publish(v), full=True))
            if u.path == "/file":  # cover pictures on the publish page; images inside the video folder only
                p = safe_path(q["p"][0])
                if p.suffix.lower() not in IMAGE_EXT:
                    raise PermissionError(p)
                return self._file(p)
        except ValueError as e:
            return self._json({"error": f"publish.json: {e}"}, 500)
        except PermissionError:
            return self._json({"error": "forbidden"}, 403)
        except (KeyError, FileNotFoundError, IndexError):
            return self._json({"error": "not found"}, 404)
        return self._json({"error": "not found"}, 404)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        try:
            v = safe_path(body["video"])
            if u.path.startswith("/api/asset"):
                return self._json(post_asset(v, u.path, body))
            if u.path == "/api/publish":
                pub = body["publish"]
                if body.get("lang") in TEXT:
                    pub["lang"] = body["lang"]
                return self._json(save_publish(v, pub))
            if u.path == "/api/reveal":
                p = safe_path(body["path"])
                if not p.exists():
                    return self._json({"error": "not found"}, 404)
                reveal(p)
                return self._json({"ok": True})
            data = load_comments(v)
            if body.get("lang") in TEXT:
                data["lang"] = body["lang"]
            if u.path == "/api/comment":
                c = body["comment"]
                rd = review_dir(v)
                rd.mkdir(exist_ok=True)
                base = f"{c['id']}_{fmt_time(c['time']).replace(':', 'm')}s"
                for key, field, suffix in (("png", "image", ""), ("pngClean", "clean", "_clean")):
                    if key not in body:
                        continue
                    if c.get(field) and (rd / c[field]).exists():
                        (rd / c[field]).unlink()
                    c.pop(field, None)
                    if body[key]:
                        name = f"{base}{suffix}.png"
                        (rd / name).write_bytes(base64.b64decode(body[key].split(",", 1)[1]))
                        c[field] = name
                others = [x for x in data["comments"] if x["id"] != c["id"]]
                data["comments"] = sorted(others + [c], key=lambda x: x["time"])
            elif u.path == "/api/delete":
                data["comments"] = [x for x in data["comments"] if x["id"] != body["id"]]
            elif u.path == "/api/general":
                data["general"] = body.get("text", "")
            elif u.path == "/api/lang":
                pass  # only re-render the Markdown in the new language
            else:
                return self._json({"error": "not found"}, 404)
            save_comments(v, data)
            return self._json(info_payload(v, data))
        except PermissionError:
            return self._json({"error": "forbidden"}, 403)
        except KeyError:
            return self._json({"error": "bad request"}, 400)


ADDR_IN_USE = {errno.EADDRINUSE, 48, 98, 10048}


def running_instance(port: int):
    """Return the /api/ping info if this tool is already listening on the port, else None."""
    # Talk to 127.0.0.1 directly: an http_proxy in the environment (without NO_PROXY) would
    # otherwise send this to the proxy, the ping fails, and a stale copy is never restarted.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/api/ping", timeout=1.5) as r:
            info = json.loads(r.read().decode())
        return info if info.get("app") == APP_ID else None
    except Exception:
        return None


def try_bind(host: str, port: int):
    try:
        return ThreadingHTTPServer((host, port), Handler)
    except OSError as e:
        if e.errno in ADDR_IN_USE:
            return None
        raise


def bind_or_restart(host: str, port: int):
    """Bind the port. If an older copy of this tool holds it, stop that copy and take over;
    if some other program holds it, move to the next free port."""
    srv = try_bind(host, port)
    if srv:
        return srv, port
    old = running_instance(port)
    if old:
        print(f"already running on port {port} (pid {old['pid']}) — restarting it", flush=True)
        try:
            os.kill(int(old["pid"]), signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        for i in range(50):  # wait up to ~10 s for the old copy to let go of the port
            time.sleep(0.2)
            srv = try_bind(host, port)
            if srv:
                return srv, port
            if i == 25 and hasattr(signal, "SIGKILL"):
                try:
                    os.kill(int(old["pid"]), signal.SIGKILL)
                except (ProcessLookupError, PermissionError, OSError):
                    pass
        sys.exit(f"port {port} is still busy; stop the old process (pid {old['pid']}) or use --port")
    for p in range(port + 1, port + 30):
        srv = try_bind(host, p)
        if srv:
            print(f"port {port} is used by another program — using {p} instead", flush=True)
            return srv, p
    sys.exit(f"no free port near {port}; pick one with --port")


def main():
    global ROOT
    ap = argparse.ArgumentParser(description="Video Human Review — frame-accurate video review notes for AI assistants.")
    ap.add_argument("root", nargs="?", default=".", help="folder to scan for videos (default: current folder)")
    ap.add_argument("--port", type=int, default=int(os.environ.get("VIDEO_REVIEW_PORT", 8765)))
    ap.add_argument("--host", default="127.0.0.1", help="bind address (default 127.0.0.1, local only)")
    ap.add_argument("--open", action="store_true", help="open the browser after starting")
    ap.add_argument("--version", action="version", version=__version__)
    a = ap.parse_args()
    ROOT = Path(a.root).expanduser().resolve()
    if not ROOT.is_dir():
        sys.exit(f"not a folder: {ROOT}")
    srv, port = bind_or_restart(a.host, a.port)
    url = f"http://{'localhost' if a.host in ('127.0.0.1', '0.0.0.0') else a.host}:{port}"
    print(f"Video Human Review {__version__}  →  {url}\nvideos from: {ROOT}\n(Ctrl+C to stop)", flush=True)
    if not shutil.which("ffprobe"):
        print("note: ffprobe not found, assuming 30 fps (install FFmpeg for exact frame numbers)", flush=True)
    if a.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    if hasattr(signal, "SIGTERM"):  # stop cleanly when a newer launch asks us to make room
        signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=srv.shutdown, daemon=True).start())
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
