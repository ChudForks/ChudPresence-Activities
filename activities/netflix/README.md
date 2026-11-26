# Netflix

Activity API V1 package for [Netflix](https://www.netflix.com/), requiring ChudPresence 2.2.0 or newer. Version 2.0.0 replaces the V2 Netflix package (versions 1.x), which could show only artwork it had seen on the pages before playback.

- Shows **Watching Netflix** with the episode title, its series, and the season and episode below them, with the episode's own preview image.
- Shows a movie's title with its release year below it, and the movie's Netflix poster.
- Play/pause state, playback speed and progress are shown with either.
- **Show series posters instead of episode images** (off by default) shows the series poster for episodes instead.
- **Upload posters too long for Discord to Litterbox** (off by default) shows a title's box art during playback even while Netflix's New Episode badges make its address too long for Discord. It uploads only then, once per image (see **Poster upload**).
- Shows "Viewing <title>" with its poster for title pages and the More Info panel. Home, Shows, Movies, New & Popular, My Netflix, Games, language browsing and search show a section name. Search text is never shared.
- Browsing presence appears only while the tab is selected in the foreground browser; playback continues in the background. Browsing shows no elapsed timer, which V1 does not offer.
- During playback, **Status display** works as labeled for episodes: **Netflix** shows Netflix, **Series** the series and **Episode** the episode title. For movies, **Netflix** shows Netflix, and **Series** and **Episode** both show the movie title, never its year.
- **Alternative display** (off by default) puts the title in the heading during playback:
  - Episodes show **Watching <series>**, then the episode title, then the episode's synopsis, which Discord shortens to fit. The season and episode stay below as `S2E4`. Without a synopsis, the second line is left out.
  - Movies show **Watching <movie>**, then the movie title, then its release year, with no season or episode. Without a year, the second line is left out.
  - **Status display**'s **Netflix** choice then shows the series or movie, since the heading names it. **Series** shows the series and **Episode** the episode title, as usual; for movies both show the movie title.
  - Browsing, and playback whose episode cannot be found, keep the usual lines.
- Episodes get **Watch episode** and **View series** buttons, and the series line links to the series page. Movies get **Watch movie**. Browsing links to the current page.

Load `metadata.json`, `activity.js` and `icon.png` together through **Activity Library → Developer → Load local Activity**. Standard ChudPresence controls apply to paused playback, artwork, progress and buttons.

## Title record

Netflix's player page shows no title artwork, and its title overlay disappears a few seconds after the mouse stops. The player loads a signed-in title record for each video instead, and this package requests the same record:

`https://www.netflix.com/nq/website/memberapi/release/metadata?movieid=<video ID>`

The request runs in the Activity's script world on the Netflix page. It is same-origin, so the browser attaches your existing Netflix session, as it does for Netflix's own requests. It is made once per video or title for the page: when playback starts on `/watch/<id>`, or when a title page or More Info panel opens (`/title/<id>`, `?jbv=<id>`). A failed request is retried after 30 seconds. PreMiD's Netflix presence reads the same record.

The package keeps only these fields from the record, in memory for the current page:

- the title
- whether it is a show or a movie
- its title ID
- a movie's release year
- the playing episode's name, season number and episode number
- the playing episode's synopsis, for **Alternative display**, up to 256 characters
- the playing episode's image address: its first still that fits, or else its first thumbnail that fits
- one poster address: the first box art that fits, or else the first key art that fits
- only when no box art fits: the first box-art address that is too long, for the opt-in upload

It drops the series' and other episodes' synopses, a movie's synopsis, ratings and your viewing bookmarks that the record also holds, and stores none of it, apart from the opt-in upload's links. Titles and synopses are not logged. Each playback report carries the playing episode's synopsis in its Alternative display lines; ChudPresence sends it to Discord only while **Alternative display** is on.

- **Episode image**: the episode's still (1920×1080 when observed), or else its thumbnail (350×197), from `occ-*.1.nflxso.net`, if the address is 256 characters or fewer. Discord crops it to a square.
  - With **Show series posters instead of episode images** on, episodes show the poster instead. Either one is used when the other is missing.
  - Movies, title pages and the More Info panel always show the poster.
- **Poster**: the first box-art image (426×607 when observed), from `occ-*.1.nflxso.net`, if its address is 256 characters or fewer. Discord rejects a presence whose image address is too long.
  - While a show has a new episode, Netflix draws **New Episode** and **Watch Now** badges into its box art. The badges lengthen the address: STEEL BALL RUN's were 407 characters.
  - With **Upload posters too long for Discord to Litterbox** on, playback then shows that box art through a Litterbox link (see **Poster upload**).
  - Otherwise, and until that link exists, the title's key art is used: a landscape image without badges, which Discord crops to a square.
  - When neither fits, an episode shows its own image, and otherwise the artwork is the Netflix icon.
- **Release year**: a movie's `year` in the record, shown below its title. Without one, that line reads Netflix.
- **Season and episode**: the season's and episode's numbers in the record, sent as the artwork text `Season 2, Episode 4`, which Discord shows under the series as `S2E4`. Because the numbers come from the record, a season is known even when the player's label omits it. PreMiD, which reads the same record, shows `S2E4` for STEEL BALL RUN's "The Devil's Palm", although Netflix's player labels that episode only `E4`. When Netflix marks a title's episode numbers as hidden, none are shown and the artwork text is the series name.
- **View series** opens the series' own page, `/title/<series ID>`.

## Poster upload

**Upload posters too long for Discord to Litterbox** is off by default. When it is on, the package uploads a box art only when that is the only way to show it:

- **Only when no box art fits.** A box art whose address fits Discord's limit is always used directly, so most titles never upload anything.
- **Only when the poster is shown.** That means movies, and episodes only with **Show series posters instead of episode images** on or when an episode has no image of its own. An episode showing its own image never uploads.
- **Only during playback.** Title pages and the More Info panel never upload. They show the key art, or a link already uploaded during playback.
- **Once per image.** The link is saved in Activity storage and reused for 23 hours across episodes, title pages and reloads; Litterbox deletes the file after 24. One upload runs at a time, and a failed upload is tried again after 10 minutes. The key art is shown until a link exists.

The package downloads that box art from Netflix's image CDN, which allows cross-origin reads, and uploads only the image to [Litterbox](https://litterbox.catbox.moe/), a temporary public file host, with a 24-hour expiry. Neither request sends cookies or the Netflix page address. Litterbox receives the image and ordinary request metadata, such as your IP address. Anyone with the link can view the image until it expires.

Activity storage keeps at most 16 links, each with only its box-art address, the link and when to stop using it. Turning the setting off stops an upload in progress and removes the saved links. Starting with the setting off removes any that remain. The setting cannot see ChudPresence's own artwork control, so turn it off if you hide artwork.

Developer mode logs `Netflix poster upload` with `started`, `done` or `failed`. Titles and links are not logged.

## When the record is unavailable

The request can fail: for example, when signed out, after an endpoint change, or on a network error. Playback then falls back to the player's title overlay, which Netflix shows while the mouse moves over the player. The overlay gives the series or movie title, its `S2:E4` or `E4` label and the episode name, and the package remembers it for that video on the current page. The label is used as shown, and a missing season is never guessed (`Episode 4`). The artwork is then the Netflix icon, and a movie's second line reads Netflix. With neither the record nor the overlay, presence shows **Watching Netflix** with progress. Title pages fall back to the More Info panel's heading.

While a new video's record or player loads, the previous presence stays for up to 2.5 seconds instead of clearing or showing **Watching Netflix** for a moment. After an autoplay, the next episode replaces the previous one directly.

## Switching from the V2 package

Both packages use the ID `netflix`. The V2 package has been removed from the V2 repository, so Discover lists only this one. Installing it replaces an installed V2 Netflix package and keeps its ChudPresence controls and storage. The first run after the switch removes the V2 package's overlay and artwork caches (`titles-v2`, `art-v2` and `art`).

## Page access

V1 is trusted first-party code with DOM access. This package reads:

- the page URL
- the player's `<video>`, which must be the only one on the page
- only when the record is unavailable: the title overlay (the `h4` and its two following spans inside `.watch-video--player-view`, excluding the maturity rating's `advisory-header`) and, on title pages, the More Info panel's heading

It does not read search text, profile names, account details, subtitles or playback source URLs, and it uses no ChudPresence network permission. With the upload setting on, it also requests a too-long box-art image from `occ-*.1.nflxso.net` and sends it to `litterbox.catbox.moe` (see **Poster upload**). Those requests come from its script world, like the title record. Account, login, sign-up, profile management, settings and billing routes are excluded. Other unsupported routes clear presence.

Netflix's browse pages and More Info panel autoplay trailers. Those never count as playback: media is used only on `/watch/<id>` routes with exactly one player.

## Verification and limits

On November 17, 2026, the title record was requested in Brave from a signed-in Netflix page for:

- a five-season series
- one of its episodes: the record listed the requested episode as season 2, episode 4, its `currentEpisode` was the requested ID, and `video.id` was the series
- three movies: each had a year and runtime and no seasons
- an unknown ID: the response was an empty object

The box art came in two sizes, 426×607 and 284×405. Both addresses were 189 characters long and ended in an `?r=` suffix.

The same day, STEEL BALL RUN JoJo's Bizarre Adventure had a new episode:
- its box art carried the New Episode and Watch Now badges, and both box-art addresses were 407 characters long
- its key art came in 1280×720 and 1920×1080, and both key-art addresses were 189 characters long

Version 2.0.0 was then loaded locally and played. Discord showed the episode, series, season and episode, progress and buttons. It showed the box art for JoJo's Bizarre Adventure, but the Netflix icon for STEEL BALL RUN, whose box-art addresses were too long. Version 2.0.1 uses the key art there.

For version 2.2.0, the record was requested again the same day. STEEL BALL RUN's nine episodes each listed one still (1920×1080) and one thumbnail (350×197) in `stills` and `thumbs`. Their addresses were 188 to 211 characters long, all on `occ-*.1.nflxso.net`, while the series' box art still carried the badges. The Irishman's record had `year: 2019` as a number. The series record had no `year` of its own; its seasons did.

For version 2.1.0, Netflix's image CDN answered a box-art request sent with `Origin: https://www.netflix.com` with `access-control-allow-origin: *`. Litterbox's upload endpoint answers with `Access-Control-Allow-Origin: *` and allows `POST`. So the Netflix page can read both responses. No upload was made while checking this, and the upload has been tested only locally.

Local tests check the package's logic and pass its reports through the extension's V1 validator and Discord formatter.

Not yet observed:
- an episode image or a movie's year shown in Discord
- the key art shown in Discord
- an uploaded box art shown in Discord
- Firefox, where same-origin requests from an Activity's script world have not been checked
- live events
- ad breaks
- the end-of-episode autoplay card

The icon is Netflix's public 152×152 app icon, converted to PNG.
