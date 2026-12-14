"""Take the installed devnet APK through a real table on a fresh emulator.

A new Fake Wallet key takes the faucet's test funds, joins the table Chit's devnet service hosts on Solana devnet,
bids against its two bots, is paid out and returns everything to the faucet. Then the planner (a signed message)
and the simulated tutorial. Every transaction the app lists is written to journey.json for scripts/verify-journey.mjs.
Only the test package and the disposable Fake Wallet are touched.
"""
import json
import os
import re
import subprocess
import time
import urllib.request
import xml.etree.ElementTree as ET

import uiautomator2 as u2
from uiautomator2.exceptions import RPCError

PACKAGE = "in.ansht.chit.devnet"
# Approvals are scoped to the disposable Fake Wallet package installed by CI.
WALLET = "com.solana.mobilewalletadapter.fakewallet"
# chitd, read only: the table that is open before the wallet joins, and the bots.
SERVICE = os.environ.get("CHIT_SERVICE_URL", "https://api.ansht.in/chit")
JOURNEY = os.environ.get("CHIT_JOURNEY_FILE", "journey.json")
# These sit above the controls that lead to them.
ABOVE = ("Round 1 of", "Round 2 of", "Round 3 of", "3 rounds", "You paid", "Solana devnet", "Wallet", "Test funds", "Open table",
         "Set up your circle", "Live rates", "Tutorial")
NOTICES = ("Signature not verified", "Could not", "Invalid or expired", "The faucet", "A circle you", "A finished circle",
           "This wallet holds", "Your wallet holds", "The transaction", "That did not", "Connect your wallet", "Tap to dismiss")
# The circle page's first line once the wallet has its seat. The join page says "Per round" before any of these.
SEATED = ("1 of 3 seats", "2 of 3 seats", "3 of 3 seats", "Round ")
# How the app describes a transaction it sent (mobile/core/log.ts `sentLabel`).
SENT = re.compile(r"^Transaction (.+) on (Solana devnet|MagicBlock rollup) (\S+)$")
# The circle's own steps. Chit's devnet service sends them at the table it hosts, so the journey's wallet, a member
# there, must never be offered one: the circle page shows them to the circle's organiser only.
SERVICE_STEPS = ("Draw the order", "Start the circle", "Open round accounts", "Open round", "Settle round", "Finish circle")


def shell(*args):
    return subprocess.check_output(["adb", "shell", *args], timeout=20, text=True)


