"""Make the exercise animations for the Show me how page (README 3.7). Run locally, once; never in Azure.

For each bodyweight exercise in free-exercise-db (public domain) that has its two photos (start and end):
  1. download the photos;
  2. ask gpt-image-2.5-sunburst (Azure OpenAI) for the photo halfway between them;
  3. fill in smooth frames start -> middle -> end with RIFE (free AI frame interpolation, runs on this PC);
  4. save a looping animated WebP: hold, move, hold, move back (<id>.webp);
  5. also save a crossfade of the two real photos, no AI and free (<id>.fade.webp).
Then write review.html, which shows both next to the photos.

  python -I scripts/animations/make.py --rife <rife-ncnn-vulkan folder> [--only id,id] [--no-foundry] [--limit N]

Everything goes into .cache/animations/ (git-ignored). It resumes: finished exercises are skipped, and middle
poses already made are reused, so a re-run never pays twice. Sign-in is your `az login`; the token is never printed.
Needs: Python 3.12+, Pillow, ffmpeg on PATH, rife-ncnn-vulkan (MIT, github.com/nihui/rife-ncnn-vulkan).
"""
import argparse
import base64
import html
import json
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache"
DATASET = CACHE / "fedb"
WORK = CACHE / "animations" / "work"
OUT = CACHE / "animations" / "out"
RAW = "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main"

ENDPOINT = "https://oai-2mahbykzegutc.openai.azure.com"
DEPLOYMENT = "gpt-image-2.5-sunburst"
API = f"{ENDPOINT}/openai/deployments/{DEPLOYMENT}/images/edits?api-version=2025-04-01-preview"
MIN_GAP = 62  # seconds between image calls: the deployment allows about one a minute

WIDTH = 480  # the page shows animations at most ~360-480 px wide
FPS = 12
STEPS = 4  # in-between frames on each side of the middle pose
HOLD = 8  # frames held at each end (~0.65 s)

PROMPT = (
    'These two photos show the start and end positions of the exercise "{name}". How it is done: {steps} '
    "Create the single photo exactly halfway through the movement between them: the same person, same clothes, "
    "same room, same camera angle, framing and lighting, with the background unchanged. "
    "Photorealistic, correct exercise form, no text, nothing added."
)


class Blocked(Exception):
    """Azure's content filter refused the middle pose (it sometimes flags exercise poses or sportswear)."""


def log(*a):
    print(*a, flush=True)


def fetch(url: str, dest: Path) -> Path:
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(url, timeout=60) as r:
            dest.write_bytes(r.read())
    return dest


def exercises() -> list[dict]:
    data = json.loads(fetch(f"{RAW}/dist/exercises.json", DATASET / "exercises.json").read_text(encoding="utf-8"))
    return [e for e in data if e.get("equipment") == "body only" and len(e.get("images", [])) >= 2]


def token() -> str:
    return subprocess.run(
        ["az", "account", "get-access-token", "--resource", "https://cognitiveservices.azure.com", "--query", "accessToken", "-o", "tsv"],
        check=True, capture_output=True, text=True, shell=sys.platform == "win32",
    ).stdout.strip()


class Foundry:
    def __init__(self):
        self.tok, self.tok_at, self.last = "", 0.0, 0.0

    def middle(self, ex: dict, a: Path, b: Path, size: str) -> bytes:
        steps = " ".join(ex.get("instructions", [])[:3])[:600]
        prompt = PROMPT.format(name=ex["name"], steps=steps)
        for attempt in range(6):
            wait = self.last + MIN_GAP - time.time()
            if wait > 0:
                time.sleep(wait)
            if time.time() - self.tok_at > 20 * 60:
                self.tok, self.tok_at = token(), time.time()
            self.last = time.time()
            try:
                return self._call(prompt, [a, b], size)
            except urllib.error.HTTPError as e:
                body = e.read().decode(errors="replace")
                if e.code == 401 and attempt < 5:
                    # az hands out its cached token until it is nearly expired: force a fresh one
                    log("    401, refreshing the sign-in token")
                    self.tok_at = 0.0
                    continue
                if e.code == 429 or e.code >= 500:
                    m = re.search(r"retry after (\d+) seconds", body)
                    pause = int(m.group(1)) + 2 if m else 30 * (attempt + 1)
                    log(f"    {e.code}, waiting {pause}s")
                    time.sleep(pause)
                    continue
                if "moderation_blocked" in body or "content_policy" in body:
                    raise Blocked() from None
                raise RuntimeError(f"HTTP {e.code}: {body[:400]}") from None
        raise RuntimeError("gave up after 6 tries")

    def _call(self, prompt: str, images: list[Path], size: str) -> bytes:
        boundary = uuid.uuid4().hex
        parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
                 for k, v in {"prompt": prompt, "size": size, "quality": "medium", "n": "1"}.items()]
        for p in images:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="{p.name}"\r\n'
                         f"Content-Type: image/jpeg\r\n\r\n".encode() + p.read_bytes() + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        req = urllib.request.Request(API, data=b"".join(parts), method="POST", headers={
            "Authorization": f"Bearer {self.tok}", "Content-Type": f"multipart/form-data; boundary={boundary}"})
        with urllib.request.urlopen(req, timeout=300) as r:
            body = json.load(r)
        return base64.b64decode(body["data"][0]["b64_json"])


