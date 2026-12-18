.PHONY: help verify-firefox-extension recover-posts

help:
	@printf '%s\n' '  recover-posts  Recover public X posts from EXPORT_FILE for local Firefox use'
	@printf '%s\n' 'Firefox extension targets:' '  verify-firefox-extension  Check manifest, JavaScript, and collector/Steam workflow regressions'

# Firefox extension
verify-firefox-extension:
	@bash ./scripts/verify-firefox-extension.sh

recover-posts:
	@node scripts/recover-posts.cjs
