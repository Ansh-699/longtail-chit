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
    # A user leaving the activity gives the OS a chance to flush pending writes.
    shell("input", "keyevent", "KEYCODE_HOME")
    time.sleep(1)
    shell("am", "force-stop", PACKAGE)
    shell("am", "start", "-W", "-n", PACKAGE + "/.MainActivity")


def authorize_demo():
    # Scope approval to the disposable Fake Wallet package installed by CI.
    wallet = "com.solana.mobilewalletadapter.fakewallet"
    device(packageName=wallet, resourceId=wallet + ":id/btn_authorize").click(timeout=30)


def enter(field, text):
    field.set_text(text, timeout=5)
    if "mInputShown=true" in shell("dumpsys", "input_method"):
        device.press("back")


def visible(label, tap=False):
    deadline = time.monotonic() + 35
    scan = time.monotonic() + 2
    attempts = 0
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
                if node.get("enabled") == "false":
                    continue
                x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
                shell("input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
            print("PASS", label, flush=True)
            return next(v for v in values if v.startswith(label))
        if time.monotonic() >= scan:
            # Some phones expose only the visible slice of a React Native ScrollView.
            buttons = [n.get("content-desc", "") for n in tree.iter("node")
                       if n.get("package") == PACKAGE and n.get("class") == "android.widget.Button"]
            statuses = [n.get("text", "").split(".")[0][:64] for n in tree.iter("node")
                        if n.get("text", "").startswith(("Unable to save", "Saved practice", "Signature not verified", "Could not", "Saving your bid", "Open a Mobile Wallet"))]
            print("Status", statuses, flush=True)
            print("Looking for", label, "package", device.app_current()["package"], "controls", [re.sub(r"[0-9.,]+", "#", b)[:45] for b in buttons[:10]], flush=True)
            if label == "Signed invitation" and "Verify an invitation" in buttons:
                # Disconnect collapses the signed card. Only open a still-closed verifier.
                device(packageName=PACKAGE, description="Verify an invitation").click_exists(timeout=1)
            elif label == "Place practice bid" and "Start practice" in buttons and not attempts:
                device(description="Start practice").click_exists(timeout=0.3)
            else:
                width, height = device.window_size()
                up = label.startswith(("Round ", "You paid", "Circle complete", "Start practice", "Disconnect")) != bool(attempts % 3 == 2)
                start, end = (0.26, 0.72) if up else (0.72, 0.26)
                device.swipe(width // 2, int(height * start), width // 2, int(height * end), 0.35)
            attempts += 1
            scan = time.monotonic() + 2
        time.sleep(0.5)
    raise RuntimeError("Missing on Android: " + label)


# Keep both the current round and its controls visible in the scroll view.
shell("wm", "size", "1080x2400")
shell("wm", "density", "320")
# Android's shell dump waits for an idle interval longer than the
# countdown's one-second tick. Read the active accessibility tree directly.
device = u2.connect()
device.jsonrpc.setConfigurator({"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0})
restart()
visible("Live rates")
visible("Weekly budget")
budget = device(packageName=PACKAGE, description="Weekly budget")
enter(budget, "1")
visible("Over budget by")
enter(budget, "100000")
visible("Fits today")
visible("Connect Solana wallet", tap=True)
authorize_demo()
visible("Sign proposal", tap=True)
authorize_demo()
visible("Signature verified")
visible("Share proposal")
invitation = visible("chit1.")
assert ".CHIT-5-10-AUCTION." in invitation
visible("Disconnect", tap=True)
visible("Connect Solana wallet")
visible("Verify an invitation", tap=True)
field = device(packageName=PACKAGE, description="Signed invitation")
for code, outcome in [
    (invitation.replace("-10-AUCTION", "-25-AUCTION"), "Invalid or expired proposal"),
    (invitation, "Signature verified"),
]:
    visible("Signed invitation")
    enter(field, code)
    visible("Verify and preview terms", tap=True)
    visible(outcome)
print("PASS signed terms and tamper refusal", flush=True)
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