def api_size(w: int, h: int) -> str:
    r = w / h
    return "1536x1024" if r > 1.2 else "1024x1536" if r < 0.83 else "1024x1024"


def rife(rife_dir: Path, a: Path, b: Path, work: Path, n: int) -> list[Path]:
    work.mkdir(parents=True, exist_ok=True)
    out = []
    for i in range(1, n + 1):
        f = work / f"{i:02d}.png"
        if not f.exists():
            subprocess.run([str(rife_dir / "rife-ncnn-vulkan.exe"), "-0", str(a), "-1", str(b), "-o", str(f),
                            "-s", f"{i / (n + 1):.4f}", "-m", str(rife_dir / "rife-v4.6")], check=True, capture_output=True)
        out.append(f)
    return out


def encode(seq: list[Path], work: Path, dest: Path):
    frames = work / "frames"
    shutil.rmtree(frames, ignore_errors=True)
    frames.mkdir()
    for n, f in enumerate(seq):
        shutil.copy(f, frames / f"{n:04d}.png")
    tmp = dest.with_suffix(".tmp.webp")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", str(frames / "%04d.png"),
                    "-c:v", "libwebp_anim", "-quality", "70", "-loop", "0", str(tmp)], check=True)
    tmp.replace(dest)


def prepare(ex: dict) -> tuple[Path, list[Path], tuple[int, int], Path, Path]:
    """Download the two photos and scale them to the animation size. Returns work dir, photos, size, start, end."""
    work = WORK / ex["id"]
    work.mkdir(parents=True, exist_ok=True)
    photos = [fetch(f"{RAW}/exercises/{p}", DATASET / "photos" / p) for p in ex["images"][:2]]
    w0, h0 = Image.open(photos[0]).size
    size = (WIDTH, round(WIDTH * h0 / w0 / 2) * 2)  # even height, for the encoder
    a, b = work / "start.png", work / "end.png"
    for src, dst in zip(photos, (a, b)):
        Image.open(src).convert("RGB").resize(size, Image.LANCZOS).save(dst)
    return work, photos, size, a, b


def make_fade(ex: dict):
    """The no-AI version: the two real photos fading into each other, same timing as the animation."""
    work, _, _, a, b = prepare(ex)
    fades = work / "fade"
    fades.mkdir(exist_ok=True)
    ia, ib = Image.open(a), Image.open(b)
    moves = []
    for i in range(1, 2 * STEPS + 2):
        f = fades / f"{i:02d}.png"
        Image.blend(ia, ib, i / (2 * STEPS + 2)).save(f)
        moves.append(f)
    encode([a] * HOLD + moves + [b] * HOLD + moves[::-1], work, OUT / f"{ex['id']}.fade.webp")


