# SteamGamesPCtweets

A local Go project for finding game claims announced by @SteamGamesPC, comparing them with the user’s Steam library, and adding missing titles.

## Intended workflow

- Start from the supplied post and inspect earlier posts from @SteamGamesPC only.
- Resolve each game to its Steam Store app ID and determine whether the offer grants permanent ownership.
- Compare candidate app IDs with the account’s owned games before adding anything.
- Add only titles that can be claimed at no cost. Do not start a paid purchase without a user-specified spending limit.

## Status

This repository currently contains the initial Go package scaffold. It has no X or Steam account integration configured.
