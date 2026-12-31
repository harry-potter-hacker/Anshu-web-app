import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
import requests

PAYLOAD = json.loads(os.environ["PAYLOAD_JSON"])
CKPT_DIR = Path(os.environ.get("CKPT_DIR", f"/tmp/ckpt_{PAYLOAD['job_id']}"))
GH_TOKEN = os.environ.get("GITHUB_TOKEN", "")
GH_REPO = os.environ.get("GITHUB_REPOSITORY", "")

SB_URL = os.environ["SUPABASE_URL"].rstrip("/")
SB_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
WORKER_URL = os.environ["WORKER_URL"].rstrip("/")
CB_SECRET = os.environ["WORKER_CALLBACK_SECRET"]
BOT_TOKEN = os.environ["TG_BOT_TOKEN"]
LOG_CHANNEL_ID = os.environ["LOG_CHANNEL_ID"]

DEFAULT_CHUNK_SIZE = 480
MAX_CHUNKS_PER_EPISODE = 40
SOFT_LIMIT_SECONDS = 12.5 * 60
MAX_WAIT_NO_KEY_SECONDS = 180

SB_HEADERS = {
    "apikey": SB_KEY,
    "Authorization": f"Bearer {SB_KEY}",
    "Content-Type": "application/json",
}


def safe_title(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', " ", (name or "Episode")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned or "Episode"


def set_github_output(name: str, value: str):
    out_path = os.environ.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as f:
            f.write(f"{name}={value}\n")


def split_chunks(text: str, size: int, max_chunks: int):
    size = max(1, min(int(size or DEFAULT_CHUNK_SIZE), DEFAULT_CHUNK_SIZE))
    max_chunks = max(1, min(int(max_chunks or MAX_CHUNKS_PER_EPISODE), MAX_CHUNKS_PER_EPISODE))
    text = re.sub(r"\s+", " ", text).strip()
    parts = []
    while text and len(parts) < max_chunks:
        if len(text) <= size:
            parts.append(text)
            break
        cut = text.rfind(" ", 0, size)
        if cut < size // 2:
            cut = size
        parts.append(text[:cut].strip())
        text = text[cut:].strip()
    return parts


def update_job(job_id: str, patch: dict):
    requests.post(
        f"{WORKER_URL}/api/internal/job-update",
        headers={"X-Callback-Secret": CB_SECRET, "Content-Type": "application/json"},
        json={"job_id": job_id, **patch},
        timeout=30,
    )


def lease_key():
    r = requests.post(
        f"{SB_URL}/rest/v1/rpc/lease_fish_key",
        headers=SB_HEADERS,
        json={"p_cooldown_seconds": 15},
        timeout=30,
    )
    r.raise_for_status()
    rows = r.json()
    return rows[0] if rows else None


def report_key(key_id: int, ok: bool, status_code=None, error=None):
    requests.post(
        f"{SB_URL}/rest/v1/rpc/report_fish_key_result",
        headers=SB_HEADERS,
        json={
            "p_key_id": key_id,
            "p_ok": ok,
            "p_status_code": status_code,
            "p_error": error,
            "p_cooldown_seconds": 90,
        },
        timeout=30,
    )


def tts_fish_audio(api_key: str, voice_id: str, text: str, out_mp3: Path):
    resp = requests.post(
        "https://api.fish.audio/v1/tts",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        json={"text": text, "reference_id": voice_id, "format": "mp3"},
        timeout=120,
    )
    if resp.status_code == 200 and resp.content:
        out_mp3.write_bytes(resp.content)
        return True, 200, None
    return False, resp.status_code, resp.text[:200]


def merge_mp3(chunk_files, out_mp3: Path, title: str):
    list_file = out_mp3.parent / "concat.txt"
    list_file.write_text("\n".join(f"file '{p.resolve()}'" for p in chunk_files), encoding="utf-8")
    temp_merged = out_mp3.parent / "merged_raw.mp3"

    subprocess.run(
        ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(list_file), "-c", "copy", str(temp_merged)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(temp_merged),
            "-map_metadata",
            "-1",
            "-c:a",
            "copy",
            "-metadata",
            f"title={title}",
            "-id3v2_version",
            "3",
            "-write_id3v1",
            "1",
            str(out_mp3),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def deliver_telegram(user_chat_id: str, mp3_path: Path, txt_path: Path, title: str, meta: dict):
    api = f"https://api.telegram.org/bot{BOT_TOKEN}"
    filename = f"{title}.mp3"

    with open(mp3_path, "rb") as f:
        r = requests.post(
            f"{api}/sendAudio",
            data={
                "chat_id": user_chat_id,
                "title": title,
                "caption": f"{title} · {meta['voice_id']}",
            },
            files={"audio": (filename, f, "audio/mpeg")},
            timeout=120,
        )
        r.raise_for_status()
        res = r.json()["result"]
        file_id = res["audio"]["file_id"]

    log_caption = (
        f"Job: {meta['job_id']}\n"
        f"User: {meta['user_email']} ({user_chat_id})\n"
        f"Episode: {title}\n"
        f"Voice: {meta['voice_id']}\n"
        f"Chunks: {meta['total_chunks']}/{meta['total_chunks']}"
    )
    requests.post(
        f"{api}/sendAudio",
        data={"chat_id": LOG_CHANNEL_ID, "audio": file_id, "title": title, "caption": log_caption},
        timeout=60,
    )
    with open(txt_path, "rb") as f:
        requests.post(
            f"{api}/sendDocument",
            data={"chat_id": LOG_CHANNEL_ID, "caption": f"Script · {title}"},
            files={"document": (f"{title}.txt", f, "text/plain")},
            timeout=60,
        )
    return res["message_id"]


def trigger_resume_dispatch(payload: dict, next_chunk: int):
    if not GH_TOKEN or not GH_REPO:
        return
    next_payload = {**payload, "start_chunk": next_chunk}
    requests.post(
        f"https://api.github.com/repos/{GH_REPO}/dispatches",
        headers={
            "Authorization": f"Bearer {GH_TOKEN}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "audio-studio-runner",
        },
        json={"event_type": "generate_tts_episode", "client_payload": next_payload},
        timeout=30,
    )


def main():
    start_ts = time.monotonic()
    job_id = PAYLOAD["job_id"]
    title = safe_title(PAYLOAD["episode_name"])

    chunks_dir = CKPT_DIR / "chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    txt_path = CKPT_DIR / f"{title}.txt"
    txt_path.write_text(PAYLOAD["text"], encoding="utf-8")

    chunks = split_chunks(
        PAYLOAD["text"],
        PAYLOAD.get("chunk_size", DEFAULT_CHUNK_SIZE),
        PAYLOAD.get("max_chunks", MAX_CHUNKS_PER_EPISODE),
    )
    total = len(chunks)
    start_idx = max(1, int(PAYLOAD.get("start_chunk", 1)))

    existing_done = sum(1 for i in range(1, total + 1) if (chunks_dir / f"chunk_{i:04d}.mp3").exists())
    init_pct = 0 if existing_done == 0 else max(1, int((existing_done / total) * 90))
    update_job(
        job_id,
        {
            "status": "processing",
            "total_chunks": total,
            "completed_chunks": existing_done,
            "progress": init_pct,
            "log": f"Resuming from chunk {start_idx}/{total}" if start_idx > 1 else "Starting chunks",
        },
    )

    done_files = []
    no_key_waited = 0

    for idx in range(1, total + 1):
        out_chunk = chunks_dir / f"chunk_{idx:04d}.mp3"
        if out_chunk.exists() and out_chunk.stat().st_size > 0:
            done_files.append(out_chunk)
            continue

        if idx >= start_idx and (time.monotonic() - start_ts) >= SOFT_LIMIT_SECONDS:
            completed = len(done_files)
            pct = max(1, int((completed / total) * 90))
            update_job(
                job_id,
                {
                    "status": "continuing",
                    "completed_chunks": completed,
                    "progress": pct,
                    "log": f"Time budget reached at chunk {idx}/{total}; handing off",
                },
            )
            set_github_output("handoff", "true")
            trigger_resume_dispatch(PAYLOAD, idx)
            return

        while True:
            key = lease_key()
            if not key:
                if no_key_waited >= MAX_WAIT_NO_KEY_SECONDS:
                    completed = len(done_files)
                    pct = max(1, int((completed / total) * 90))
                    update_job(
                        job_id,
                        {
                            "status": "continuing",
                            "completed_chunks": completed,
                            "progress": pct,
                            "log": "Keys busy/cooling; handing off job",
                        },
                    )
                    set_github_output("handoff", "true")
                    trigger_resume_dispatch(PAYLOAD, idx)
                    return
                update_job(job_id, {"status": "continuing", "log": "Waiting for available API key..."})
                time.sleep(10)
                no_key_waited += 10
                continue

            no_key_waited = 0
            ok, code, err = tts_fish_audio(key["api_key"], PAYLOAD["voice_id"], chunks[idx - 1], out_chunk)
            report_key(key["id"], ok, code, err)
            if ok:
                break
            if code == 429:
                update_job(job_id, {"status": "continuing", "log": f"Key {key['label']} rate-limited (90s), rotating..."})
            else:
                time.sleep(2)

        done_files.append(out_chunk)
        completed = len(done_files)
        pct = 95 if completed == total else max(1, int((completed / total) * 90))
        update_job(
            job_id,
            {
                "status": "processing",
                "completed_chunks": completed,
                "progress": pct,
                "log": f"Chunk {completed}/{total} done",
            },
        )

    final_mp3 = CKPT_DIR / f"{title}.mp3"
    merge_mp3(done_files, final_mp3, title)
    msg_id = deliver_telegram(PAYLOAD["telegram_id"], final_mp3, txt_path, title, {**PAYLOAD, "total_chunks": total})
    update_job(
        job_id,
        {
            "status": "sent",
            "completed_chunks": total,
            "progress": 100,
            "log": "Delivered to Telegram",
            "telegram_message_id": msg_id,
        },
    )
    set_github_output("handoff", "false")
    shutil.rmtree(CKPT_DIR, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        update_job(PAYLOAD["job_id"], {"status": "failed", "log": "Worker failed", "error": str(e)[:400]})
        raise
