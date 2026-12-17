# Updates

purr checks for a new version 10 seconds after it starts and then once a day. When a newer
version exists, a small **Update vX.Y.Z** pill appears in the title bar, left of the theme button.
Click it to see the version, the date and what changed.

## Installing an update

Click **Update now**. purr:

1. downloads the file for your system ("Downloading..."),
2. checks its SHA-256 checksum against the `SHA256SUMS.txt` file of the same release
   ("Verifying..."); a download that does not match is deleted,
3. shows **Restart to update**. Nothing is installed until you click it.

What happens next depends on how you installed purr:

| You installed | What purr does |
| --- | --- |
| **AppImage** (Linux) | Replaces the AppImage you run with the new one and restarts |
| **Installer** `-setup.exe` (Windows) | Runs the new installer silently and starts purr again |
| **macOS app** | Checks that the new app is signed by the same developer, replaces the app and restarts |
| **deb** (Linux) | Cannot update itself: **Download** opens the new `.deb`; install it with your package manager |
| **tar.gz** (Linux), **zip** (Windows) | Cannot update itself: **Download** opens the right file in your browser |

On macOS, purr also shows **Download** instead of **Update now** when the app is not signed with
a developer certificate, or when it runs from the disk image or a read-only folder. Move purr to
**Applications** first.

## Other buttons

- **Skip this version**: hides the pill until an even newer version comes out.
- **Release page**: opens the release on GitHub.
- **Close**: decide later.

## Turning the check off

Turn off **Check for updates automatically** in **Settings > About**. When it is off, purr sends no request at all. **Check
now** in the same place checks right away and shows the result next to the button.

## What the check sends

purr asks only `api.github.com` for the latest release, with a plain program name and nothing
about you. Downloads come only from `github.com`, `objects.githubusercontent.com` and
`release-assets.githubusercontent.com`, over https.

If an update fails, the steps are written to `updates/update.log` in purr's data folder (see
[Troubleshooting](troubleshooting.md#where-are-the-logs)).
