import os
import re
import json
import time
import base64
import hmac
import secrets
import threading
import urllib.parse
from collections import OrderedDict, deque

import requests
from flask import Flask, render_template, request, Response, stream_with_context

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 28 * 1024 * 1024  # a request with up to 4 photos

# =========================================================
# 🔑 DYNAMIC MULTI-TOKEN LOADER (Render Environment Variables)
# =========================================================
POLLINATIONS_API_KEYS = []

primary_key = os.environ.get("POLLINATIONS_API_KEY", "").strip()
if primary_key:
    POLLINATIONS_API_KEYS.append(primary_key)

for env_name, env_val in os.environ.items():
    if env_name.startswith("POLLINATION") and env_name != "POLLINATIONS_API_KEY":
        val = env_val.strip()
        if val and val not in POLLINATIONS_API_KEYS:
            POLLINATIONS_API_KEYS.append(val)

print(f"✅ Active Pollinations Keys Loaded: {len(POLLINATIONS_API_KEYS)}")

GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "").strip()

# Optional: set ASADAI_ACCESS_CODE in Render to make the chat private (the page asks for the code once).
ACCESS_CODE = os.environ.get("ASADAI_ACCESS_CODE", "").strip()

# =========================================================
# 🎯 MODEL SELECTION LIST
# =========================================================
AVAILABLE_MODELS = {
    "image-gen": "Image Generator (FLUX AI)",
    "llama-groq": "OpenAI GPT-OSS Fast",
    "gpt-5.4-mini": "GPT-5.4 Mini",
    "deepseek": "DeepSeek V3.2",
    "openai": "GPT-4o (Standard)",
    "llama": "Llama 3.3 70B (Pollinations)",
    "qwen-coder": "Qwen Coder (Pollinations)",
}
# Models that can look at pictures. Any other model is swapped for "openai" when a photo is attached.
VISION_MODELS = {"openai", "gpt-5.4-mini"}

CHAT_URL = "https://gen.pollinations.ai/v1/chat/completions"
EDIT_URL = "https://gen.pollinations.ai/v1/images/edits"
GENERATIONS_URL = "https://gen.pollinations.ai/v1/images/generations"
GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"

IMAGE_MODELS = [m for m in os.environ.get("ASADAI_IMAGE_MODEL", "flux").replace(" ", "").split(",") if m]
EDIT_MODELS = [m for m in os.environ.get("ASADAI_EDIT_MODEL", "kontext,klein").replace(" ", "").split(",") if m]

MAX_IMAGES = 4
MAX_IMAGE_BYTES = 6 * 1024 * 1024
MAX_HISTORY = 30


@app.route("/")
def index():
    return render_template("index.html", models=AVAILABLE_MODELS, needs_code=bool(ACCESS_CODE))


def get_stream_headers():
    return {
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    }


def sse(obj):
    return f"data: {json.dumps(obj)}\n\n"


def sse_response(obj):
    return Response(sse(obj), mimetype="text/event-stream", headers=get_stream_headers())


# =========================================================
# 🛡️ ACCESS CODE + RATE LIMIT (nobody can burn the API quota)
# =========================================================
def access_ok():
    if not ACCESS_CODE:
        return True
    given = request.headers.get("X-Access-Code", "")
    return hmac.compare_digest(given.encode("utf-8"), ACCESS_CODE.encode("utf-8"))


def client_ip():
    fwd = request.headers.get("X-Forwarded-For", "")
    return (fwd.split(",")[0].strip() if fwd else "") or request.remote_addr or "?"


_RL = {}
_RL_LOCK = threading.Lock()


def rate_limited(kind, limit, window):
    """0 = allowed, otherwise the number of seconds to wait."""
    ip = client_ip()
    now = time.time()
    with _RL_LOCK:
        dq = _RL.setdefault((ip, kind), deque())
        while dq and now - dq[0] > window:
            dq.popleft()
        if len(dq) >= limit:
            return int(window - (now - dq[0])) + 1
        dq.append(now)
        if len(_RL) > 4000:
            for k in [k for k, v in _RL.items() if not v or now - v[-1] > 3600]:
                _RL.pop(k, None)
    return 0


def env_int(name, default):
    try:
        return max(1, int(os.environ.get(name, default)))
    except ValueError:
        return default


RATE_CHAT = env_int("ASADAI_RATE_CHAT", 30)  # messages per minute per visitor
RATE_IMAGE = env_int("ASADAI_RATE_IMAGE", 10)  # image jobs per 10 minutes per visitor


