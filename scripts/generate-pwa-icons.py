"""Render the Outlier Agent radar mark as installable PNG icons."""
from pathlib import Path
from PIL import Image, ImageDraw


OUTPUT = Path(__file__).resolve().parents[1] / "public" / "icons"
OUTPUT.mkdir(parents=True, exist_ok=True)


def icon(size: int, maskable: bool = False) -> Image.Image:
    scale = 4
    image = Image.new("RGB", (size * scale, size * scale), "#0c1220")
    draw = ImageDraw.Draw(image)

    def point(x: float, y: float) -> tuple[int, int]:
        return round(x * size * scale / 512), round(y * size * scale / 512)

    def line(points, color, width):
        draw.line([point(x, y) for x, y in points], fill=color, width=round(width * size * scale / 512), joint="curve")

    for radius, width in ((159, 22), (103, 18), (46, 16)):
        x0, y0 = point(256 - radius, 256 - radius)
        x1, y1 = point(256 + radius, 256 + radius)
        draw.ellipse((x0, y0, x1, y1), outline="#1e3a4c", width=round(width * size * scale / 512))
    line([(256, 256), (371, 142)], "#38bdf8", 23)
    line([(183, 331), (238, 276), (277, 303), (347, 213)], "#fbbf24", 24)
    x0, y0 = point(349, 120)
    x1, y1 = point(393, 164)
    draw.ellipse((x0, y0, x1, y1), fill="#10b981")
    return image.resize((size, size), Image.Resampling.LANCZOS)


for pixels, name in ((192, "icon-192.png"), (512, "icon-512.png"), (512, "icon-maskable-512.png")):
    icon(pixels, name.startswith("icon-maskable")).save(OUTPUT / name)
