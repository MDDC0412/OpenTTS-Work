"""
持久化层：音色库 / 作品库。

设计取舍：
- 用 JSON 而不是 SQLite —— 记录量级在千条以内，JSON 便于用户直接看和手工改，
  也方便把整个 data/ 目录拷走迁移。
- 写入一律「临时文件 + os.replace」原子替换，避免断电/强杀留下半个 JSON
  （OpenMOSS 那套遇到过 JSON 截断导致启动失败）。
- 所有读写走同一把可重入锁：uvicorn 是多线程的，音色计数会并发写。
"""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import config

_LOCK = threading.RLock()


# ---------------------------------------------------------------- 基础设施

def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(4)}"


# id 会直接被拼进文件路径（data/works/<id>.wav、data/voices/<id>/ref.wav），
# 而它来自 URL / 请求体（例如 GET /api/works/{work_id}/audio）。Windows 上
# Starlette 的 {work_id} 允许反斜杠，'..\..\vendor\...' 就能读出 works 目录外
# 任意 .wav。所以凡是落盘路径一律先按格式白名单校验。
#
# 注意两种 id 并存：音色是 v_<8 位 hex>（store._new_id），作品是
# w_<YYYYMMDD>_<HHMMSS>_<4 位>（pipeline.persist_work），所以只约束字符集
# 与长度 —— 字符集排除 '.'、'/'、'\'，天然不构成路径穿越。
_ID_RE = re.compile(r"^[wv]_[A-Za-z0-9_]{1,40}$")


def _checked_id(value: str, prefix: str) -> str:
    text = str(value or "")
    if not text.startswith(prefix + "_") or not _ID_RE.fullmatch(text):
        raise ValueError(f"非法 id：{value!r}")
    return text


def _read_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (json.JSONDecodeError, OSError):
        # 文件损坏时留档再重建，不直接丢弃用户数据
        try:
            path.replace(path.with_suffix(path.suffix + f".broken.{int(time.time())}"))
        except OSError:
            pass
        return default


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


# ---------------------------------------------------------------- 音色库

def list_voices(model_id: str | None = None) -> list[dict]:
    with _LOCK:
        items = _read_json(config.VOICES_DB, {"items": []})["items"]
    items = [v for v in items if (config.VOICES_DIR / v["id"]).is_dir()]
    if model_id:
        items = [v for v in items if v.get("model_id") == model_id]
    return sorted(items, key=lambda v: v.get("created_at", ""), reverse=True)


def get_voice(voice_id: str) -> dict | None:
    for v in list_voices():
        if v["id"] == voice_id:
            return v
    return None


def add_voice(record: dict) -> dict:
    with _LOCK:
        db = _read_json(config.VOICES_DB, {"items": []})
        record = {**record, "id": _new_id("v"), "created_at": _now(), "used_count": 0, "last_used_at": None}
        db["items"].append(record)
        _write_json(config.VOICES_DB, db)
        return record


def update_voice(voice_id: str, patch: dict) -> dict | None:
    with _LOCK:
        db = _read_json(config.VOICES_DB, {"items": []})
        for item in db["items"]:
            if item["id"] == voice_id:
                for key in ("name", "tags", "note", "prompt_text"):
                    if key in patch and patch[key] is not None:
                        item[key] = patch[key]
                _write_json(config.VOICES_DB, db)
                return item
        return None


def delete_voice(voice_id: str) -> bool:
    with _LOCK:
        db = _read_json(config.VOICES_DB, {"items": []})
        before = len(db["items"])
        db["items"] = [v for v in db["items"] if v["id"] != voice_id]
        if len(db["items"]) == before:
            return False
        _write_json(config.VOICES_DB, db)

    folder = config.VOICES_DIR / voice_id
    if folder.is_dir():
        for child in folder.rglob("*"):
            child.unlink(missing_ok=True)
        folder.rmdir()
    return True


def touch_voice(voice_id: str) -> None:
    """成功合成后累加使用次数，前端卡片上会显示。"""
    with _LOCK:
        db = _read_json(config.VOICES_DB, {"items": []})
        for item in db["items"]:
            if item["id"] == voice_id:
                item["used_count"] = int(item.get("used_count") or 0) + 1
                item["last_used_at"] = _now()
                _write_json(config.VOICES_DB, db)
                return


def voice_ref_path(voice_id: str) -> Path:
    return config.VOICES_DIR / _checked_id(voice_id, "v") / "ref.wav"


# ---------------------------------------------------------------- 作品库

def list_works(limit: int = 50, offset: int = 0, query: str = "") -> tuple[int, list[dict]]:
    with _LOCK:
        items = _read_json(config.WORKS_DB, {"items": []})["items"]
    if query:
        q = query.strip().lower()
        items = [
            w for w in items
            if q in str(w.get("title", "")).lower()
            or q in str(w.get("text", "")).lower()
            or q in str(w.get("voice_name", "")).lower()
        ]
    items.sort(key=lambda w: w.get("created_at", ""), reverse=True)
    total = len(items)
    return total, items[offset: offset + limit]


def get_work(work_id: str) -> dict | None:
    with _LOCK:
        for item in _read_json(config.WORKS_DB, {"items": []})["items"]:
            if item["id"] == work_id:
                return item
    return None


def add_work(record: dict) -> dict:
    with _LOCK:
        db = _read_json(config.WORKS_DB, {"items": []})
        record = {**record, "id": record.get("id") or _new_id("w"), "created_at": _now()}
        db["items"].append(record)
        _write_json(config.WORKS_DB, db)
        return record


def update_work(work_id: str, patch: dict) -> dict | None:
    with _LOCK:
        db = _read_json(config.WORKS_DB, {"items": []})
        for item in db["items"]:
            if item["id"] == work_id:
                for key in ("title", "tags"):
                    if key in patch and patch[key] is not None:
                        item[key] = patch[key]
                _write_json(config.WORKS_DB, db)
                return item
    return None


def delete_work(work_id: str) -> bool:
    with _LOCK:
        db = _read_json(config.WORKS_DB, {"items": []})
        before = len(db["items"])
        db["items"] = [w for w in db["items"] if w["id"] != work_id]
        if len(db["items"]) == before:
            return False
        _write_json(config.WORKS_DB, db)
    work_file(work_id).unlink(missing_ok=True)
    return True


def work_file(work_id: str) -> Path:
    return config.WORKS_DIR / f"{_checked_id(work_id, 'w')}.wav"
