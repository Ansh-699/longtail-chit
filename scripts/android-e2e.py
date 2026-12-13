"""Test the installed practice APK on a fresh emulator. Only the test package is touched."""
import re
import subprocess
import time
import xml.etree.ElementTree as ET

import uiautomator2 as u2
from uiautomator2.exceptions import RPCError

PACKAGE = "in.ansht.chit.practice"
# Approvals are scoped to the disposable Fake Wallet package installed by CI.
WALLET = "com.solana.mobilewalletadapter.fakewallet"
# These sit above the controls that lead to them.
ABOVE = ("Round ", "You paid", "Circle complete", "Start practice", "Disconnect")
NOTICES = ("Unable to save", "Saved practice", "Signature not verified", "Could not", "Saving your bid", "Open a Mobile Wallet")


def shell(*args):
    return subprocess.check_output(["adb", "shell", *args], timeout=20, text=True)


def restart():
    # A user leaving the activity gives the OS a chance to flush pending writes.
    shell("input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    shell("am", "force-stop", PACKAGE)
    shell("am", "start", "-W", "-n", PACKAGE + "/.MainActivity")


def screen():
    """Every node Android reports, or none while the screen is being redrawn."""
    try:
        return list(ET.fromstring(device.dump_hierarchy()).iter("node"))
    except Exception:  # adb, the automation service and the XML can each fail mid-redraw
        return []


def front():
    try:
        return device.app_current()["package"]
    except Exception:
        return "unknown"


def named(node, label, control=False):
    """The node's full wording when it starts with the label, or with one of several. A control is named by its description."""
    values = [node.get("content-desc", "")] + ([] if control else [node.get("text", "")])
    if label == "Live rates":
        # "Live rates unavailable" is the offline notice.
        return label if label in values else None
    return next((value for value in values if value.startswith(label)), None)


def match(nodes, label, control=False):
    for node in nodes:
        if node.get("package") != PACKAGE or named(node, label, control) is None:
            continue
        if not control or node.get("enabled") != "false":
            return node
    return None


def look(label, control=False):
    """Read the screen once, without scrolling."""
    return match(screen(), label, control)


def box(node):
    return [int(n) for n in re.findall(r"\d+", node.get("bounds"))]


def touch(node):
    x1, y1, x2, y2 = box(node)
    shell("input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))


def keys(nodes):
    """Nodes of a keyboard that is on screen. A hidden keyboard has none."""
    return [n for n in nodes if "inputmethod" in n.get("package", "")]


def close_keyboard(wait=0):
    """Close the keyboard a focused field opens. Left open, it covers the field and the controls below it."""
    deadline = time.monotonic() + wait
    while not keys(screen()):
        if time.monotonic() >= deadline:
            return
        time.sleep(0.5)
    # Back closes a keyboard that is on screen. Sent before it opens, Back would leave the app.
    time.sleep(1)
    print("Closing the keyboard", flush=True)
    device.press("back")
    for _ in range(12):
        if not keys(screen()):
            break
        time.sleep(0.5)
    if front() not in (PACKAGE, "unknown"):
        print("Returning to the app after closing the keyboard", flush=True)
        shell("am", "start", "-n", PACKAGE + "/.MainActivity")
        time.sleep(2)


def swipe(nodes, down):
    """Drag the part of the page that is on screen, clear of any keyboard."""
    spans = [box(n) for n in nodes if n.get("package") == PACKAGE and (n.get("text") or n.get("content-desc"))]
    if not spans:
        return
    top, bottom = min(s[1] for s in spans), max(s[3] for s in spans)
    width, height = device.window_size()
    middle, reach = (top + bottom) // 2, min(int(height * 0.23), (bottom - top) * 2 // 5)
    start, end = (middle + reach, middle - reach) if down else (middle - reach, middle + reach)
    # The emulator takes each step of a drag slowly. Twenty keep a page turn under two seconds.
    device.swipe(width // 2, start, width // 2, end, steps=20)


def seek(label, control=False, wait=45):
    """Scroll until the label is on screen."""
    deadline = time.monotonic() + wait
    scan = time.monotonic() + 1.5
    first = label if isinstance(label, str) else label[0]
    down = not first.startswith(ABOVE)
    still = swiped = None
    while time.monotonic() < deadline:
        nodes = screen()
        node = match(nodes, label, control)
        if node is not None:
            return node
        if time.monotonic() >= scan:
            # Some phones expose only the visible slice of a React Native ScrollView.
            ours = [n for n in nodes if n.get("package") == PACKAGE]
            buttons = [n.get("content-desc", "") + (" (off)" if n.get("enabled") == "false" else "")
                       for n in ours if n.get("class") == "android.widget.Button"]
            notices = [n.get("text", "").split(".")[0][:64] for n in nodes if n.get("text", "").startswith(NOTICES)]
            print("Status", notices, flush=True)
            package = PACKAGE if ours else next((n.get("package") for n in nodes if n.get("package") != "com.android.systemui"), "none")
            print("Looking for", first, "package", package, "controls", [re.sub(r"[0-9.,]+", "#", b)[:45] for b in buttons[:10]], flush=True)
            wording = sorted({re.sub(r"\d", "#", n.get("content-desc", "") + n.get("text", "")) for n in ours} - {""})
            retry = match(nodes, "Retry rates", True) if first == "Live rates" else None
            if retry is not None:
                # One missed refresh leaves the rates off until they are requested again.
                touch(retry)
            elif keys(nodes):
                close_keyboard()
            elif wording and wording == still and not any(named(n, label, control) is not None for n in ours):
                # Scroll a page that has stopped redrawing, unless a disabled control is only waiting.
                # A swipe that changed no wording reached an end of the page.
                if wording == swiped:
                    down = not down
                swiped = wording
                swipe(nodes, down)
            still = wording
            scan = time.monotonic() + 1.5
        time.sleep(0.5)
    raise RuntimeError("Missing on Android: " + first)


def toward(label, down, control=False):
    """Turn the page once toward a label known to be off screen, then find it."""
    nodes = screen()
    if match(nodes, label, control) is None:
        swipe(nodes, down)
    return seek(label, control)


def visible(label, wait=45):
    value = named(seek(label, wait=wait), label)
    print("PASS", label, flush=True)
    return value


def steady(label):
    """An enabled control that stays in place between two readings."""
    first = look(label, True)
    if first is None:
        return None
    time.sleep(0.3)
    again = look(label, True)
    return again if again is not None and again.get("bounds") == first.get("bounds") else None


def tap(label):
    # A scroll that is still settling, or a redraw, moves a control after it is read.
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        seek(label, True, max(2, deadline - time.monotonic()))
        node = steady(label)
        if node is not None:
            return touch(node)
    raise RuntimeError("Never settled on Android: " + label)


def retap(label, arrived):
    """Tap a control, and again while it still waits, until its effect arrives. A tap misses a control that a redraw moves."""
    tap(label)
    for attempt in range(3):
        wait = time.monotonic() + 10
        while time.monotonic() < wait:
            if arrived():
                return True
            time.sleep(0.5)
        node = steady(label)
        if node is None:
            break
        if attempt < 2:
            print("Repeating", label, flush=True)
            touch(node)
    return False


def press(label, then):
    if not retap(label, lambda: look(then) is not None):
        # The control took the tap. What it leads to can be off screen.
        seek(then)
    print("PASS", label, flush=True)


def settle(n):
    """Settle round n. Its heading is a page above the control, so each tap's result is read there before another tap."""
    now, then = f"Round {n} of 5", f"Round {n + 1} of 5" if n < 5 else "Circle complete"
    for _ in range(3):
        toward("Settle round now", True, True)
        tap("Settle round now")
        wait = time.monotonic() + 6
        heading = named(toward((then, now), False), (then, now))
        while not heading.startswith(then) and time.monotonic() < wait:
            time.sleep(0.5)
            heading = named(seek((then, now)), (then, now))
        if heading.startswith(then):
            print("PASS Settle round now", flush=True)
            return
        print("Repeating Settle round now", flush=True)
    raise RuntimeError("No response on Android: Settle round now")


def enter(label, text):
    """Replace a field's text. The keyboard it opens can cover or redraw the field between reading and editing it."""
    field = device(packageName=PACKAGE, description=label)
    edited = False
    for _ in range(4):
        close_keyboard()
        seek(label)
        try:
            field.set_text(text, timeout=5)
        except RPCError:
            print("Field moved", label, "package", front(), "keys", len(keys(screen())), flush=True)
            time.sleep(1)
            continue
        edited = True
        # The emulator takes a few seconds to open the keyboard for a newly focused field.
        close_keyboard(8)
        shown = look(label, True)
        if shown is not None and shown.get("text") == text:
            return
        time.sleep(1)
    if not edited:
        raise RuntimeError("Could not edit on Android: " + label)
    # The checks after each edit decide whether it took effect.
    print("Unconfirmed edit", label, flush=True)


def approve(label):
    """Start a wallet request in the app, then approve it in the Fake Wallet."""
    def request():
        return next((n for n in screen() if n.get("resource-id") == WALLET + ":id/btn_authorize"), None)

    def closed(wait):
        deadline = time.monotonic() + wait
        while request() is not None:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.5)
        return True

    retap(label, lambda: request() is not None)
    print("PASS", label, flush=True)
    deadline = time.monotonic() + 30
    while request() is None:
        if time.monotonic() >= deadline:
            raise RuntimeError("No wallet request on Android: " + label)
        time.sleep(0.5)
    # The wallet draws its screen before the request reaches it. A tap before then does nothing,
    # so wait for the wording to settle and approve until the request closes.
    for _ in range(4):
        last, same, limit = None, 0, time.monotonic() + 10
        while same < 3 and time.monotonic() < limit:
            words = sorted(n.get("text", "") for n in screen() if n.get("package") == WALLET)
            same = same + 1 if words == last else 1
            last = words
            time.sleep(0.5)
        button = request()
        if button is None:
            return
        touch(button)
        if closed(8):
            return
        print("Repeating wallet approval", flush=True)
    raise RuntimeError("The wallet kept its request on Android: " + label)


def report():
    """Describe the screen where a step stopped. Digits and long codes stay out of the log."""
    try:
        nodes = screen()
        board = keys(nodes)
        print("Stopped in", front(), "keyboard", len(board), "keys from", min([box(n)[1] for n in board], default=None),
              "shown" if "mInputShown=true" in shell("dumpsys", "input_method") else "hidden", flush=True)
        for node in nodes:
            words = node.get("content-desc", "") or node.get("text", "")
            if words and node not in board:
                state = " off" * (node.get("enabled") == "false") + " focused" * (node.get("focused") == "true")
                words = re.sub(r"\w{20,}", "~", re.sub(r"\d", "#", " ".join(words.split())))[:70]
                print(" ", node.get("class", "").rsplit(".", 1)[-1], words, node.get("bounds") + state, flush=True)
    except Exception as error:
        print("No screen report", repr(error)[:120], flush=True)


def main():
    restart()
    visible("Live rates", 90)
    visible("Weekly budget")
    enter("Weekly budget", "1")
    visible("Over budget by")
    enter("Weekly budget", "100000")
    visible("Fits today")
    approve("Connect Solana wallet")
    approve("Sign proposal")
    visible("Signature verified")
    visible("Share proposal")
    invitation = visible("chit1.")
    assert ".CHIT-5-10-AUCTION." in invitation
    press("Disconnect", "Connect Solana wallet")
    visible("Connect Solana wallet")
    # Disconnect collapses the signed card, which moves the verifier.
    press("Verify an invitation", "Hide verifier")
    for code, outcome in [
        (invitation.replace("-10-AUCTION", "-25-AUCTION"), "Invalid or expired proposal"),
        (invitation, "Signature verified"),
    ]:
        visible("Signed invitation")
        enter("Signed invitation", code)
        press("Verify and preview terms", outcome)
        visible(outcome)
    print("PASS signed terms and tamper refusal", flush=True)
    press("Start practice", "Round 1 of 5")
    # A round lasts a minute. Its bid, the restart and the first settlement have to fit in it.
    toward("Place practice bid", True, True)
    press("Place practice bid", "Update bid")
    toward("Your bid is 10%", True)
    visible("Your bid is 10%")
    restart()
    for n in range(1, 6):
        visible(f"Round {n} of 5")
        if n == 1:
            toward("Your bid is 10%", True)
            visible("Your bid is 10%")
        settle(n)
    visible("You paid 50.00 and received ")
    restart()
    visible("Circle complete")
    press("Practice again", "Round 1 of 5")
    visible("Round 1 of 5")


# A tall screen at low density shortens the scrolling. A round's heading and controls still span more than one page.
shell("wm", "size", "1080x2400")
shell("wm", "density", "320")
# Android's shell dump waits for an idle interval longer than the
# countdown's one-second tick. Read the active accessibility tree directly.
device = u2.connect()
device.jsonrpc.setConfigurator({"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0})
try:
    main()
except BaseException:
    report()
    raise
