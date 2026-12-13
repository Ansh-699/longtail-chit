#!/usr/bin/env bash
# GitHub's hosted Android SDK does not always add the command-line tools to PATH.
set -euo pipefail
sdkmanager=$(find "$ANDROID_HOME/cmdline-tools" -name sdkmanager -type f | sort -V | tail -1)
test -x "$sdkmanager"
export PATH="$(dirname "$sdkmanager"):$ANDROID_HOME/platform-tools:$PATH"
sudo chown "$USER" /dev/kvm
image="system-images;android-34;google_apis;x86_64"
sdkmanager "emulator" "$image"
echo no | avdmanager create avd -n chit -k "$image" --force
adb start-server
"$ANDROID_HOME/emulator/emulator" -avd chit -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader -camera-back none -camera-front none > "$RUNNER_TEMP/emulator.log" 2>&1 &
trap 'adb emu kill || true' EXIT
timeout 240 bash -c 'until adb shell getprop sys.boot_completed 2>/dev/null | grep -q 1; do sleep 2; done' || { tail -60 "$RUNNER_TEMP/emulator.log"; exit 1; }
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell getprop ro.product.cpu.abilist | grep arm64-v8a
for key in animator_duration_scale window_animation_scale transition_animation_scale; do
  adb shell settings put global "$key" 0
done
adb install -t chit-practice-arm64.apk
python3 chit/scripts/android-e2e.py || { adb logcat -d -s AndroidRuntime:E ReactNativeJS:E; exit 1; }
