# SteamGamesPCtweets

A local Firefox extension for collecting original game posts from @SteamGamesPC, checking candidates against the signed-in Steam account, and claiming verified free licenses.

## Temporary Firefox install

1. Run `make verify-firefox-extension` from this repository.
2. In Firefox, open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `firefox-extension/manifest.json`. To update an already loaded copy, click its **Reload** button on that page, then refresh the X tab.
4. Click **SteamGamesPCtweets library helper** to open its full-page dashboard in a Firefox tab.

Firefox temporary add-ons are removed when Firefox closes, so load the manifest again after restarting Firefox.

## Recover missing post bodies

In v0.1.3, Start repairs matching empty records from a local cache before scanning. When the page omits content, Firefox requests the public post ID from X’s embed service at cdn.syndication.twimg.com without cookies. The extension checks the returned ID and author, skips reposts, and reads expanded URLs from the original post. The saved total counts distinct app IDs across all saved posts. The scrolling counter covers the current scan.

To prepare that optional cache from an export, run `make recover-posts EXPORT_FILE=/absolute/path/to/export.json`. This only requests public X posts. The ignored file `firefox-extension/recovered-posts.json` stays on disk separately from Firefox storage. Reload the temporary extension and refresh the X tab after preparing it. Run `make verify-firefox-extension EXPORT_FILE=/absolute/path/to/export.json` to replay Start with that file in a simulation.

## Collect @SteamGamesPC posts

Version 0.1.2 scans standard articles and role-based cards together. It reads visible Steam URLs even when the game name after the app ID is truncated. Conflicting author or timestamp links disqualify a card. After updating, reload the temporary extension and refresh the profile tab before starting.

1. Keep the account’s profile timeline open in the same Firefox window and sign in if needed.
2. Click the toolbar icon and click **Start scan and auto-add**. No starting post ID is needed; the scan begins with the newest posts on the profile.
3. The collector reads visible top-level posts and verifies exact authorship from X's `@SteamGamesPC` author metadata or a canonical `x.com/SteamGamesPC/status/<id>` link; a timestamp element is not required. It extracts Steam app links, excludes other accounts and reposts, and keeps scrolling until X stops loading older posts (eight repeated scans with the same oldest post). With multiple matching tabs, Start uses the most recently accessed profile. Collected posts are deduplicated by status ID. You can stop it any time.
4. Start queues unfinished saved Steam links and adds newly discovered games while scrolling. **Pause** stops scrolling and pauses automatic requests after any in-flight request finishes. Start continues at the current position on the same paused page. A refreshed profile starts from the newest posts. **Resume saved Steam queue** works without scrolling X. Only released games with one verified zero-cost free license can be claimed.
5. Review matching posts in the dashboard and use **Export collected posts** to save a local JSON file.

The supplied Dec 11 status is preloaded with Bomb And Conquer (3026390), Pushlings (4606530), Satu GANG! (5579870), and FAT HOBO: Hobocop Saves Christmas (4250170). App IDs from Steam links in other collected posts can be added from the matching post card. For titles without a Steam link, first click **Use as source** on the post, then search by title and choose the matching Steam result. Claims are restricted to candidates linked to an exact @SteamGamesPC post.

## Check and add Steam games

When Steam explicitly returns no app details and the signed-in game page redirects to the Store homepage, the dashboard counts the listing as unavailable. Resume skips it on future runs. A manual ownership check can refresh it. Other redirects and network failures remain retryable.

The dashboard shows one progress bar for saved games. Failed checks and old skips waiting for a recheck remain in the queue. Run details count requests and errors for this run. The JSON export retains separate historical and current-run fields for compatibility.

The activity panel shows the current request, pacing or timeout countdown, the next game in this batch, last check age and latest error. Steam requests time out after 30 seconds. A timed-out claim waits for library verification. Resume is disabled while a worker is running, even after scrolling finishes. If Firefox unloads the worker, Resume becomes available again.

