#!/usr/bin/env bash
set -euo pipefail
for size in 16 32 48 96 128; do
  inkscape firefox-extension/icon.svg --export-width="$size" --export-type=png --export-filename=- |
    convert png:- -bordercolor none -border 6 miff:-
done | convert miff:- -background none -gravity center +append \
  \( +clone -background '#101820' -alpha remove \) \
  -background white -alpha remove -append png:-