def restart():
    # A user leaving the activity gives the OS a chance to flush pending writes.
    shell("input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    shell("am", "force-stop", PACKAGE)
    shell("am", "start", "-W", "-n", PACKAGE + "/.MainActivity")


def screen(member=True):
    """Every node Android reports, or none while the screen is being redrawn. A `member` is never shown SERVICE_STEPS."""
    try:
        nodes = list(ET.fromstring(device.dump_hierarchy()).iter("node"))
    except Exception:  # adb, the automation service and the XML can each fail mid-redraw
        return []
    offered = [n.get("content-desc") for n in nodes if n.get("package") == PACKAGE and n.get("content-desc") in SERVICE_STEPS]
    if member and offered:
        raise RuntimeError("A member was offered the service's own step on Android: " + offered[0])
    return nodes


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


def wallet_button(*names):
    """The first of the Fake Wallet's named buttons that is on screen and takes a tap."""
    ids = [WALLET + ":id/" + name for name in names]
    return next((n for n in screen() if n.get("resource-id") in ids and n.get("enabled") != "false"), None)


def approve(label, button="btn_authorize", then=None):
    """Start a wallet request in the app, then approve it in the Fake Wallet.

    A connection or a message takes one tap, on btn_authorize. A transaction takes two: btn_authorize signs it, then
    btn_send_transaction_to_cluster submits it, so pass that as `button`. The app offers a transaction the wallet
    could not submit once more, which brings the request back. So approve whatever the wallet shows until the app is
    in front again with `then` on screen.
    """
    buttons = ("btn_authorize",) if button == "btn_authorize" else ("btn_authorize", button)
    retap(label, lambda: wallet_button(*buttons) is not None)
    print("PASS", label, flush=True)
    deadline = time.monotonic() + 30
    while wallet_button(*buttons) is None:
        if time.monotonic() >= deadline:
            raise RuntimeError("No wallet request on Android: " + label)
        time.sleep(0.5)
    deadline, taps, quiet, hidden = time.monotonic() + 240, 0, 0, 0
    while time.monotonic() < deadline:
        if wallet_button(*buttons) is None:
            # Between its two screens the wallet shows no button and stays in front. The request is over once the app is back.
            ours = front() == PACKAGE
            back = ours and (then is None or look(then) is not None)
            quiet = quiet + 1 if back else 0
            if quiet >= 3:
                return
            # The app keeps its place on the page while the wallet is in front, and the result can be drawn on a part
            # of the page that is off screen (run 49279211480: "Test funds returned" sits at the top, the button that
            # asked for it at the bottom). Turn the page toward it, as someone looking for the result would.
            hidden = hidden + 1 if ours and not back else 0
            if hidden and hidden % 6 == 0:
                swipe(screen(), not then.startswith(ABOVE))
            time.sleep(0.5)
            continue
        quiet = hidden = 0
        # The wallet draws its screen before the request reaches it. A tap before then does nothing,
        # so wait for the wording to settle and approve until this screen closes.
        last, same, limit = None, 0, time.monotonic() + 10
        while same < 3 and time.monotonic() < limit:
            words = sorted(n.get("text", "") for n in screen() if n.get("package") == WALLET)
            same = same + 1 if words == last else 1
            last = words
            time.sleep(0.5)
        node = wallet_button(*buttons)
        if node is None:
            continue
        which = node.get("resource-id")
        touch(node)
        taps += 1
        if taps > 12:
            break
        limit = time.monotonic() + 8
        while time.monotonic() < limit:
            shown = wallet_button(*buttons)
            if shown is None or shown.get("resource-id") != which:
                break
            time.sleep(0.5)
        else:
            print("Repeating wallet approval", flush=True)
    raise RuntimeError("The wallet kept its request on Android: " + label)


def unobscured(label):
    """With the keyboard up, the focused field's bottom edge is above the keyboard's top edge."""
    field = keyboard = None
    for _ in range(3):
        close_keyboard()
        touch(seek(label))
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            nodes = screen()
            board = [box(n) for n in keys(nodes)]
            # The keys themselves, where the keyboard names them. Its window can report a frame taller than what it
            # draws, so without named keys take the innermost part that is at least three rows of keys tall.
            tops = [box(n)[1] for n in keys(nodes) if n.get("content-desc") or n.get("text")]
            tall = [top for _, top, _, bottom in board if bottom - top >= 300]
            node = match(nodes, label)
            if board and node is not None and (tops or tall):
                field, keyboard = box(node)[3], min(tops) if tops else max(tall)
                if field <= keyboard:
                    print("PASS", label, "stays above the keyboard", flush=True)
                    print("Field bottom", field, "keyboard top", keyboard, flush=True)
                    close_keyboard()
                    return
            time.sleep(0.5)
        print("Keyboard check", label, "field bottom", field, "keyboard top", keyboard, flush=True)
    raise RuntimeError(f"Covered by the keyboard on Android: {label} (field bottom {field}, keyboard top {keyboard})")


def signatures(found):
    """Add the transactions listed on screen to `found`, each once. A row's link is described as SENT."""
    for node in screen():
        row = SENT.match(node.get("content-desc", "")) if node.get("package") == PACKAGE else None
        if row and all(row.group(3) != had["signature"] for had in found):
            found.append({"label": row.group(1), "layer": "l1" if row.group(2) == "Solana devnet" else "rollup", "signature": row.group(3)})
    return found


def collect(title, labels, found):
    """Read a list of sent transactions, which ends a page, until it has shown each of `labels`."""
    toward(title, True)
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        nodes = screen()
        signatures(found)
        if all(any(row["label"] == label for row in found) for label in labels):
            print("PASS", title, flush=True)
            return
        if keys(nodes):
            close_keyboard()
        else:
            swipe(nodes, True)
        time.sleep(1.5)
    raise RuntimeError(f"Missing on Android: {title} with {labels}, found {[row['label'] for row in found]}")


def home():
    """Leave a pushed screen for the first tab. Back on a tab would leave the app, so the tab bar is read first."""
    for _ in range(5):
        if look("Settings") is not None:
            return
        close_keyboard()
        if front() not in (PACKAGE, "unknown"):
            shell("am", "start", "-n", PACKAGE + "/.MainActivity")
        else:
            device.press("back")
        time.sleep(2)
    seek("Settings")


def service():
    """chitd's public status: the table that is open, which the journey's record must name for the check on chain."""
    for _ in range(4):
        try:
            with urllib.request.urlopen(SERVICE + "/status", timeout=20) as answer:
                status = json.load(answer)
            if (status.get("host") or {}).get("table"):
                return status
            print("The service names no open table", flush=True)
        except Exception as error:
            print("No service status", repr(error)[:120], flush=True)
        time.sleep(5)
    raise RuntimeError("No open table in the service's status: " + SERVICE)


def report():
    """Describe the screen where a step stopped. Digits and long codes stay out of the log."""
    try:
        nodes = screen(member=False)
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


def table(journey):
    """A real table on Solana devnet, from an empty wallet to an empty wallet."""
    restart()
    visible("Solana devnet", 90)
    approve("Connect wallet", then="Wallet")
    journey["wallet"] = visible("Wallet").removeprefix("Wallet").strip()
    assert re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{32,44}", journey["wallet"]), "The home screen did not give the wallet's address"
    press("Get devnet test funds", "Test funds sent")
    visible("100 test tokens", 120)
    status = service()
    journey["table"], journey["bots"] = status["host"]["table"], status.get("bots", [])
    visible("3 seats · 2-minute rounds · 2 bots", 60)
    press("Join the open table", "Member terms")
    visible("No Seeker check and no repayment record")
    seek("Join and pay", True, 120)
    approve("Join and pay", "btn_send_transaction_to_cluster", SEATED)
    # The two bots take their seats, the order is drawn, the circle moves to the rollup and round 1 opens.
    visible("Round 1 of 3 · Bidding open", 600)
    # The contribution is taken from the prepaid deposit as the round opens. The discount controls follow it.
    seek("10%", True, 180)
    tap("10%")
    visible("10.0%")
    press("Place bid", "Last confirmed bid")
    assert visible("Last confirmed bid").strip() == "Last confirmed bid · 10%"
    # The app reveals the bid by itself in the last 30 seconds of the two-minute round.
    visible("Reveal confirmed", 240)
    tap("Activity")
    print("PASS Activity", flush=True)
    for n in range(1, 4):
        visible(f"Round {n} ·", 420)
    visible("3 rounds · Finished", 600)
    journey["summary"] = visible("You paid", 600).strip()
    collect("Transactions from this phone", ("Join the circle", "Commit the bid", "Reveal the bid"), journey["signatures"])
    home()
    # Off until the payout is on Solana and the app has read that it is.
    seek("Return test funds", True, 180)
    press("Return test funds", "Confirm return of test funds")
    approve("Confirm return of test funds", "btn_send_transaction_to_cluster", "Test funds returned")
    visible("Test funds returned")
    # One line about the funds: the return replaces what the faucet's drip left there.
    assert look("Test funds sent") is None, "The home screen still says test funds were sent after they were returned"
    collect("Sent from this wallet", ("Faucet: devnet SOL and test tokens", "Return test funds"), journey["signatures"])
    restart()
    # The finished circle's card, and the wallet still connected, after a cold start.
    visible("10 USD a round, 3 rounds, Finished", 90)
    visible("Wallet")


def planner():
    """The planner signs a message and sends nothing. The keyboard must not cover the field being typed in."""
    press("Plan a weekly circle", "Set up your circle")
    visible("Signs a message with your wallet. Nothing is sent to Solana.")
    # The planner is not the tutorial: its terms card has no practice code to share or enter.
    assert look("Practice code") is None and look("Share practice code", True) is None, "The planner shows the tutorial's practice code"
    visible("Live rates", 90)
    visible("Weekly budget")
    enter("Weekly budget", "1")
    unobscured("Weekly budget")
    visible("Over budget by")
    enter("Weekly budget", "100000")
    visible("Fits today")
    approve("Sign proposal", then="Signature verified")
    visible("Signature verified")
    visible("Share proposal")
    invitation = visible("chit1.")
    assert ".CHIT-5-10-AUCTION." in invitation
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


def main():
    journey = {"package": PACKAGE, "service": SERVICE, "wallet": None, "table": None, "bots": [], "summary": None, "signatures": []}
    try:
        table(journey)
    finally:
        # Written whatever happened: what the wallet sent before a failure is how the failure is read.
        with open(JOURNEY, "w") as out:
            json.dump(journey, out, indent=2)
            out.write("\n")
    planner()
    home()
    press("How a circle works (simulated tutorial)", "Tutorial · simulated")
    visible("Start practice")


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
