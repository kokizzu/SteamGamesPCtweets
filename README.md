# SteamGamesPCtweets

A local Firefox extension for collecting original game posts from @SteamGamesPC, checking candidates against the signed-in Steam account, and claiming verified free licenses.

## Temporary Firefox install

1. Run `make verify-firefox-extension` from this repository.
2. In Firefox, open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `firefox-extension/manifest.json`. To update an already loaded copy, click its **Reload** button on that page, then refresh the X tab.
4. Pin or open **SteamGamesPCtweets library helper** from the Extensions menu.

Firefox temporary add-ons are removed when Firefox closes, so load the manifest again after restarting Firefox.

## Collect @SteamGamesPC posts

1. Open the account’s profile timeline in the active tab and sign in if needed.
2. Open the extension on the @SteamGamesPC profile and click **Start scan and auto-add**. The supplied example status ID `2131354810356297736` is prefilled as the newest boundary; older posts, including the supplied Dec 11 status, remain in scope.
3. The collector reads visible top-level posts, checks the exact account author, extracts the status ID from its timestamp link, and records Steam app links. It saves that post and older original posts; newer posts, other accounts, and reposts are excluded. It stops after the feed stops yielding older posts or after 180 scrolls. You can stop it any time.
4. Once the boundary is reached, the background worker checks the Steam library and automatically claims candidates only when the app is a released game with exactly one Store package explicitly marked as a zero-cost free license. The extension rechecks the library once after Steam accepts any claims.
5. Review matching posts in the popup and use **Export collected posts** to save a local JSON file.

The supplied Dec 11 status is preloaded with Bomb And Conquer (3026390), Pushlings (4606530), Satu GANG! (5579870), and FAT HOBO: Hobocop Saves Christmas (4250170). App IDs from Steam links in other collected posts can be added from the matching post card. For titles without a Steam link, first click **Use as source** on the post, then search by title and choose the matching Steam result. Claims are restricted to candidates linked to an exact @SteamGamesPC post.

## Check and add Steam games

1. Sign in to the Steam Store in this Firefox profile.
2. **Start scan and auto-add** checks ownership and Store details after it finishes collecting. The separate **Check ownership and free licenses** and **Add selected** controls remain available for manual follow-up.
3. The extension marks an item added only after Steam reports it in the account library. A claim Steam accepted but has not yet exposed in the library is marked pending verification.

It skips already-owned apps, unreleased games, non-game app types, and apps without a Steam package that is explicitly marked as a zero-cost free license. It does not click **Play Game**, launch Steam, install or download anything, or send a paid checkout request. Steam’s free-license claim endpoint is an internal Store interface and may change; a rejected or unverified claim is reported rather than retried blindly.

The extension persists a per-app, per-country Store metadata cache in Firefox storage: successful lookups are reused for 24 hours and failed lookups for one hour. The account library is fetched once per workflow, and once more after an accepted claim. A claim attempt is remembered per app/package for 24 hours so reopening the popup or rerunning the scan does not resend it during that interval. **Clear local data** removes these caches and claim records too.

## Data and permissions

- The extension asks for X and Steam Store site access when those features are first used.
- X post text, IDs, and candidate results stay in Firefox extension storage. The extension sends no telemetry and does not export anything unless you click **Export collected posts**.
- Steam session cookies and the short-lived session ID are used only by Firefox requests to `store.steampowered.com`; they are not stored by the extension.
- **Clear posts** removes collected X posts. **Clear local data** clears posts, candidates, Steam metadata caches, and claim history, then restores the four supplied-post candidates.

## Validation

Run `make verify-firefox-extension` to validate manifest permissions and JavaScript syntax, then exercise the collector through its `X_START` message with the supplied example status, representative Steam links, a nested quote, a lookalike account, and a repost. Live X and Steam behavior still needs a Firefox run with the signed-in sessions.