def make(ex: dict, rife_dir: Path, foundry: Foundry | None):
    eid = ex["id"]
    work, photos, size, a, b = prepare(ex)
    w0, h0 = Image.open(photos[0]).size

    blocked = work / "blocked"  # the filter refused this one before: don't pay for it again
    if foundry and not blocked.exists() and not (work / "middle_full.png").exists():
        try:
            (work / "middle_full.png").write_bytes(foundry.middle(ex, photos[0], photos[1], api_size(w0, h0)))
        except Blocked:
            blocked.touch()
            log(f"    {eid}: the content filter refused the middle pose; using plain interpolation")
    if foundry and (work / "middle_full.png").exists():
        full = work / "middle_full.png"
        mid = work / "middle.png"
        Image.open(full).convert("RGB").resize(size, Image.LANCZOS).save(mid)
        moves = rife(rife_dir, a, mid, work / "h1", STEPS) + [mid] + rife(rife_dir, mid, b, work / "h2", STEPS)
    else:
        moves = rife(rife_dir, a, b, work / "direct", 2 * STEPS + 1)
    encode([a] * HOLD + moves + [b] * HOLD + moves[::-1], work, OUT / f"{eid}.webp")
    shutil.copy(a, OUT / f"{eid}.start.png")
    shutil.copy(b, OUT / f"{eid}.end.png")
    if (work / "middle.png").exists() and not blocked.exists():
        shutil.copy(work / "middle.png", OUT / f"{eid}.middle.png")
    make_fade(ex)


def review(all_ex: list[dict]):
    done = [e for e in all_ex if (OUT / f"{e['id']}.webp").exists()]
    cards = "\n".join(
        f"""<section id="{html.escape(e['id'])}"><h2>{html.escape(e['name'])} <small>{html.escape(e['id'])} · {(OUT / f"{e['id']}.webp").stat().st_size // 1024} KB{' · <b>no middle pose (content filter): plain interpolation</b>' if (WORK / e['id'] / 'blocked').exists() else ''}</small></h2>
<div class="row"><img class="anim" src="{html.escape(e['id'])}.webp" loading="lazy"><img class="anim" src="{html.escape(e['id'])}.fade.webp" loading="lazy">
<div class="src">{''.join(f'<img src="{html.escape(e["id"])}.{k}.png" loading="lazy">' for k in ("start", "middle", "end") if (OUT / f"{e['id']}.{k}.png").exists())}</div></div></section>"""
        for e in done
    )
    (OUT / "review.html").write_text(f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>Exercise animations: review</title>
<style>body{{font:15px system-ui;margin:20px;background:#f6f5f2}} section{{background:#fff;border-radius:10px;padding:12px;margin-bottom:12px}}
h2{{margin:0 0 8px;font-size:17px}} small{{color:#777;font-weight:400;font-size:12px}} .row{{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start}}
.anim{{width:320px;border-radius:6px}} .src img{{width:150px;margin-right:6px;border-radius:4px}}</style></head>
<body><h1>Exercise animations: {len(done)} of {len(all_ex)}</h1><p>Left: the AI animation. Next: the crossfade of the real photos (no AI). Right: start photo, the generated middle pose, end photo.
Note the id of any that look wrong.</p>{cards}</body></html>""", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rife", required=True, type=Path, help="folder with rife-ncnn-vulkan.exe and its rife-v4.6 model")
    ap.add_argument("--only", help="comma-separated exercise ids")
    ap.add_argument("--limit", type=int, help="stop after this many new animations")
    ap.add_argument("--no-foundry", action="store_true", help="interpolate the two photos directly, no middle pose")
    args = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)

    all_ex = exercises()
    todo = [e for e in all_ex if not args.only or e["id"] in args.only.split(",")]
    foundry = None if args.no_foundry else Foundry()
    made = failed = 0
    for i, ex in enumerate(todo, 1):
        if (OUT / f"{ex['id']}.webp").exists() and not args.only:
            if not (OUT / f"{ex['id']}.fade.webp").exists():
                make_fade(ex)  # made before crossfades existed: add just that, free
            continue
        if args.limit and made >= args.limit:
            break
        try:
            make(ex, args.rife, foundry)
            made += 1
            log(f"[{i}/{len(todo)}] {ex['id']}: {(OUT / (ex['id'] + '.webp')).stat().st_size // 1024} KB")
        except Exception as e:  # one bad exercise shouldn't stop the run; re-running retries it
            failed += 1
            log(f"[{i}/{len(todo)}] {ex['id']}: FAILED {e}")
        if made % 10 == 0:
            review(all_ex)
    review(all_ex)
    log(f"done: {made} made, {failed} failed. Review: {OUT / 'review.html'}")


if __name__ == "__main__":
    main()
