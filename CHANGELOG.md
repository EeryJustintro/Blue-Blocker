# CHANGELOG

```txt
Summary
	1. document grouping follow 'SemVer2.0' protocol
	2. use 'PATCH' as a minimum granularity
	3. use concise descriptions
	4. type: feat \ fix \ update \ perf \ remove \ docs \ chore
	5. version timestamp follow the yyyy.MM.dd format
```

# Unreleased

-   fix: the number fields in the popup were all capped at 10; only the max pages fields have a lower bound now (1), none have an upper one
-   change: the reply and quote limits are now hard limits where 0 means no limit (pages are followed up to "max pages per tweet"). before, 0 meant the first page only
-   feat: dynamic fetching (on by default): paging a thread stops once a page has 3 or fewer replies by blue accounts (adjustable), since x.com lists them first
-   feat: optional page reload every N minutes (0 = never), put off while typing or while fetches are running
-   feat: "fetch queue size" setting for how many fetches may wait in a tab (0 = no limit)
-   feat: "max pages per tweet" settings for replies and for quote tweets (default 4, counting the first page, no upper bound); 1 means never ask for more than the first page
-   feat: much more console logging. every reply/quote fetch says what it is fetching and whose tweet it is ("replies of Name (@handle)'s tweet 123 (quoted by ...)"), why it was queued or skipped, the HTTP result, how many were checked, and whether another page follows; plus per-response queueing summaries, the hourly/daily limit counts, spacing waits and the time until the next queue check
-   fix: the log said "blocked" even when muting
-   feat: tweets the user opens are covered too: if a blue checkmark tweet's thread is opened, its quotes are fetched (when enabled) and more reply pages are requested when the per-tweet reply limit is higher than the page held; the same applies to the tweet it quotes ("also for tweets they quote")
-   feat: a per-tweet limit higher than the first page now follows the cursor for further pages (4 pages at most, each counted against the hourly cap); 0 means the first page only
-   change: "also for tweets they quote" now covers both replies and quote tweets of the quoted tweet
-   feat: limit how many replies are checked per blue checkmark tweet (default 10, 0 = the whole first page); fetched threads no longer check the focal tweet or X's "related tweets"
-   feat: optional (off by default) check of the people who quote a blue checkmark tweet, with its own per-tweet limit; uses x.com's own quotes search, so one search has to be made on x.com first. shares the hourly fetch cap
-   feat: export, import and clear the block queue from the popup (the queue page can't be opened on mobile); clearing asks for a second tap instead of a confirm dialog
-   feat: queue page can export the whole block queue to a json file and clear it (with confirmation); import accepts the exported file and now skips bad entries instead of hanging on them
-   feat: adjustable randomness for the block interval (0-100%, default 30%); each wait is drawn uniformly within the range and never under 1s
-   feat: optional daily limit on blocked/muted accounts (rolling 24h, 0 = no limit); the queue pauses and shows one notice when it is reached
-   feat: optional (off by default) check of replies under blue checkmark tweets, with a separate toggle for quoted tweets; first page only, one fetch per thread, randomized spacing, hourly cap (default 30, 0 = no limit), pauses on HTTP/API errors, never cascades
-   feat: smaller, less intrusive popups with size and opacity sliders; default popup timer lowered to 10s
-   fix: intercept `fetch()` in addition to `XMLHttpRequest` so timeline parsing and auth-header capture survive x.com moving API traffic to fetch (restores queue processing and blocking of new accounts)
-   fix: detect the extension API namespace reliably on Chromium browsers that expose a partial `browser` global (restores popup controls and toolbar badge) (#427)
-   fix: read user name/screen name from `core` and stop throwing on missing relationship flags after x.com schema changes (#416)
-   fix: block advertisers in promoted tweets using the new `promotedMetadata.advertiser_results` shape (#416)
-   fix: read blue/business verification from `verification.{is_blue_verified,verified_type}`, follower counts from `relationship_counts.followers` and affiliate labels from `identity_profile_labels_highlighted_label`; the old top-level/`legacy` fields no longer exist, so nothing was being blocked and the follower-count skip was ignored (#437)
-   fix: accept the snake_case timeline schema (`__typename` instruction/entry types, `entry_id`, `content.content`, `client_event_info`, `promoted_metadata`) alongside the old camelCase one
-   fix: `HomeTimeline` instructions moved from `data.home` to `data.home_timeline`; if a known path is missing, fall back to searching the response for an `instructions` array instead of failing
-   fix: `UserByScreenName` moved to `data.user_result_by_screen_name.result` and the handler no longer crashes reading `user_results`
-   fix: detect quoted tweets via `quoted_tweet_results`
-   feat: check the author of every tweet in a quote chain (quotes of quotes, via `nested_quoted_tweet_results`), not just the first quoted tweet
-   fix: skip stub user objects (id + screen_name only, e.g. `reply_to_user_results`) instead of throwing `Unable to get user name` outside the error handling
-   fix: fill stub user objects back in from a hydrated copy of the same user, seen anywhere in the same response or in an earlier one (bounded in-memory index), so they are judged instead of skipped
-   chore: log one summary line per timeline response (hydrated users, partial users resolved/unresolved, key names of unresolved stubs) and print instruction types as a string

# v0.3.4 [2023.07.04]

-   feat: show alert when user is logged out
-   patch: write to history when block fails due to account deletion
-   fix: retry after db failure
-   fix: errors not surfacing during db transactions
-   chore: add typedefs to all messages
-   chore: display variance in popup

# v0.3.3 [2023.07.01]

-   feat: track block history, click blocked number in context menu to access (#63)
-   feat: added safelist control buttons: import, export, clear
-   feat: import block lists into queue via json files (#145)
-   feat: added close button to all popups (#68)
-   feat: auto-safelist unblocked users (#136)
-   update: popups can now be placed in any corner of the screen (#68)
-   fix: skip legacy verified error recovery
-   chore: make toasts slightly slimmer
-   chore: more and better header assignment
-   chore: add entropy to block interval

# v0.3.2 [2023.06.28]

-   fix: chrome prior to version 109
-   fix: stop parsing twitter error responses when sent using status 200
-   fix: stop blocking automated accounts (those clearly labelled as such by twitter)
-   fix: better error handling in blocking logic, wrap legacy verified logic to prevent deadlocks when db doesn't start
-   chore: remove some unneeded debug logs

# v0.3.1 [2023.06.27]

-   feat: overhaul popup menu to have new quickmenu for quick changes and an advanced tab for full options list (#141)
-   remove: management permissions requirement in manifest (#155)
-   chore: update integration logic to send test message instead of using management api
-   feat: block users promoting tweets (#5)

## v0.3.0 [2023.06.26]

-   chore: migrate to create-chrome-ext with typescript
-   chore: also check profile shape to detect nft avatars (#130)
-   feat: use travis brown's verified db to check legacy verifications (#134)
-   feat: integration with soupcan (#139)
-   fix: queue locking and overly fast blocking (#66)
-   fix: critical point logic in queue and counter new generate ref ids per lock
-   fix: ignore error responses from twitter (#142)
-   perf: change user object in queue to be slimmer
