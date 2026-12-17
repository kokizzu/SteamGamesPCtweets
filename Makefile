.PHONY: help verify-firefox-extension

help:
	@printf '%s\n' 'Firefox extension targets:' '  verify-firefox-extension  Check manifest, JavaScript, and collector/Steam workflow regressions'

# Firefox extension
verify-firefox-extension:
	@bash ./scripts/verify-firefox-extension.sh
