# CarTV

TV and films on the central screen of a BMW with iDrive 7 (MGU), from **your own sources**:

- **Live TV**: M3U playlists and HLS (`.m3u8`) streams you add from your phone.
- **IPTV**: the live channels of your own Xtream Codes account, by category.
- **Films and series from home**: your own [Jellyfin](https://jellyfin.org) server. The server converts each film
  to H.264 for the car and can burn in the subtitles. CarTV continues from where you stopped, and search
  finds your films, series and episodes next to the channels.
- **Videos from your phone**: send an MP4 or MOV over the car's Wi-Fi hotspot, then play it in the car.

CarTV ships with **no channels and no sources**. You add only what you have the right to watch. Encrypted (DRM)
streams do not play: no Netflix, Disney+ or similar.

> **Experimental and unofficial.** CarTV is not affiliated with BMW, Jellyfin or any broadcaster. Use it at your own
> risk and drive safely. By default the picture shows only while the car is parked; while driving, the sound goes
> on through the car's media player.

## How it works

The app runs in the iDrive app runtime (installed through the [MGU Store](https://github.com/robertnisipeanu/mgu-store)).
A service on the head unit (`av-cartv-d`) fetches the streams. The car's own media player plays the sound, and
`ytdec` decodes the H.264 picture on the head unit's GPU into the renderer's video layer.

## Requirements

- A BMW with iDrive 7 (MGU, `ID7`) and the MGU Store installed.
- The car online through the Store's uplink (`mgu-uplink`): live TV, Jellyfin and IPTV come over the internet.
- The Store installs these as requirements. Keep the sources they come from in the Store:
  - from the Store's own source: `mgu-render` 0.6.11 or newer, `mgu-deploy` 0.7.0 and `mgu-python` 1.0.2;
  - from the Store's default `cauliflowermossgrape/idrive7-apps` source: `mgu-inputgate` 1.0.0.

## Install

1. In the MGU Store, add the source

   ```
   adivro-hub/cartv
   ```

2. When the Store asks what to follow, pick **Releases**.
3. Install CarTV. The Store installs its service (`av-cartv-d`) and `jap-node22` with it.

## Adding your sources

In CarTV, open the menu and choose **Phone remote**, then scan the code with a phone on the car's Wi-Fi hotspot.
The page that opens on the phone has four parts:

- **Add a source**: paste the address of a stream (`.m3u8`) or of an M3U playlist. A name may go before the
  address (`My channel https://...`). The streams show on the TV page under *My sources*. To empty the list,
  send `delete sources`.
- **Jellyfin server**: type the server's address, a user and its password. The car keeps only the server's key,
  never the password. Your films and series show under *Home*. Outside your home network the server must be
  reachable from the internet, for example through Tailscale Funnel or a reverse proxy with HTTPS.
- **Xtream Codes IPTV account**: the provider's server address, your user and password. The live channels show
  under *IPTV*, one tile per category; search finds them by name too. The provider's API needs the password in
  every request, so the car keeps it (readable only by the service). Video on demand is not supported yet.
- **A video from this phone**: MP4 or MOV with H.264 video and AAC sound.

**No Wi-Fi hotspot?** On many cars the hotspot needs a BMW data plan. The menu also has **Add M3U or stream
(keyboard)**, **Connect Jellyfin (keyboard)** and **Connect IPTV (keyboard)**: the same, typed with the iDrive's
keyboard, one field after another, while parked. A server typed without `http://` gets it. Videos from a phone need
the hotspot.

## Known limits

- The picture must be H.264, up to 720p. Jellyfin converts films to H.264 on the server, so a server with a GPU
  (NVENC, Quick Sync) helps. Live streams in other formats (HEVC) do not play.
- No DRM: encrypted streams do not play.
- The service runs as root. Its control socket is open only to the CarTV app's own user (see
  `native/av-cartv-d/README.md`, "Security notes").

## Layout

| Path | |
|---|---|
| `apps/av_cartv` | the app (Node 8, the iDrive's own app runtime) |
| `kit/` | the idrive7-apps app kit, as RideTube trimmed it |
| `native/av-cartv-d` | the service on the car: live channels (`tvfetch.py`, `live.js`), Xtream Codes (`apxt.py`), Jellyfin (`apjf.py`, `apfetch.py`), phone uploads (`apimport.py`), the phone page (`remote.js`) |
| `native/ytdec` | the H.264 decoder that draws into the renderer's video layer |
| `native/mgu-render-id7-touch` | Full-width touch, the optional Store tool that gives apps the screen's left edge |
| `tools/release.py` | lays out the Store catalog (`catalog.json` and its assets) |
| `tools/preview.js` | the app's pages as PNG files on a PC, with made-up channels and films (`python kit/tools/build.py av_cartv`, then `node tools/preview.js`) |

## Credits

CarTV is a fork of [RideTube](https://github.com/JustAnotherPU/ridetube) by JustAnotherPU and its contributors.
Its player, decoder, service and app kit come from there.

## License

GPL-3.0-or-later ([LICENSE](LICENSE)). RideTube: Copyright (c) 2026 JustAnotherPU. Parts come from others under
their own licences (the app kit: MIT; parts of `native/ytdec`: GPL-3.0-or-later): see
[THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