Version 0.1.6 reads the Store country from HTML-encoded Steam configuration. If the country is absent, ownership checks continue and signed-in Store requests omit the country override. These offers bypass the country cache. The same zero-cost license checks apply. Reload the extension, refresh the X tab and start again to retry a previously stopped queue.

The dashboard and background queue share a five-second minimum interval between Steam Store request starts. This covers session, ownership, app details, title search, claims and verification. Cache hits and X scrolling do not wait for the Steam timer.

The saved-post table counts each Steam app once per post and once overall for the library totals. Expand the game list to filter by title, app ID or result and browse 50 games per page. Hover over a relative time for the exact local timestamp. Checks use the latest recorded result per linked app, including failed attempts. An accepted claim counts as added only after library confirmation. Unlinked candidates are excluded. The JSON export includes this table and the per-game results.

1. Sign in to the Steam Store in this Firefox profile.
2. **Start scan and auto-add** checks ownership and Store details while collecting. Steam status above the table describes the current batch. The table tracks all saved linked apps.
3. The extension marks an item added only after Steam reports it in the account library. A claim Steam accepted but has not yet exposed in the library is marked pending verification.

It skips already-owned apps, unreleased games, non-game app types, and apps without a Steam package that is explicitly marked as a zero-cost free license. It does not click **Play Game**, launch Steam, install or download anything, or send a paid checkout request. Steam’s free-license claim endpoint is an internal Store interface and may change; a rejected or unverified claim is reported rather than retried blindly.

Saved posts supply the queue. Firefox stores the latest 50 check and claim records per app and package. Completed owned and ineligible results have no automatic expiry. The manual check can refresh a result. Accepted or unresolved claims are reconciled with ownership instead of being sent again. Failed claims have a five-minute retry delay. A Steam 429 pauses requests until Retry-After or five minutes if unavailable. Use Resume after that time. Successful country-specific Store metadata is cached for 24 hours and ordinary errors for one hour. Those cache lifetimes do not expire completed progress. The saved account ID guards against resuming on a different account. Clear posts removes the queue sources. Clear local data resets progress.

## Data and permissions

- The extension asks for X and Steam Store site access when those features are first used.
- X post text, IDs, and candidate results stay in Firefox extension storage. The extension sends no telemetry and does not export anything unless you click **Export collected posts**.
- Steam session cookies and the short-lived session ID are used only by Firefox requests to `store.steampowered.com`; they are not stored by the extension.
- **Clear posts** removes collected X posts. **Clear local data** clears posts, candidates, Steam metadata caches, and claim history, then restores the four supplied-post candidates.

## Validation

Run `make verify-firefox-extension` to validate manifest permissions and JavaScript syntax, exercise the no-ID collector through `X_START` with representative timeline posts (including cards with no author or timestamp markup), and simulate automatic Steam claiming, library verification, cache reuse, and history retention. After reloading the temporary add-on, the dashboard shows its extension version so you can confirm Firefox loaded the updated build. Live X and Steam behavior still needs a Firefox run with the signed-in sessions.

## Rechecking older results in 0.1.8

Reload the extension in Firefox and choose **Resume saved Steam queue**. This checks previously ineligible games once with fresh metadata before unfinished games. Owned games keep their progress. Accepted and unresolved claims keep their verification history. Pause and cooldown still apply.

For released free games missing a verified package in the API, the extension checks the signed-in English Store page. It requires a matching free section, a free price and one explicit **Add to Library** action with a single package ID. Play-only games remain skipped. The dashboard counts rechecks, pages inspected and free actions found for the current run.

Run `make verify-dashboard` to test the full tab with 5,150 simulated posts and 2,239 games. Run `make verify-store-pages` with jsdom available to Node via NODE_PATH. Set EXPORT_FILE to replay saved results using simulated Steam responses without changing Firefox data.