# =========================================================
# 🔁 POLLINATIONS CALLS WITH KEY ROTATION (the key never leaves the server)
# =========================================================
def pol_request(method, url, headers=None, **kw):
    """Try every configured key in turn (then no key). Key/quota/server errors move on to the next key."""
    last_resp = None
    last_exc = None
    for key in POLLINATIONS_API_KEYS + [""]:
        h = dict(headers or {})
        if key:
            h["Authorization"] = f"Bearer {key}"
        try:
            r = requests.request(method, url, headers=h, **kw)
        except requests.RequestException as e:
            last_exc = e
            continue
        if r.status_code in (401, 402, 403, 429) or r.status_code >= 500:
            if last_resp is not None:
                last_resp.close()
            last_resp = r
            continue
        return r
    if last_resp is not None:
        return last_resp
    raise RuntimeError(f"Pollinations could not be reached ({last_exc})")


def resp_error(r):
    try:
        j = r.json()
        err = j.get("error", j)
        if isinstance(err, dict):
            err = err.get("message") or err
        return f"HTTP {r.status_code}: {str(err)[:160]}"
    except Exception:
        return f"HTTP {r.status_code}: {(r.text or '')[:160]}"


# =========================================================
# 🧹 CLEAN WHAT THE BROWSER SENDS (the server decides the system prompt)
# =========================================================
IMG_CARD_RE = re.compile(r'<div class="img-card".*?</div>', re.S)
IMG_TAG_RE = re.compile(r"<img[^>]*>", re.S)


def system_prompt_for(model):
    if "coder" in model:
        return "You are Asad AI (Qwen Coder Engine). Provide excellent clean code instructions."
    return "You are Asad AI, a helpful assistant built by solo developer Asad."


def clean_history(raw):
    out = []
    if not isinstance(raw, list):
        return out
    for m in raw[-MAX_HISTORY:]:
        if not isinstance(m, dict):
            continue
        role, content = m.get("role"), m.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue  # "system" messages from the browser are ignored on purpose
        content = IMG_TAG_RE.sub("[image]", IMG_CARD_RE.sub("[generated image]", content)).strip()
        if content:
            out.append({"role": role, "content": content[:8000]})
    return out


def parse_images(raw):
    """-> list of (mime, bytes, data_url); raises ValueError with a friendly message."""
    if not raw:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_IMAGES:
        raise ValueError(f"You can attach up to {MAX_IMAGES} images.")
    out = []
    for s in raw:
        if not isinstance(s, str) or not s.startswith("data:image/") or "," not in s or len(s) > 9_000_000:
            raise ValueError("One of the images could not be read.")
        head, b64 = s.split(",", 1)
        mime = head[5:].split(";")[0].lower()
        if mime not in ("image/jpeg", "image/png", "image/webp", "image/gif"):
            raise ValueError("Only JPG, PNG, WebP and GIF images are supported.")
        try:
            data = base64.b64decode(b64, validate=False)
        except Exception:
            raise ValueError("One of the images could not be read.")
        if not data or len(data) > MAX_IMAGE_BYTES:
            raise ValueError("An image is too large (max 6 MB).")
        out.append((mime, data, s))
    return out


def sniff_mime(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:3] == b"GIF":
        return "image/gif"
    return None


# =========================================================
# 🖼️ TEMPORARY IMAGE STORE (results are kept in RAM for a few hours)
# =========================================================
IMG_STORE = OrderedDict()
IMG_LOCK = threading.Lock()
IMG_TTL = 3 * 3600
IMG_MAX_ITEMS = 40
IMG_MAX_BYTES = 70 * 1024 * 1024


def store_image(data, mime):
    token = secrets.token_hex(16)
    now = time.time()
    with IMG_LOCK:
        IMG_STORE[token] = (data, mime, now)
        total = sum(len(v[0]) for v in IMG_STORE.values())
        while IMG_STORE and (
            len(IMG_STORE) > IMG_MAX_ITEMS
            or total > IMG_MAX_BYTES
            or now - next(iter(IMG_STORE.values()))[2] > IMG_TTL
        ):
            _, (old, _m, _t) = IMG_STORE.popitem(last=False)
            total -= len(old)
    return token


@app.route("/img/<token>")
def get_image(token):
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        return Response("Not found.", status=404, mimetype="text/plain")
    with IMG_LOCK:
        item = IMG_STORE.get(token)
    if not item:
        return Response("This image has expired.", status=404, mimetype="text/plain")
    return Response(item[0], mimetype=item[1], headers={"Cache-Control": "private, max-age=3600", "X-Robots-Tag": "noindex"})


