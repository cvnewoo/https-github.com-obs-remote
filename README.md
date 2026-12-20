# OBS Remote

Let your moderators control your OBS from their browser with a 6-character code.
The dashboard is laid out like OBS: a live view of the canvas with Scenes, Sources,
Audio Mixer, Scene Transitions and Controls docks underneath. Moderators can:

- drag, resize and line up sources right on the picture (it snaps to the edges and centre, like OBS)
- add new sources, add existing ones to other scenes, and change their properties and filters
- add, rename and delete scenes, and reorder, hide, lock or remove sources
- use **Studio Mode**: set up the next scene in the Preview, then press **Transition** to send it live
- mute and adjust audio with live meters, pick the transition and its length
- start or stop streaming, recording (with pause), the replay buffer and the virtual camera
- add pictures, videos and sounds **from their own computer**: pick them, or drop them on the picture
- turn the camera on or off, and switch camera, microphone or speaker
- add and tune filters (green screen, colour, crop, noise suppression…) on sources and scenes
- balance, sync, monitoring and tracks for each sound, and play, pause and skip for videos
- flip, rotate, crop, blend, copy and group sources; copy scenes; give a scene its own transition
- change OBS settings: profile, scene collection, resolution, frame rate, bitrate, recording format and folder, audio devices
- run any OBS hotkey action, open projectors on the streamer's screen, and save screenshots

You approve every person, and you choose what each one may do.

```
 Your PC                               Internet                     Moderator
┌──────────┐   ┌───────────────────┐        ┌─────────────┐        ┌──────────┐
│   OBS    │◄──│ OBS Remote        │───────►│   Relay     │◄───────│ Browser  │
│ (4455)   │   │ streamer app      │  out-  │  (website)  │        │ dashboard│
└──────────┘   │ localhost:4460    │  going └─────────────┘        └──────────┘
               └───────────────────┘
```

The streamer app only makes **outgoing** connections, so you don't need to open
any ports on your router. OBS's WebSocket port stays private to your PC.

## The three parts

| Part | Where it runs | What it does |
|---|---|---|
| `relay/` | Online, once, for everyone (e.g. Render) | Pairs codes, forwards messages, serves the moderator website |
| `host/` | On the streamer's PC, next to OBS | Talks to OBS, shows your code, lets you approve or remove moderators |
| `relay/public/` | In the moderator's browser | The control dashboard |

## Roles

| Role | Can do |
|---|---|
| **View only** | Watch the live view, scenes, and audio meters |
| **Scenes only** | All of the above, plus switch scenes and press Transition |
| **Full control** | Everything: editing scenes and sources, audio, transitions, stream, recording, virtual camera |

You choose the role when you let someone in, and you can change it or remove them at any time.
The streamer app checks every command, so a moderator can't get past their role even with a modified browser.

---

## Try it on one PC first (5 minutes, no OBS needed)

1. Install **Node.js LTS** from https://nodejs.org.
2. In this folder, run `npm install`.
3. Open three terminals in this folder:
   ```
   npm run relay        # the website, on http://localhost:8080
   npm run mock-obs     # a pretend OBS, so you don't touch your real one
   npm run host         # the streamer app; opens http://localhost:4460
   ```
   (`npm run mock-obs` uses port 4455, the same one as real OBS, so close OBS first,
   or skip this step and use your real OBS as described below.)
4. Open http://localhost:8080, enter the code shown on the streamer page, and click Join.
5. On the streamer page, click **Full control** to let yourself in.

Run `npm test` to check that everything works (over 100 automatic checks; `npm run test:slow` checks it stays quick on a slow connection, `npm run test:recovery` that everyone gets back in after crashes and dropouts).

## Use it with your real OBS

1. In OBS: **Tools → WebSocket Server Settings**. Tick **Enable WebSocket server**,
   keep **Enable Authentication** on, and click **Show Connect Info** to copy the password.
2. Start the streamer app (double-click **`Start Streamer App.bat`**, or `npm run host`).
3. On the page that opens, go to **Settings**, paste the OBS password, and save.
   "OBS connected" turns green.

## Share your OBS with nothing installed

Once the relay is online, a streamer can skip the streamer app entirely: they open
`https://<your relay>/share`, paste their OBS WebSocket password, and get a code. That
page talks to OBS on their computer straight from the browser, so it must stay open
(in the background is fine) while moderators are connected. The first time, Chrome,
Edge or Brave may ask to allow the site to reach the local network or localhost: click Allow.

