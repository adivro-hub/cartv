# Changelog

## App 0.1.1 and service 0.1.1

- Jellyfin: a film or episode with no Romanian subtitles gets the English ones (the plain track before SDH or forced).
- The audio chain test (a developer setting) is gone from Settings.

## App 0.1.0 and service 0.1.0

The first CarTV.

- Live TV from your own sources: M3U playlists and HLS streams added from the phone page. No channels are included.
- IPTV: the live channels of your own Xtream Codes account (server, user and password from the phone page), one tile per
  category, found by search too.
- Films and series from your own Jellyfin server (Home): Continue watching, Next up, Series, Films, Recently added.
  The server converts them to H.264 and burns in Romanian subtitles when the film has them. A film resumed in the middle
  starts there.
- Search finds your channels, your IPTV channels and your Jellyfin films, series and episodes.
- Videos sent from the phone over the car's hotspot (MP4 or MOV, H.264 and AAC).

CarTV is a fork of RideTube (GPL-3.0-or-later); its earlier history is in RideTube's own changelog.
