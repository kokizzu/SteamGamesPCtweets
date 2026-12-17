.PHONY: help verify-firefox-extension

help:
	@printf '%s\n' 'Firefox extension targets:' '  verify-firefox-extension  Check manifest, JavaScript, and X collector regression'

# Firefox extension
verify-firefox-extension:
	@bash ./scripts/verify-firefox-extension.sh
