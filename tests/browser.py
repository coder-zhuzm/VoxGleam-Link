"""Run against the local default server. Uses simulated devices only."""

from playwright.sync_api import sync_playwright
import os
import wave
import math
import struct
import tempfile
from pathlib import Path

url = os.getenv("TEST_URL", "http://127.0.0.1:8787/")
errors = []
with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROME"),
        args=[
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--allow-loopback-in-peer-connection",
            "--disable-features=WebRtcHideLocalIpsWithMdns",
            "--disable-gpu",
            "--disable-dev-shm-usage",
        ],
    )

    def page(addr=url, width=1380):
        ctx = browser.new_context(
            ignore_https_errors=os.getenv("SELF_SIGNED_TEST") == "1",
            viewport={"width": width, "height": 980},
            permissions=["microphone", "clipboard-read", "clipboard-write"],
            locale="zh-CN",
        )
        p = ctx.new_page()
        p.set_default_timeout(9000)
        p.on("pageerror", lambda e: errors.append(e))
        p.on("console", lambda m: print("console", m.text[:180]) if m.type == "error" else None)
        p.goto(addr)
        assert p.evaluate("document.documentElement.scrollWidth <= innerWidth")
        return p

    def click(p, name):
        p.locator("#" + name).click()

    def expect(p, name, s):
        try:
            p.locator("#" + name).filter(has_text=s).wait_for()
        except Exception:
            print("STATE", p.locator("body").inner_text(), errors)
            raise

    def capture(p, name):
        if os.getenv("SHOTS"):
            p.screenshot(path=os.getenv("SHOTS") + "/" + name + ".png", full_page=True)

    a = page()
    a.wait_for_timeout(600)
    capture(a, "idle")
    click(a, "preflight")
    expect(a, "status", "本机测试")
    a.select_option("#input", "tone")
    expect(a, "localInfo", "测试音")
    click(a, "start")
    if os.getenv("TEST_KEY"):
        a.locator("#field").fill(os.environ["TEST_KEY"])
        click(a, "confirm")
    expect(a, "status", "等待对方")
    click(a, "invite")
    invite = a.evaluate("navigator.clipboard.readText()")
    assert invite.startswith(url + "#")
    b = page(invite, 390)
    capture(b, "phone")
    click(b, "start")
    expect(a, "status", "已连接")
    expect(b, "status", "已连接")
    expect(b, "linkType", "P2P")
    print("PASS browser P2P")
    c = page(invite)
    click(c, "start")
    expect(c, "notice", "已满")
    c.close()
    click(a, "mute")
    expect(b, "remoteInfo", "已静音")
    click(a, "mute")
    click(b, "listen")
    assert b.locator("#remoteAudio").evaluate("(n)=>n.muted")
    click(b, "listen")
    b.select_option("#source", "remote")
    click(b, "recordA")
    click(b, "confirm")
    expect(a, "remoteInfo", "正在录制")
    b.wait_for_timeout(2300)
    click(b, "recordA")
    b.locator("#downloadA:enabled").wait_for()
    with b.expect_download() as dl:
        click(b, "downloadA")
    path = Path(tmp) / "ab.wav"
    dl.value.save_as(path)
    with wave.open(str(path), "rb") as f:
        print("WAV", f.getparams())
        assert f.getnchannels() == 2 and f.getframerate() == 48000 and f.getnframes() > 48000
        raw = f.readframes(f.getnframes())
        samples = struct.unpack("<%dh" % (len(raw) // 2), raw)
        # Separate left/right frequency peaks prove channel separation survived Opus.
        for ch, hz in [(0, 440), (1, 660)]:
            seq = samples[ch::2][-48000:]

            def power(freq):
                a = sum(v * math.cos(2 * math.pi * freq * i / 48000) for i, v in enumerate(seq))
                b = sum(v * math.sin(2 * math.pi * freq * i / 48000) for i, v in enumerate(seq))
                return int(math.hypot(a, b) / len(seq))

            def peak(h):
                return max(power(h + i) for i in range(-2, 3))

            main, other = peak(hz), peak(1100 - hz)
            print("Channel", ch, main, other)
            assert main > 100 and main > 3 * other
    print("PASS remote stereo WAV")
    print("STATS", a.locator(".stats").inner_text())
    b.select_option("#source", "local")
    click(b, "recordB")
    expect(b, "recordB", "停止")
    b.wait_for_timeout(1400)
    click(b, "recordB")
    b.locator("#downloadB:enabled").wait_for()
    click(b, "playAB")
    expect(b, "playAB", "暂停")
    click(b, "slotA")
    assert b.locator("#takeA.active").count() == 1
    capture(a, "active")
    capture(b, "takes")
    click(a, "preflight")
    expect(a, "linkType", "等待连接")
    expect(a, "linkType", "P2P")
    expect(b, "status", "已连接")
    click(b, "leave")
    expect(a, "status", "等待对方")
    click(b, "start")
    expect(a, "status", "已连接")
    click(a, "leave")
    click(b, "leave")
    expired = page(invite)
    click(expired, "start")
    expect(expired, "notice", "失效")
    assert not errors, errors
    print("PASS room limit, mute, monitor, recording notice, A/B, leave + rejoin")
    browser.close()
