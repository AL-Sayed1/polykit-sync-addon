# PolyKit Sync

Keeps your notes, flashcards, tasks, Today page and addons the same on all your computers, through a hidden folder in your own Google Drive. An addon for [PolyKit](https://github.com/AL-Sayed1/polykit) 4.4 or newer.

This is an early version (0.9). It has been tested a lot, but keep a backup: **Settings → Storage & Data** in PolyKit.

## Get it

It is in [PolyKit Previews](https://github.com/AL-Sayed1/polykit-previews), the list of addons that are still early.

1. In PolyKit, press **Addons** at the bottom of the sidebar, then **Repositories** and **Add Repository**.
2. Paste `https://github.com/AL-Sayed1/polykit-previews` and press **Add Repository**.
3. Press **Get** on PolyKit Sync.

## Use it

1. In PolyKit, open **Settings → PolyKit Sync** and press **Connect Google Drive**. Your browser opens, and you sign in to Google there.
2. Do the same on your other computer.
3. If both already have something in them, PolyKit shows what each one has and asks how to start: bring both together, or make this computer like the other. The second way backs this computer up first, and you can go back for 30 days.

After that it syncs by itself. Without internet you go on working, and it catches up later.

## What syncs

| Syncs | Stays on each computer |
| --- | --- |
| Notes and the journal, with pictures and files | Passwords and other saved sign-ins |
| Decks, how well you know each card, and your reviews | PolyKit's own settings, theme and shortcuts |
| Tasks, with dates, steps, reminders and links | PDF highlights and practice exams |
| The Today page and a timetable you typed | Calendars you brought in |
| Addons, if you switch it on: which ones you have, their settings and what they saved | What an addon can fetch again, such as courses and grades from Moodle |

Each kind has a switch, and so has each addon, on each computer.

## When the same thing was made or changed twice

Nothing is dropped without a word.

- **Notes:** edits in different places are put together. If the same line was changed on both, you get both notes.
- **The first time:** a note becomes one with its twin only when it is in the same notebook under the same name, and one of the two says everything the other says. A deck needs the same name, no other course, and a card in common. A task needs the same name and due date, and nothing that says otherwise. Everything else stays as two, and PolyKit shows you a list.
- **Titles and other things that can only be one way:** the other version waits under **Set aside for you** for 30 days.
- **Deleting:** goes to the trash elsewhere. If you changed it there after that, it stays. Deleting very much asks first.

## Your data

Everything goes from your computer to your own Google Drive and back. There is no server of ours in between. The addon asks Google for one permission, its own hidden folder (`drive.appdata`), and can't see your other files. If a school or company runs your Google account, it may be able to see what is in it, the copy included. See PolyKit's [privacy page](https://al-sayed1.github.io/polykit/docs/privacy.html).

**Disconnect** stops one computer. **Delete Copy…** removes the copy from your Drive for good.

## How it works

Each computer writes only its own list of what it has (`head-…`), and content in files that never change (`pack-…`, `file-…`). Lists carry version vectors, so no clock decides what is newer. Two changes to one thing are put together with the version both started from. `lib/engine.js` starts with a longer description.

| Folder | What is in it |
| --- | --- |
| `lib/engine.js` | One round of syncing: what changed here, what is new there, what that comes to |
| `lib/merge.js`, `lib/text.js` | Putting two versions of one thing together |
| `lib/first.js` | The first time two used computers meet |
| `lib/local.js`, `lib/addonData.js` | Reading and writing PolyKit's items, and what addons save |
| `lib/copy.js`, `lib/drive.js`, `lib/oauth.js` | The copy in Google Drive, and signing in |
| `lib/session.js` | When it syncs, and what the person is told |
| `app/` | Its page in Settings, and its help page |

## Work on it

Put a checkout of PolyKit next to this folder, or say where it is with `POLYKIT_DIR`.

```bash
npm test                                   # two and three computers against a stand-in for Google
node test/fuzz.js 1 200                    # 200 random histories of three computers
node ../polykit/ai-skill/skills/polykit-addon/scripts/pkaddon.js pack .
```

A build without `client.json` can't sign in to Google. Google calls the value in it a client secret and [says](https://developers.google.com/identity/protocols/oauth2#installed) that in an installed app it is not treated as one. The release build writes it from the Actions secret `GOOGLE_CLIENT_SECRET` (`build/client.js`); it is not in this repository. The workflow **Build to try** makes such a file without releasing anything.

## License

GPL-3.0-only
