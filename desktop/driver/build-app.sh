#!/bin/sh
# Builds build/agentloft-key-driver.app: the driver packaged as its own app, so Accessibility is granted to it
# alone (never to the terminal or the Claude tab that starts it). Ad-hoc signed: a rebuild changes its signature,
# and macOS then asks for the grant again (remove the old entry first, see desktop/README.md).
set -eu
cd "$(dirname "$0")"
cargo build --release
APP=build/agentloft-key-driver.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp target/release/agentloft-key-driver "$APP/Contents/MacOS/"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.agentloft.key-driver</string>
  <key>CFBundleName</key><string>agentloft-key-driver</string>
  <key>CFBundleExecutable</key><string>agentloft-key-driver</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST
codesign --force --sign - --identifier dev.agentloft.key-driver "$APP"
echo "built $(pwd)/$APP"
