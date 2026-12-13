"""Test the installed practice APK on a fresh emulator. Only the test package is touched."""
import re
import subprocess
import time
import xml.etree.ElementTree as ET

import uiautomator2 as u2

PACKAGE = "in.ansht.chit.practice"


def shell(*args):
    return subprocess.check_output(["adb", "shell", *args], timeout=20, text=True)


def restart():
    shell("am", "force-stop", PACKAGE)
    shell("am", "start", "-W", "-n", PACKAGE + "/.MainActivity")


def visible(label, tap=False):
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        try:
            tree = ET.fromstring(device.dump_hierarchy())
        except (subprocess.SubprocessError, ET.ParseError):
            continue
        for node in tree.iter("node"):
            if node.get("package") != PACKAGE:
                continue
            values = [node.get(k, "") for k in ("content-desc", "text")]
            if label == "Live rates" and label not in values:
                continue
            if not any(value.startswith(label) for value in values):
                continue
            if tap:
                x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
                shell("input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
            print("PASS", label, flush=True)
            return
        time.sleep(0.3)
    raise RuntimeError("Missing on Android: " + label)


# Keep both the current round and its controls visible in the scroll view.
shell("wm", "size", "1080x3000")
shell("wm", "density", "320")
# Android's shell dump waits for an idle interval longer than the
# countdown's one-second tick. Read the active accessibility tree directly.
device = u2.connect()
device.jsonrpc.setConfigurator({"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0})
restart()
visible("Live rates")
visible("Start practice", tap=True)
visible("Place practice bid", tap=True)
visible("Your bid is 10%")
restart()
visible("Your bid is 10%")
for n in range(1, 6):
    visible(f"Round {n} of 5")
    visible("Settle round now", tap=True)
visible("You paid 50.00 and received ")
restart()
visible("Circle complete")
visible("Practice again", tap=True)
visible("Round 1 of 5")