## Files from moderators

Someone with Full control can send pictures, videos, sounds, LUTs and text files up to 200 MB.
Programs and other file types are refused. Where a file ends up depends on how you share your OBS:

- **Streamer app:** saved in `OBS Remote files` in your user folder (`filesDir` in the settings file).
- **Share page in Chrome or Edge, after you choose a folder there:** saved in `OBS Remote files` inside
  your OBS recordings folder.
- **Share page otherwise:** pictures are packed into the source itself, so they keep working. Videos and
  sounds (up to 50 MB) play from the relay, which only works until the relay restarts. On Render's free
  plan that includes every time it goes to sleep. A video that loops this way is downloaded over and over,
  which uses up the free plan's bandwidth, so choose a folder if you use videos a lot.

## Put the relay online so moderators anywhere can join

Moderators need to reach the relay over the internet. The easiest free host is Render:

1. Put this folder in a GitHub repository. `.gitignore` already leaves out your
   password and local settings.
2. On https://render.com, choose **New → Blueprint** and pick the repository.
   `render.yaml` sets everything up. Or choose **New → Web Service** with:
   - Build command: `npm install --omit=dev`
   - Start command: `node relay/server.js`
3. When it's live you get an address like `https://obs-remote-xxxx.onrender.com`.
4. In the streamer app's **Settings**, set **Relay address** to that address and save.
5. Click **Copy join link** and send it to your moderator. They open it, type their
   name, and you click to let them in.

Render's free plan sleeps after 15 minutes without visits, so the first connection after a
break can take up to a minute. (The share page pings the relay every 5 minutes so it stays awake while in use.) The streamer app keeps retrying on its own. Any other
Node host also works (Railway, Fly.io, a VPS). The relay reads its port from `PORT`
and needs WebSocket support, which all of these have.

## Security notes

- A code alone isn't enough to get in. You approve every person by name.
- On the Share page, someone you let in can come back without asking for a day, or 30 days with
  **Trust this PC**, so they aren't locked out while you're away. It's tied to their browser, not their
  name. Remove or Forget them, or make a new code, to end it.
- Moderators you let in can reconnect after a dropped connection without asking
  again, until you remove them, click **New code**, or restart the streamer app.
- **New code** disconnects everyone and makes the old code stop working.
- The streamer page at `localhost:4460` only works on your PC. It refuses other
  computers and other websites.
- Your OBS password never leaves your PC.
- Moderators can't see or change your stream key or streaming service.
- The relay limits join attempts to 30 per IP address every 10 minutes.
- Use an `https://` relay address (Render gives you one) so traffic is encrypted.

## Settings file

`host/config.json` is created the first time the streamer app runs:

| Key | Default | Meaning |
|---|---|---|
| `relayUrl` | `ws://localhost:8080` | Relay address (`https://…` works too) |
| `obsUrl` | `ws://127.0.0.1:4455` | OBS WebSocket address |
| `obsPassword` | `""` | OBS WebSocket password |
| `uiPort` | `4460` | Port for the streamer page |
| `previewFps` | `15` | Live view frames per second (1–30) |
| `previewWidth` | `640` | Live view image width in pixels (480–1280; bigger is sharper but uses more upload) |
| `filesDir` | `OBS Remote files` in your user folder | Where files from moderators are saved |
| `openBrowser` | `true` | Open the streamer page on start |

## Known limits

- The live view is a fast series of JPEG snapshots (15 a second by default, up to 30), not
  real video, and it has no sound. At 15 fps and 640 wide it uses about 1.5–2.5 Mbit/s of the
  streamer's upload while anyone is connected (twice that in Studio Mode, which sends the Preview
  too). Turn it down in the streamer page's Settings if your stream needs the upload.
- Sources that only play when live (media files, some browser sources) look black in the
  Studio Mode Preview until they go live. That's what OBS hands out, not a fault.
- Rotated sources can be moved but not resized from the dashboard.
- Some things OBS doesn't allow over its WebSocket, so they can only be done on the streamer's PC:
  changing the order of scenes, making groups, adding new kinds of transitions, undo, mono downmix,
  setting hotkeys, choosing the encoder, and bitrate or recording format in Advanced output mode.
- The Deactivate button is for Windows cameras (Video Capture Device); other systems' cameras don't have one in OBS.
