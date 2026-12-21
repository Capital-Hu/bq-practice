#!/bin/zsh
# Builds "BQ Practice.app" into dist/ and copies it to ~/Applications.
# The app runs server.js from this folder with the node you build it with,
# so your recordings and stories stay where they are. Rebuild after moving the folder.
set -euo pipefail

ROOT="${0:A:h:h}"
NODE="$(command -v node)"
APP="$ROOT/dist/BQ Practice.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Building the transcriber..."
(cd "$ROOT" && npm run build --silent)

echo "Building the app..."
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -parse-as-library -o "$APP/Contents/MacOS/BQ Practice" "$ROOT/native/app.swift"

echo "Drawing the icon..."
swiftc -O -o "$TMP/icon" "$ROOT/native/icon.swift"
"$TMP/icon" "$TMP/icon.png"
mkdir "$TMP/AppIcon.iconset"
for s in 16 32 128 256 512; do
  sips -z $s $s "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$TMP/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

xml() { print -r -- "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>BQ Practice</string>
  <key>CFBundleDisplayName</key><string>BQ Practice</string>
  <key>CFBundleIdentifier</key><string>io.github.bq-practice</string>
  <key>CFBundleExecutable</key><string>BQ Practice</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$(node -p "require('$ROOT/package.json').version")</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>26.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.education</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>BQ Practice records your spoken answers.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>BQ Practice transcribes your answers on this Mac.</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>BQRepoPath</key><string>$(xml "$ROOT")</string>
  <key>BQNodePath</key><string>$(xml "$NODE")</string>
</dict>
</plist>
EOF

codesign --force --deep --sign - "$APP" 2>/dev/null

mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/BQ Practice.app"
cp -R "$APP" "$HOME/Applications/"
echo "Done: ~/Applications/BQ Practice.app"