def extract_image(r):
    ctype = (r.headers.get("content-type") or "").split(";")[0].strip().lower()
    if ctype.startswith("image/"):
        return r.content, sniff_mime(r.content) or ctype
    j = r.json()
    item = (j.get("data") or [{}])[0]
    if item.get("b64_json"):
        raw = base64.b64decode(item["b64_json"])
        return raw, sniff_mime(raw) or "image/png"
    if item.get("url"):
        rr = requests.get(item["url"], timeout=60)
        rr.raise_for_status()
        return rr.content, sniff_mime(rr.content) or "image/png"
    raise ValueError("no image in the response")


# =========================================================
# 🎨 IMAGE JOBS (all run on the server, so the API key is never sent to the browser)
# =========================================================
def generate_image_bytes(prompt):
    enc = urllib.parse.quote(prompt[:900], safe="")
    errors = []
    for model in IMAGE_MODELS:
        url = (
            f"https://gen.pollinations.ai/image/{enc}?model={urllib.parse.quote(model)}"
            f"&width=1024&height=1024&nologo=true&seed={secrets.randbelow(10**9)}"
        )
        try:
            r = pol_request("GET", url, timeout=(10, 120))
            if r.status_code == 200 and (r.headers.get("content-type") or "").startswith("image/"):
                return r.content, sniff_mime(r.content) or "image/jpeg"
            errors.append(f"{model}: {resp_error(r)}")
        except Exception as e:
            errors.append(f"{model}: {e}")
    raise RuntimeError("Could not generate the image (" + "; ".join(errors)[:260] + ")")


def edit_image_bytes(prompt, images):
    deadline = time.time() + 165
    errors = []
    for model in EDIT_MODELS:
        if time.time() > deadline:
            break
        # 1) OpenAI-style edit with the photos uploaded as files
        try:
            field = "image" if len(images) == 1 else "image[]"
            files = [(field, (f"image{i}.jpg", data, mime)) for i, (mime, data, _d) in enumerate(images)]
            r = pol_request(
                "POST", EDIT_URL,
                data={"model": model, "prompt": prompt[:1500], "response_format": "b64_json", "n": "1"},
                files=files, timeout=(10, 150),
            )
            if r.status_code == 200:
                return extract_image(r)
            errors.append(f"{model}: {resp_error(r)}")
        except Exception as e:
            errors.append(f"{model}: {e}")
        if time.time() > deadline:
            break
        # 2) generations endpoint with the photos as data-URIs (a list, not one string)
        try:
            r = pol_request(
                "POST", GENERATIONS_URL,
                json={"model": model, "prompt": prompt[:1500], "image": [d for *_x, d in images], "response_format": "b64_json", "n": 1},
                timeout=(10, 150),
            )
            if r.status_code == 200:
                return extract_image(r)
            errors.append(f"{model}: {resp_error(r)}")
        except Exception as e:
            errors.append(f"{model}: {e}")
    raise RuntimeError("Could not edit the image (" + "; ".join(errors)[:260] + ")")


def image_parts(images):
    return [{"type": "image_url", "image_url": {"url": d}} for *_x, d in images]


