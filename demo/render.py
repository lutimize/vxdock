"""Draws a recording of `script` as frames for ffmpeg: python render.py OUT TIMING VIDEO

Knows what demo.sh prints: text, colours, newlines, clear. Needs Pillow and ffmpeg."""
import re, subprocess, sys
from PIL import Image, ImageDraw, ImageFont

COLS, ROWS, SIZE, FPS = 104, 30, 28, 20
W, H = 1920, 1080
FONT = ImageFont.truetype("CascadiaMono.ttf", SIZE)
SIGNS = ImageFont.truetype("seguisym.ttf", SIZE - 4)  # for the marks the other lacks
CELL, LINE = FONT.getlength("M"), 34
LEFT, TOP = int((W - CELL * COLS) / 2), (H - LINE * ROWS) // 2
COLOURS = {"0": "#d8dee9", "31": "#e5737f", "32": "#8fca7c", "33": "#ebc06d", "36": "#78b7dc"}

out, timing, video = sys.argv[1:]
data = open(out, "rb").read()
data = data[data.index(b"\n") + 1:] if data.startswith(b"Script started") else data
steps, at = [], 0
for line in open(timing):
    wait, many = line.split()[-2:]
    steps.append((float(wait), data[at:at + int(many)]))
    at += int(many)

screen, row, col, colour = [[]], 0, 0, COLOURS["0"]
def feed(text):
    global screen, row, col, colour
    for part in re.findall(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b[()=>].?|[\r\n\t]|[^\x1b\r\n\t]+", text):
        if part.startswith("\x1b["):
            if part.endswith("m"): colour = COLOURS.get(part[2:-1].split(";")[-1] or "0", colour)
            elif part.endswith("J"): screen, row, col = [[]], 0, 0
        elif part.startswith("\x1b"): continue
        elif part == "\r": col = 0
        elif part == "\n":
            row += 1
            if row == len(screen): screen.append([])
        else:
            for each in (" " * (8 - col % 8) if part == "\t" else part):
                if col == COLS:
                    row, col = row + 1, 0
                    if row == len(screen): screen.append([])
                line = screen[row]
                line.extend([(" ", colour)] * (col + 1 - len(line)))
                line[col] = (each, colour)
                col += 1
    if len(screen) > ROWS:
        row -= len(screen) - ROWS
        screen = screen[-ROWS:]

def draw():
    image = Image.new("RGB", (W, H), "#11151c")
    pen = ImageDraw.Draw(image)
    for y, line in enumerate(screen):
        for x, (each, of) in enumerate(line):
            if each != " ": pen.text((LEFT + x * CELL, TOP + y * LINE), each, font=SIGNS if each in "✔✖ℹ" else FONT, fill=of)
    x, y = LEFT + col * CELL, TOP + row * LINE
    pen.rectangle((x, y + 3, x + CELL - 2, y + LINE - 3), fill="#5b6675")
    return image.tobytes()

ffmpeg = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                           "-c:v", "libx264", "-preset", "veryfast", "-threads", "4", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", video], stdin=subprocess.PIPE)
clock = shown = 0
frame, rest = draw(), b""
for wait, piece in steps:
    clock += wait
    while shown / FPS < clock:
        ffmpeg.stdin.write(frame)
        shown += 1
    rest += piece
    try: text, rest = rest.decode(), b""
    except UnicodeDecodeError: continue
    feed(text)
    frame = draw()
for _ in range(6 * FPS): ffmpeg.stdin.write(frame)
ffmpeg.stdin.close()
print(f"{shown / FPS:.0f} s", ffmpeg.wait())
