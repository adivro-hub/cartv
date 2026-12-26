# Changelog

## App 0.3.3 and service 0.3.3

- Jellyfin: the pictures from a server on http or with a port (http://192.168.1.5:8096) too. Only https without a
  port was let through, so such a server showed grey cards.

## App 0.3.2

- TV live and IPTV: the category list at the left scrolls on its own (a finger dragged on it; the knob brings the
  category it is on into view), with a thin bar showing where it is. Before, only the categories that fit were there.

## Service 0.3.2

- Jellyfin uses about half the data: the video at 450 kb/s (360p), 800 kb/s (480p) or 1.6 Mb/s (720p), was 0.8, 1.5
  and 3 Mb/s; the sound at 96 kb/s, was 160; the video's own sound track, never played, at 32 kb/s mono. The whole
  sound of an episode comes sooner too, so a far seek waits less.

## App 0.3.1 and service 0.3.1

- A server typed on the iDrive is taken as meant when the keyboard capitalized its first letter or put a space after a
  dot (Jellyfin and IPTV). A refused typed sign-in says why for longer, also in the menu's info line, and in the log.

## App 0.3.0 and service 0.3.0

- Sources and accounts typed on the iDrive, for a car with no Wi-Fi hotspot: the menu's **Add M3U or stream
  (keyboard)**, **Connect Jellyfin (keyboard)** and **Connect IPTV (keyboard)** open the car's keyboard for each field
  (parked only). The service checks them as it checks the phone page's; a password goes only to the helper, never to a
  log, and five refused sign-ins in ten minutes make the next one wait.

## App 0.2.1 and service 0.2.1

- English: the app follows the car's language by default (Language: Auto; it was Romanian). A car in Romanian shows
  Romanian, any other language English. The service's own words (My sources, the Jellyfin shelves, IPTV's categories,
  "From the phone") are sent in English and shown in the car's language; the last Romanian-only texts in the app are
  translated.
- IPTV looks like TV live: the account's categories in a column at the left, the channels of the one picked as cards
  (asked of the server as you pick it). Channel cards with no broadcaster colour get one by their name, and the
  initials skip a country prefix ("RO: ", "|UK| ").

## App 0.2.0 and service 0.2.0

A new look, away from RideTube's.

- The pages are tabs along the top (TV live, Home, IPTV), with Search and the menu at the right; the icon rail is gone.
- TV live is one page, a guide: the categories in a column at the left (your own sources first), the channels of the one
  picked as cards with the channel's initials, its group and LIVE.
- Home (Jellyfin) shows what to go on with large at the left, with Play and how far you got; the shelves at its right.
- Darker blue-black colours, blue the accent.
- The app needs service 0.2.0 (the TV guide page); update both.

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
