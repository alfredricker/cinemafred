# CinemaFred

A self-hosted movie streaming site for friends and family. Browse a poster catalog,
rate and review movies, and stream them over HLS with adaptive quality, subtitles and
a TV-friendly interface.

![CinemaFred catalog](public/example.png)

> **CinemaFred does not transcode video.** It streams movies that have already been
> converted to HLS and placed on your media server. To add movies you need your own
> HLS conversion script (ffmpeg or similar) that writes the segments and playlists
> into your media directory. See [Adding movies](#adding-movies).

## Features

- **Catalog**: poster grid with genre filters, sorting and search. Each movie has a details page.
- **Ratings and reviews**: users rate out of 10 and write reviews. The `/ratings` page compares ratings across users.
- **Playback**: HLS through [hls.js](https://github.com/video-dev/hls.js), with native HLS on Safari/iOS. Falls back to a plain MP4 when a movie has no HLS version.
- **Quality selection**: automatic adaptive bitrate, or pick a rendition by hand.
- **Subtitles**: upload an `.srt`/`.vtt`, or search and download subtitles from OpenSubtitles. Timing can be shifted in the player.
- **TV mode** (`/tv`): a 10-foot UI for browsing and watching from a TV browser.
- **Accounts**: admin-created users, password resets, and an admin-only view of HLS stats. Guests can browse the catalog but can't watch.
- **Metadata**: TMDB lookup fills in title, year, director, genres, description and poster when you add a movie.

## How it works

```
                 ┌──────────────────────────── Nginx (:8081) ────────────────────────────┐
 Browser / TV ──▶│  /media/*  ── auth_request ─▶ /api/auth/playback ── 204 ─▶ serve file │
 (Cloudflare     │                                                     from MEDIA_ROOT  │
  tunnel)        │  everything else ──────────▶ Next.js (:3000)                         │
                 └───────────────────────────────────────────────────────────────────────┘
                                                      │
                                                      ├── PostgreSQL (Prisma): users, movies, ratings
                                                      └── loopback file server (:8080): posters, .srt → .vtt
```

### The client

The front end is a Next.js App Router app (`src/app`). The catalog, movie pages,
ratings page and TV pages are React components that call the JSON APIs under
`src/app/api`. Two kinds of authentication are involved:

- A **bearer token**, kept by the client, for account, rating, review and admin APIs.
- An **HttpOnly session cookie**, set at login, for playback. Media requests only accept this cookie.

### Streaming and HLS

Each movie row in the database (`prisma/schema.prisma`) stores paths relative to the
media root:

| Field               | Example                         | Purpose                          |
|---------------------|---------------------------------|----------------------------------|
| `r2_hls_path`       | `hls/<movie-id>/playlist.m3u8`  | HLS master playlist              |
| `hls_ready`         | `true`                          | Whether HLS playback is offered  |
| `r2_video_path`     | `movies/<file>.mp4`             | MP4 fallback                     |
| `r2_image_path`     | `images/<file>.jpg`             | Poster (public)                  |
| `r2_subtitles_path` | `subtitles/<file>.srt`          | Optional subtitles               |

(The `r2_` prefix is left over from Cloudflare R2. Files now live on local disk under `MEDIA_ROOT`.)

When you press play:

1. `VideoPlayer` (`src/components/stream/VideoPlayer.tsx`) creates an `HLSManager`.
   It uses hls.js where Media Source Extensions are available and native HLS otherwise.
2. The player requests `/api/hls/<movieId>`. The route checks the session cookie, looks
   up the movie and replies with a `307` redirect to `/media/hls/<movie-id>/playlist.m3u8`.
3. Nginx serves `/media/*` straight from disk. Before it serves **each** playlist,
   segment, MP4 range request or subtitle file, it sends an `auth_request` to
   `/api/auth/playback`. Logged-out users, deactivated accounts and guests get 401/403.
4. hls.js reads the master playlist, chooses a rendition by bandwidth and fetches the
   segments. `HLSManager` handles retries and skips past segments that keep failing.
   The quality selector lists each rendition in the master playlist.
5. If HLS isn't ready or can't start, the player uses `/api/stream/<movieId>`, which
   redirects to the MP4.

Posters under `images/` are the only public media. `.srt` subtitles are converted to
WebVTT on the fly by `/api/movie/[...file]`.

See [docs/playback-protection.md](docs/playback-protection.md) for details on the auth
model, the Nginx configuration and rollout steps.

## Adding movies

You need an **HLS conversion script** that turns a source file into HLS on your media
server. CinemaFred only reads the result. A typical layout under `MEDIA_ROOT`
(default `/data/cinemafred`):

```
/data/cinemafred/
├── hls/
│   └── <movie-id>/
│       ├── playlist.m3u8          # master playlist, one entry per rendition
│       ├── 480p/
│       │   ├── playlist.m3u8
│       │   └── segment_000.ts …
│       └── 1080p/
│           ├── playlist.m3u8
│           └── segment_000.ts …
├── movies/        # optional MP4 fallbacks
├── images/        # posters
└── subtitles/
```

Requirements for the output:

- **Use relative URIs only** in every playlist (`480p/playlist.m3u8`, `segment_000.ts`).
  Absolute URLs bypass the `/media/` auth path and won't play.
- Write a master playlist with `#EXT-X-STREAM-INF` entries for each rendition so
  adaptive switching and the quality menu work.
- H.264/AAC in MPEG-TS or fMP4 segments plays everywhere hls.js and Safari run.

A minimal single-rendition ffmpeg example:

```bash
ID=<movie-id>
OUT=/data/cinemafred/hls/$ID
mkdir -p "$OUT/1080p"
ffmpeg -i input.mkv -c:v libx264 -preset slow -crf 20 -c:a aac -b:a 192k \
  -f hls -hls_time 6 -hls_playlist_type vod \
  -hls_segment_filename "$OUT/1080p/segment_%03d.ts" "$OUT/1080p/playlist.m3u8"
printf '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n1080p/playlist.m3u8\n' \
  > "$OUT/playlist.m3u8"
```

Then register the movie:

- **From the site**: admins can use the create-movie form to upload an MP4, a poster
  and optional subtitles. TMDB can fill in the details. Files are written under
  `MEDIA_ROOT` by `/api/upload/save`.
- **From the CLI**: `npm run add-movie "Title" 1999 "Director" "Drama,Sci-Fi" "Description" "movies/file.mp4" "images/poster.jpg"`

Last, set `r2_hls_path` to `hls/<movie-id>/playlist.m3u8` and `hls_ready` to `true`
for the movie, either from your conversion script or directly in the database.
Movies without HLS still play from the MP4 path.

## Running locally

Requirements: Node.js 20+ and PostgreSQL. A `shell.nix` is included (`nix-shell`).

```bash
npm install
# create .env with the variables below
npm run migrate        # apply Prisma migrations
npm run create-admin
npm run dev            # http://localhost:3000
```

Environment variables:

| Variable                  | Required | Notes                                        |
|---------------------------|----------|----------------------------------------------|
| `DATABASE_URL`            | yes      | PostgreSQL connection string                 |
| `JWT_SECRET`              | yes      | At least 32 characters                       |
| `MEDIA_ROOT`              | no       | Upload destination, default `/data/cinemafred` |
| `TMDB_API_KEY`            | no       | Metadata and poster lookup                   |
| `OPENSUBTITLES_API_KEY`, `OPENSUBTITLES_USERNAME`, `OPENSUBTITLES_PASSWORD` | no | Subtitle search |

`npm run dev` on its own serves the UI and APIs but **not** `/media/`. To play video
you need the Nginx front end described in
[docs/playback-protection.md](docs/playback-protection.md), or another reverse proxy
that serves `MEDIA_ROOT` at `/media/` and authorizes each request with `/api/auth/playback`.

## Scripts

| Command                         | Description                               |
|---------------------------------|-------------------------------------------|
| `npm run dev`                   | Development server                        |
| `npm run build` / `npm start`   | Production build (standalone output)      |
| `npm run migrate`               | Apply Prisma migrations                   |
| `npm run create-admin`          | Create an admin user                      |
| `npm run update-admin-password` | Reset an admin password                   |
| `npm run add-movie`             | Add a movie row from the CLI              |
| `npm run delete-movie`          | Remove a movie                            |
| `npm run check-db`              | Check the database connection             |
| `npm run test:playback`         | Playback authorization tests              |

## Tech stack

Next.js 16, React 19, Tailwind CSS, Prisma and PostgreSQL, hls.js, and Nginx for
authenticated media delivery.