def idea_prompt_from_images(images, idea):
    ask = (
        "You write prompts for an AI image generator. Look at the attached image(s) and write ONE detailed prompt "
        "(max 90 words) for a NEW image inspired by them: keep what is interesting (subject, style, mood, colors, "
        "composition) but make it a fresh creation, not a copy. "
        + (f'The user wants: "{idea}". Follow that direction. ' if idea else "Add a creative twist. ")
        + "Output only the prompt text."
    )
    r = pol_request(
        "POST", CHAT_URL,
        json={"model": "openai", "messages": [{"role": "user", "content": [{"type": "text", "text": ask}] + image_parts(images)}], "stream": False},
        timeout=(10, 90),
    )
    if r.status_code != 200:
        raise RuntimeError("Could not look at the image (" + resp_error(r) + ")")
    text = ((r.json().get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    text = text.strip().strip('"').strip()
    if not text:
        raise RuntimeError("Could not look at the image (empty answer)")
    return text[:900]


def run_job_sse(work):
    """Run a slow image job in a thread; keep the connection alive; send {image_url} or {error}."""
    box = {}

    def target():
        try:
            box["res"] = work()
        except Exception as e:  # noqa: BLE001
            box["err"] = str(e)

    t = threading.Thread(target=target, daemon=True)
    t.start()

    def gen():
        yield "data: [STATUS: working]\n\n"
        while t.is_alive():
            t.join(8)
            if t.is_alive():
                yield ": keep-alive\n\n"
        if "err" in box:
            print(f"[image] failed: {box['err']}")
            yield sse({"error": box["err"][:320]})
        else:
            yield sse(box["res"])

    return Response(stream_with_context(gen()), mimetype="text/event-stream", headers=get_stream_headers())


def finish_image(data, mime, extra=None):
    token = store_image(data, mime)
    out = {"image_url": f"/img/{token}"}
    out.update(extra or {})
    return out


# =========================================================
# 💬 TEXT STREAMING
# =========================================================
def iter_openai_stream(resp):
    for line in resp.iter_lines():
        if not line:
            continue
        s = line.decode("utf-8", "replace").strip()
        if not s.startswith("data:"):
            continue
        payload = s[5:].strip()
        if payload == "[DONE]":
            break
        try:
            j = json.loads(payload)
        except ValueError:
            continue
        if isinstance(j, dict) and j.get("error"):
            yield sse({"error": str(j["error"])[:200]})
            continue
        try:
            token = j["choices"][0]["delta"].get("content") or ""
        except (KeyError, IndexError, TypeError, AttributeError):
            token = ""
        if token:
            yield sse({"token": token})


def stream_text(messages, model):
    def gen():
        use_model = model
        if model == "llama-groq":
            yield "data: [STATUS: Thinking via Groq...] 🧠\n\n"
            reason = "no Groq key"
            if GROQ_API_KEY:
                try:
                    r = requests.post(
                        GROQ_URL,
                        json={"model": "openai/gpt-oss-120b", "messages": messages, "stream": True},
                        headers={"Authorization": f"Bearer {GROQ_API_KEY}", "Content-Type": "application/json"},
                        stream=True, timeout=(10, 120),
                    )
                    if r.status_code == 200:
                        yield from iter_openai_stream(r)
                        return
                    reason = f"Groq {resp_error(r)}"
                    r.close()
                except requests.RequestException as e:
                    reason = f"Groq unreachable ({e})"
            print(f"[chat] {reason} - using GPT-4o instead")
            yield "data: [STATUS: Groq is busy, switching to GPT-4o...]\n\n"
            use_model = "openai"
        else:
            yield f"data: [STATUS: Core Engine -> {model}] 🧠\n\n"
        try:
            r = pol_request("POST", CHAT_URL, json={"model": use_model, "messages": messages, "stream": True}, stream=True, timeout=(10, 120))
        except Exception as e:  # noqa: BLE001
            yield sse({"error": str(e)[:200]})
            return
        if r.status_code != 200:
            yield sse({"error": f"The AI service said: {resp_error(r)}"})
            r.close()
            return
        yield from iter_openai_stream(r)

    return Response(stream_with_context(gen()), mimetype="text/event-stream", headers=get_stream_headers())


def stream_vision(messages, images, model):
    """Ask about attached photos (describe, read text / OCR, answer questions)."""
    use_model = model if model in VISION_MODELS else "openai"
    last = messages[-1] if messages and messages[-1]["role"] == "user" else None
    text = (last["content"] if last else "") or "Describe this image and read any text in it."
    history = messages[:-1] if last else messages
    msgs = [{"role": "system", "content": system_prompt_for(model) + " When an image contains text, read it carefully (OCR)."}]
    msgs += history
    msgs.append({"role": "user", "content": [{"type": "text", "text": text}] + image_parts(images)})

    def gen():
        yield f"data: [STATUS: Looking at the image -> {use_model}] 👁️\n\n"
        try:
            r = pol_request("POST", CHAT_URL, json={"model": use_model, "messages": msgs, "stream": True}, stream=True, timeout=(10, 120))
        except Exception as e:  # noqa: BLE001
            yield sse({"error": str(e)[:200]})
            return
        if r.status_code != 200:
            yield sse({"error": f"Could not read the image: {resp_error(r)}"})
            r.close()
            return
        yield from iter_openai_stream(r)

    return Response(stream_with_context(gen()), mimetype="text/event-stream", headers=get_stream_headers())


# =========================================================
# 💬 MAIN CHAT & IMAGE ROUTER
# =========================================================
@app.route("/chat_stream", methods=["POST"])
def chat_stream():
    if not access_ok():
        return sse_response({"error": "This chat is private. Enter the access code.", "auth": True})

    data = request.get_json(silent=True) or {}
    selected_model = str(data.get("model") or "llama-groq")
    if selected_model not in AVAILABLE_MODELS:
        selected_model = "llama-groq"

    history = clean_history(data.get("messages"))
    if not history:
        return sse_response({"error": "No messages provided"})

    try:
        images = parse_images(data.get("images"))
    except ValueError as e:
        return sse_response({"error": str(e)})

    mode = str(data.get("mode") or "")
    if images:
        if mode not in ("ask", "edit", "inspire"):
            mode = "edit" if selected_model == "image-gen" else "ask"
    else:
        mode = "generate" if selected_model == "image-gen" else "chat"

    heavy = mode in ("generate", "edit", "inspire")
    wait = (
        rate_limited("image", RATE_IMAGE, 600) if heavy else rate_limited("chat", RATE_CHAT, 60)
    )
    if wait:
        return sse_response({"error": f"Too many requests. Please try again in {wait} seconds."})

    last_user = next((m["content"] for m in reversed(history) if m["role"] == "user"), "")

    if mode == "generate":
        return run_job_sse(lambda: finish_image(*generate_image_bytes(last_user)))

    if mode == "edit":
        if not last_user:
            return sse_response({"error": "Tell me what to change in the image."})
        return run_job_sse(lambda: finish_image(*edit_image_bytes(last_user, images)))

    if mode == "inspire":
        def inspire():
            idea = last_user if last_user and "[image]" not in last_user else ""
            prompt = idea_prompt_from_images(images, idea)
            data_, mime = generate_image_bytes(prompt)
            return finish_image(data_, mime, {"prompt_used": prompt})
        return run_job_sse(inspire)

    if mode == "ask":
        return stream_vision(history, images, selected_model)

    messages = [{"role": "system", "content": system_prompt_for(selected_model)}] + history
    return stream_text(messages, selected_model)


# =========================================================
# ❤️ HEALTH + KEEP-ALIVE
# Render's free plan puts a web service to sleep after ~15 minutes without
# incoming web traffic, and that also stops the WhatsApp bot (linked devices
# included). A tiny self-ping every 8 minutes keeps it awake.
# Turn off with ASADMD_KEEPALIVE=0.
# =========================================================
@app.route("/health")
def health():
    return "ok", 200


def _keepalive_loop(url):
    time.sleep(60)
    while True:
        try:
            requests.get(url + "/health", timeout=20)
        except Exception as e:
            print(f"[keepalive] ping failed: {e}")
        time.sleep(480)


_ka_url = (os.environ.get("ASADMD_PUBLIC_URL") or os.environ.get("RENDER_EXTERNAL_URL") or "").rstrip("/")
if _ka_url and os.environ.get("ASADMD_KEEPALIVE", "1") != "0":
    threading.Thread(target=_keepalive_loop, args=(_ka_url,), daemon=True).start()
    print(f"[keepalive] pinging {_ka_url}/health every 8 minutes")

# =========================================================
# 📦 BACKUP DOWNLOADS
# The WhatsApp bot (Node) builds the zip and listens only on 127.0.0.1.
# These routes just forward /backup/<token> to it, so the bot needs no public port.
# =========================================================
BACKUP_PORT = int(os.environ.get("ASADMD_BACKUP_PORT", "10001"))
BACKUP_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
_PASS_HEADERS = {"content-type", "content-disposition", "cache-control",
                 "x-robots-tag", "x-content-type-options", "retry-after"}


def _proxy_backup(token, suffix=""):
    if not BACKUP_TOKEN_RE.match(token):
        return Response("Link not valid.", status=404, mimetype="text/plain")
    try:
        upstream = requests.get(
            f"http://127.0.0.1:{BACKUP_PORT}/backup/{token}{suffix}",
            stream=True,
            timeout=(5, 120),
            headers={"X-Forwarded-For": request.headers.get("X-Forwarded-For", request.remote_addr or "")},
        )
    except requests.RequestException:
        return Response("The backup service is starting. Please try again in a minute.",
                        status=503, mimetype="text/plain", headers={"Retry-After": "20"})

    def body():
        try:
            for chunk in upstream.iter_content(chunk_size=65536):
                if chunk:
                    yield chunk
        finally:
            upstream.close()

    headers = {k: v for k, v in upstream.headers.items() if k.lower() in _PASS_HEADERS}
    return Response(stream_with_context(body()), status=upstream.status_code, headers=headers)


@app.route("/backup/<token>")
def backup_page(token):
    return _proxy_backup(token)


@app.route("/backup/<token>/download")
def backup_download(token):
    return _proxy_backup(token, "/download")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 10000))
    app.run(host="0.0.0.0", port=port)
