"""
任务队列：长文本 / 台词本批处理。

并发恒为 1 —— 只有一块 GPU，engine.GPU_LOCK 已经串行化了实际计算，
这里再串一层是为了让「排队」这件事对用户可见（有进度、能取消），
而不是若干个 HTTP 请求互相干等最后一起超时。

队列不持久化：刷新进程队列即清空，但已完成的作品已落盘不会丢。
（和 OpenMOSS 那套的取舍保持一致）
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Any

import audio
import config
import pipeline
import store
from engine import EngineError, engine

log = logging.getLogger("opentts.jobs")

TMP_DIR = config.DATA_DIR / "tmp"
TMP_DIR.mkdir(parents=True, exist_ok=True)


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


class Job:
    def __init__(self, spec: dict, prompt_wav: str | None) -> None:
        # 只到毫秒的时间戳在同一毫秒并发提交时可能重复，而 id 是 _jobs 的键：
        # 重复会把前一个仍在跑的任务覆盖掉（查不到、取消不了、音频泄漏）。
        self.id = f"j_{time.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(3)}"
        self.spec = spec
        self.prompt_wav = prompt_wav
        self.status = "pending"
        self.queued_at = _now()
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.done = 0
        self.total = 0
        self.error: str | None = None
        self.work_id: str | None = None
        self.cancel_event = threading.Event()

    def public(self) -> dict:
        return {
            "id": self.id,
            "status": self.status,
            "title": self.spec.get("title") or (self.spec.get("text") or "")[:24],
            "model_id": self.spec.get("model_id"),
            "mode": self.spec.get("mode"),
            "voice_id": self.spec.get("voice_id"),
            "voice_name": self.voice_name,
            "queued_at": self.queued_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "progress": {"done": self.done, "total": self.total},
            "error": self.error,
            "work_id": self.work_id,
        }

    @property
    def voice_name(self) -> str | None:
        vid = self.spec.get("voice_id")
        if vid:
            v = store.get_voice(vid)
            return v.get("name") if v else None
        return self.spec.get("spk_id")


class JobManager:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._pending: deque[Job] = deque()
        self._jobs: dict[str, Job] = {}
        self._current: Job | None = None
        self._wake = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="opentts-jobs", daemon=True)
        self._thread.start()

    # ---------------------------------------------------------- 对外

    def submit(self, spec: dict, prompt_wav: str | None = None) -> Job:
        job = Job(spec, prompt_wav)
        with self._lock:
            self._jobs[job.id] = job
            self._pending.append(job)
        self._wake.set()
        return job

    def list(self) -> list[dict]:
        with self._lock:
            jobs = list(self._jobs.values())
        order = {"running": 0, "pending": 1, "done": 2, "failed": 3, "canceled": 4}
        jobs.sort(key=lambda j: (order.get(j.status, 9), j.queued_at))
        return [j.public() for j in jobs]

    def stats(self) -> dict:
        with self._lock:
            return {
                "running": self._current is not None and self._current.status == "running",
                "pending": len(self._pending),
            }

    def cancel(self, job_id: str) -> bool:
        cleanup: Job | None = None
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return False
            if job.status == "pending":
                try:
                    self._pending.remove(job)
                except ValueError:
                    pass
                job.cancel_event.set()
                job.status = "canceled"
                job.finished_at = _now()
                cleanup = job
            elif job.status == "running":
                job.cancel_event.set()
                return True
            else:
                return False
        # 排队中的任务被摘掉后永远不会进 _run，参考音频只能在锁外这里清
        if cleanup is not None:
            self._cleanup_prompt(cleanup)
            return True
        return False

    def delete(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job.status in {"pending", "running"}:
                return False
            self._jobs.pop(job_id, None)
            return True

    # ---------------------------------------------------------- 工作线程

    def _loop(self) -> None:
        while True:
            job: Job | None = None
            with self._lock:
                if self._pending:
                    job = self._pending.popleft()
                    self._current = job
            if job is None:
                self._wake.wait(timeout=1.0)
                self._wake.clear()
                continue
            try:
                self._run(job)
            except Exception:  # noqa: BLE001 —— 单条任务异常不能杀死唯一的消费线程
                log.exception("任务 %s 执行异常", job.id)
            finally:
                with self._lock:
                    self._current = None

    def _cleanup_prompt(self, job: Job) -> None:
        """删除任务自己的参考音频副本。

        Windows 上文件仍被占用时 unlink 会抛 WinError 32；这个线程是队列唯一的
        消费者，异常一旦冒出去整条队列就永久卡死（submit 仍返回 job_id，但永远
        pending），所以这里必须自己吞掉并记日志。
        """
        if not job.prompt_wav:
            return
        try:
            Path(job.prompt_wav).unlink(missing_ok=True)
        except OSError as exc:
            log.warning("清理任务参考音频失败：%s（%s）", job.prompt_wav, exc)

    def _run(self, job: Job) -> None:
        try:
            if job.cancel_event.is_set():
                job.status = "canceled"
                return

            job.status = "running"
            job.started_at = _now()
            prompt_path = None
            if job.prompt_wav:
                prompt_path = Path(job.prompt_wav)

            def on_progress(done: int, total: int) -> None:
                job.done, job.total = done, total

            def should_cancel() -> bool:
                return job.cancel_event.is_set()

            samples, sr, meta = pipeline.synthesize_segments(
                job.spec, prompt_path, on_progress=on_progress, should_cancel=should_cancel
            )

            if job.cancel_event.is_set():
                raise EngineError("任务已取消", "CANCELED")

            params = {
                "speed": audio.safe_float(job.spec.get("speed"), 1.0),
                "seed": int(job.spec.get("seed") or 0),
                "split": job.spec.get("split") or "auto",
                "gap_ms": int(audio.safe_float(job.spec.get("gap_ms"), 250)),
                "text_frontend": job.spec.get("text_frontend", True) is not False,
            }
            work = pipeline.persist_work(
                samples, sr, meta, job.spec.get("title"), job.spec.get("tags") or [], params
            )
            job.work_id = work["id"]
            job.status = "done"
            job.error = None
        except EngineError as exc:
            job.status = "canceled" if exc.code == "CANCELED" else "failed"
            job.error = exc.message
        except Exception as exc:  # noqa: BLE001 —— 一条任务失败不能拖垮队列
            job.status = "failed"
            job.error = f"{type(exc).__name__}: {exc}"
        finally:
            job.finished_at = _now()
            self._cleanup_prompt(job)


jobs = JobManager()
