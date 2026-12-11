"""Generates e2e fixture PNGs with PIL (an encoder independent of ours).

base.png    64x48, every alpha value from 0..255 with varied colours,
            including very low alpha, to catch premultiplication loss.
overlay.png 20x20, fully opaque, so the composite over it is exact.
fill.png    16x12 for the paint bucket: white, a black wall at column 7,
            and one near-white (250) pixel at (2,2) to test tolerance.
Raw RGBA bytes are written next to each PNG as the expected values.
"""
import sys
from pathlib import Path
from PIL import Image

output_directory = Path(sys.argv[1])
output_directory.mkdir(parents=True, exist_ok=True)

base = Image.new("RGBA", (64, 48))
for y_position in range(48):
    for x_position in range(64):
        alpha = (y_position * 64 + x_position) % 256
        red = (x_position * 37 + 11) % 256
        green = (y_position * 53 + 7) % 256
        blue = (x_position * y_position * 3) % 256
        # Colour of fully transparent pixels is undefined; store zeros.
        base.putpixel((x_position, y_position), (red, green, blue, alpha) if alpha else (0, 0, 0, 0))
base.save(output_directory / "base.png")
(output_directory / "base.rgba").write_bytes(base.tobytes())

overlay = Image.new("RGBA", (20, 20))
for y_position in range(20):
    for x_position in range(20):
        overlay.putpixel((x_position, y_position), (200, x_position * 12, y_position * 12, 255))
overlay.save(output_directory / "overlay.png")
(output_directory / "overlay.rgba").write_bytes(overlay.tobytes())

fill_fixture = Image.new("RGBA", (16, 12), (255, 255, 255, 255))
for y_position in range(12):
    fill_fixture.putpixel((7, y_position), (0, 0, 0, 255))
fill_fixture.putpixel((2, 2), (250, 250, 250, 255))
fill_fixture.save(output_directory / "fill.png")
(output_directory / "fill.rgba").write_bytes(fill_fixture.tobytes())
