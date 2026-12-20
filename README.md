# Video Editor (local)

Blur, pixelate or black out parts of a video, crop it, trim it, and export it.
Everything runs on your Mac. Nothing is uploaded to the internet.

## Start

Double-click **Start Editor.command**. The editor opens in your browser.

Or in a terminal:

```bash
cd ~/Desktop/video-blur
python3 server.py
```

Close the terminal window or press **Ctrl + C** to stop it.

## How to use

1. **Upload**: drop a video on the page, or click "Choose a video".
2. **Hide an area**: click **+ Hide area** above the video, then drag a box on it.
   - Pick **Blur**, **Pixelate** or **Black box**, and the strength.
   - **From / To**: when the box is active. Play to a moment and click **Now**.
   - Leave "To" empty to keep it until the end.
3. **Move or resize**: in **Select** mode, drag a box, or drag its corner or edge.
   Exact numbers (X, Y, Width, Height) are in the panel on the right.
4. **Crop**: click **Crop** and drag the part you want to keep, or pick a shape (16:9, 9:16, 1:1).
5. **Trim**: set Start and End seconds, or use **Use current time**.
6. **Export video**: wait for the bar, then **Download**. Files are also saved in `exports/`.

Your changes save by themselves. Reopen a video from **My videos** to continue.

## Keyboard

| Key | Does |
|---|---|
| Space | Play / pause |
| Left / Right | Back / forward 1 sec (with Shift: 0.1 sec) |
| B | Draw a hide area |
| C | Draw a crop |
| V or Esc | Select mode |
| Delete | Delete the selected area |

## Coordinates

All numbers are in **original video pixels**, from the top-left corner.
The box under the mouse is shown at the top right of the video (`x, y`).

## Folders

| Folder / file | What it is |
|---|---|
| `videos/` | Uploaded videos and their saved settings |
| `exports/` | Finished videos |
| `server.py` | Local web server |
| `editor.py` | The video processing (OpenCV + ffmpeg) |
| `web/` | The page (HTML, CSS, JavaScript) |

## Needs

Python 3 with OpenCV (`pip3 install opencv-python`), and `ffmpeg` (`brew install ffmpeg`).
