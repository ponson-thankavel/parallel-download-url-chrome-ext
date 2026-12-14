# Parallel Downloader (Chrome extension)

Downloads a file from a URL in parallel pieces (HTTP byte ranges), with pause, resume and stop, and joins the pieces into one file.

## Install

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and select this folder.
3. Pin the extension and click its icon to open the downloader tab.

Requires Chrome 122 or later.

## Use

- Paste a URL, optionally set a file name and the number of connections, and click **Start download**.
- Each download has a **Connections − N +** control (1–16). Change it while the download runs or is paused.
- The first time you download from a site, Chrome asks to allow access to that site.
- **Pause** closes the connections but keeps what was received. **Resume** requests only the missing bytes.
- **Stop** cancels the download and deletes the partial file.
- If a piece fails, it is retried up to 5 times with a growing delay. If it still fails, the download shows an error and **Retry** continues from where it stopped.

**Settings** (link at the top right, or right-click the icon → Options):

- **Save location:** Chrome's Downloads folder (optionally a subfolder) or any folder you choose.
- **Default number of connections** per download.
- **Allow downloads from any site:** stops the per-site prompts. Turn it on if a link redirects to a different site, such as a CDN, and the download fails with a network error.

## How it works

1. A `Range: bytes=0-0` request reads the file size and its `ETag` or `Last-Modified` value.
2. The file is split into one byte range per connection. Each range is fetched with `fetch()` and written at its offset in the output file.
   - Adding a connection, or a connection finishing early, splits the largest unfinished range in two, and the free connection takes the second half.
   - Removing a connection closes it. Its range keeps the bytes already received, and another connection finishes it later.
3. Every piece request also sends `If-Range`. If the file changed on the server mid-download, the extension stops with an error instead of joining two different versions of the file.
4. Servers that don't support ranges are downloaded over one connection. Pausing those works, but resuming starts over.

The output file depends on the save location:

- **Downloads folder:** pieces are written to the extension's private storage (OPFS), then handed to Chrome's downloads with `chrome.downloads.download`. The temporary file is deleted afterwards.
- **Chosen folder:** pieces are written straight into the file through the File System Access API. Chrome keeps the data in a hidden `.crswap` file until the download finishes.

## Permissions

| Permission | Why |
| --- | --- |
| `downloads` | Save the finished file into the Downloads folder |
| `storage`, `unlimitedStorage` | Save settings, and hold large temporary files |
| optional host access | Requested per site when you download (or for all sites, if you turn that on in Settings) |

No content scripts, no remote code, and no network requests other than the ones you start.

## Limits

- Downloads run in the downloader tab. Closing the tab cancels them, and Chrome asks you to confirm first. Pause and resume work only while the tab stays open.
- Over HTTP/1.1, Chrome opens at most about 6 connections to one server, so more than 6 connections rarely helps. The extra ones wait their turn.
- Parallel pieces only speed things up when the server limits speed per connection.
- With a chosen folder, closing the tab mid-download leaves an empty file with the target name.
- The extension sends your cookies for the site, but downloads that need special headers or a one-time link may still fail.
