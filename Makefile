.PHONY: help verify-firefox-extension verify-store-pages recover-posts

help:
	@printf '%s\n' '  recover-posts  Recover public X posts from EXPORT_FILE for local Firefox use'
	@printf '%s\n' 'Firefox extension targets:' '  verify-firefox-extension  Check manifest, JavaScript, and collector/Steam workflow regressions'
	@printf '%s\n' '  verify-store-pages  Test free-license controls and saved skips with jsdom'

# Firefox extension
verify-firefox-extension:
	@bash ./scripts/verify-firefox-extension.sh

verify-store-pages:
	@node scripts/check-store-pages.cjs

recover-posts:
	@node scripts/recover-posts.cjs
