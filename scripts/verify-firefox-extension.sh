#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

extension_dir="firefox-extension"
test -f "$extension_dir/manifest.json"
test -f "$extension_dir/popup.html"
test -f "$extension_dir/popup.js"
test -f "$extension_dir/popup.css"
test -f "$extension_dir/x-collector.js"
test -f "$extension_dir/steam-core.js"
test -f "$extension_dir/background.js"
test -f "scripts/check-x-collector-regression.cjs"
test -f "scripts/check-steam-history-regression.cjs"

jq -e '
  .manifest_version == 3
  and (.icons["48"] == "icon.svg")
  and (.icons["96"] == "icon.svg")
  and (.action.default_icon["16"] == "icon.svg")
  and (.action.default_icon["32"] == "icon.svg")
  and (.permissions | index("storage") != null)
  and (.permissions | index("scripting") != null)
  and (.optional_host_permissions | index("https://x.com/*") != null)
  and (.optional_host_permissions | index("https://store.steampowered.com/*") != null)
  and (.background.scripts | index("steam-core.js") != null)
  and (.background.scripts | index("background.js") != null)
  and (.action.default_popup == null)
  and .options_ui.page == "popup.html" and .options_ui.open_in_tab
' "$extension_dir/manifest.json" >/dev/null
test -s "$extension_dir/icon.svg"
grep -q 'src="icon.svg"' "$extension_dir/popup.html"

node --check "$extension_dir/popup.js"
node --check "$extension_dir/x-collector.js"
node --check "$extension_dir/steam-core.js"
node --check "$extension_dir/background.js"
node --check "$extension_dir/recovery.js"
node --check scripts/recover-posts.cjs
node scripts/check-recovery.cjs
bash -n scripts/verify-firefox-extension.sh
node scripts/check-x-collector-regression.cjs
node scripts/check-steam-history-regression.cjs

printf '%s\n' 'Firefox extension manifest, JavaScript, and workflow regressions are valid.'
