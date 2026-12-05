"""Render index.html frame by frame (seek(t) -> screenshot) and pipe to ffmpeg.

  python3 render.py stills 2.0 6.5 ...   # PNGs into ./stills for review
  python3 render.py video [out.mp4]      # silent 60 fps H.264, 30 s
"""
import os, subprocess, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
URL = (HERE / "index.html").as_uri()
FPS, DUR = 60, 30.0


def open_page(p):
    try:
        b = p.chromium.launch()
    except Exception:
        b = p.chromium.launch(channel="chrome")
    page = b.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
    page.goto(URL)
    page.evaluate("window.ready")
    return b, page


def stills(times):
    out = HERE / "stills"
    out.mkdir(exist_ok=True)
    with sync_playwright() as p:
        b, page = open_page(p)
        for t in times:
            page.evaluate(f"seek({t})")
            page.screenshot(path=str(out / f"t{float(t):05.2f}.png"))
        b.close()


def video(dst):
    n = int(round(FPS * DUR))
    ff = subprocess.Popen(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "png", "-i", "-",
         "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart", dst],
        stdin=subprocess.PIPE,
    )
    with sync_playwright() as p:
        b, page = open_page(p)
        for i in range(n):
            page.evaluate(f"seek({i / FPS})")
            ff.stdin.write(page.screenshot(type="png"))
            if i % 120 == 0:
                print(f"frame {i}/{n}", flush=True)
        b.close()
    ff.stdin.close()
    ff.wait()
    print("done", dst)


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "stills":
        stills(sys.argv[2:])
    else:
        video(sys.argv[2] if len(sys.argv) > 2 else str(HERE / "build" / "video-silent.mp4"))
