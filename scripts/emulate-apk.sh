#!/usr/bin/env bash
# GitHub's hosted Android SDK does not always add the command-line tools to PATH.
set -euo pipefail
sdkmanager=$(find "$ANDROID_HOME/cmdline-tools" -name sdkmanager -type f | sort -V | tail -1)
test -x "$sdkmanager"
export PATH="$(dirname "$sdkmanager"):$ANDROID_HOME/platform-tools:$PATH"
# The uploaded APK is self-contained. The native build and emulator
# image together exceed the hosted runner's free disk space.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && -s ${CHIT_APK:-chit-devnet-arm64.apk} ]]; then
  if [[ "$ANDROID_HOME" == /usr/local/lib/android/sdk ]]; then sudo rm -rf -- "$ANDROID_HOME/ndk"; fi
  rm -rf -- chit/mobile/android/app/build chit/mobile/android/app/.cxx chit/mobile/node_modules "$HOME/.gradle/caches"
fi
sudo chown "$USER" /dev/kvm
image="system-images;android-34;google_apis;x86_64"
sdkmanager "emulator" "$image"
# Pin the same AVD directory for the Java manager and native emulator.
export ANDROID_USER_HOME="$RUNNER_TEMP/android"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
echo no | avdmanager create avd -n chit -k "$image" -p "$ANDROID_AVD_HOME/chit.avd" --force
"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fx chit
adb start-server
"$ANDROID_HOME/emulator/emulator" -avd chit -partition-size 2048 -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader -camera-back none -camera-front none > "$RUNNER_TEMP/emulator.log" 2>&1 &
pid=$!
trap 'adb emu kill || true' EXIT
deadline=$((SECONDS + 240))
until adb shell getprop sys.boot_completed 2>/dev/null | grep -q 1; do
  if ! kill -0 "$pid" 2>/dev/null || (( SECONDS >= deadline )); then
    tail -40 "$RUNNER_TEMP/emulator.log"
    exit 1
  fi
  sleep 2
done
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell getprop ro.product.cpu.abilist | grep arm64-v8a
for key in animator_duration_scale window_animation_scale transition_animation_scale; do
  adb shell settings put global "$key" 0
done
# Only the official Solana Mobile Fake Wallet is installed on this disposable AVD.
fake="$RUNNER_TEMP/fakewallet-v1-debug.apk"
curl -fsSL --retry 3 'https://github.com/solana-mobile/mobile-wallet-adapter/releases/download/%40solana-mobile/wallet-standard-mobile%400.7.2/fakewallet-v1-debug.apk' -o "$fake"
echo "fef985bb36a33b1952504b6be3c7c8b16acc61deeed6dcd151f9d72f5685d150  $fake" | sha256sum -c -
adb install -t "$fake"
adb install -t "${CHIT_APK:-chit-devnet-arm64.apk}"
python3 -m pip install --quiet uiautomator2==3.11.1
# Only record this fresh CI emulator and the disposable Fake Wallet. Android stops a recording at three
# minutes, and a table takes about ten, so record 170-second segments one after another and pull each as it ends.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  adb shell wm size 1080x2400
  adb shell wm density 320
  (
    n=0
    while adb shell screenrecord --size 720x1600 --bit-rate 1000000 --time-limit 170 /sdcard/circle.mp4; do
      n=$((n + 1))
      adb pull /sdcard/circle.mp4 "$(printf 'circle-%02d.mp4' "$n")" > /dev/null || true
      [[ -e $RUNNER_TEMP/recorded ]] && break
    done
  ) &
  capture=$!
fi
status=0
python3 chit/scripts/android-e2e.py || status=$?
if [[ -n ${capture:-} ]]; then
  # The loop ends after the segment that this interrupts.
  touch "$RUNNER_TEMP/recorded"
  adb shell pkill -INT -x screenrecord || true
  wait "$capture" || true
fi
if (( status != 0 )); then
  adb logcat -d -s AndroidRuntime:E ReactNativeJS:E ReactNativeJS:W | tail -200
  exit 1
fi
