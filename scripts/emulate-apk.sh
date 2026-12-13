#!/usr/bin/env bash
# GitHub's hosted Android SDK does not always add the command-line tools to PATH.
set -euo pipefail
sdkmanager=$(find "$ANDROID_HOME/cmdline-tools" -name sdkmanager -type f | sort -V | tail -1)
test -x "$sdkmanager"
export PATH="$(dirname "$sdkmanager"):$ANDROID_HOME/platform-tools:$PATH"
# The uploaded APK is self-contained. The native build and emulator
# image together exceed the hosted runner's free disk space.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && -s chit-practice-arm64.apk ]]; then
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
# A hardware keyboard keeps the on-screen one from covering and moving the controls under test.
sed -i '/^hw\.keyboard *=/d' "$ANDROID_AVD_HOME/chit.avd/config.ini"
echo 'hw.keyboard=yes' >> "$ANDROID_AVD_HOME/chit.avd/config.ini"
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
adb shell settings put secure show_ime_with_hard_keyboard 0
# Only the official Solana Mobile Fake Wallet is installed on this disposable AVD.
fake="$RUNNER_TEMP/fakewallet-v1-debug.apk"
curl -fsSL --retry 3 'https://github.com/solana-mobile/mobile-wallet-adapter/releases/download/%40solana-mobile/wallet-standard-mobile%400.7.2/fakewallet-v1-debug.apk' -o "$fake"
echo "fef985bb36a33b1952504b6be3c7c8b16acc61deeed6dcd151f9d72f5685d150  $fake" | sha256sum -c -
adb install -t "$fake"
adb install -t chit-practice-arm64.apk
python3 -m pip install --quiet uiautomator2==3.11.1
# Only record this fresh CI emulator and the disposable Fake Wallet.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  adb shell wm size 1080x2400
  adb shell wm density 320
  adb shell screenrecord --size 720x1600 --bit-rate 3000000 --time-limit 175 /sdcard/circle.mp4 &
  capture=$!
fi
python3 chit/scripts/android-e2e.py || { adb logcat -d -s AndroidRuntime:E ReactNativeJS:E; exit 1; }
if [[ -n ${capture:-} ]]; then
  adb shell pkill -INT -x screenrecord || true
  wait "$capture" || true
  adb pull /sdcard/circle.mp4 circle.mp4 || true
fi
