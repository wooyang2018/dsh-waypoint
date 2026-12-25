"""
Draw docs/assets/og-card.png — the GitHub social preview for dsh-waypoint.

The card is deliberately text-first: a dark canvas, the project name and the
one-sentence positioning, plus the real Conversation UI screenshot on the right.
It is 1280×640, the size GitHub recommends for a repository social preview.

Run from the repository root:

    python scripts/release/draw-og.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

WIDTH, HEIGHT = 1280, 640
REPO_ROOT = Path(__file__).resolve().parents[2]
SCREENSHOT = REPO_ROOT / "packages" / "local-plugin" / "screenshots" / "session-terminal.png"
OUT = REPO_ROOT / "docs" / "assets" / "og-card.png"

BACKGROUND_TOP = (11, 18, 32)
BACKGROUND_BOTTOM = (17, 30, 52)
WHITE = (248, 250, 252)
MUTED = (148, 163, 184)
ACCENT = (96, 165, 250)
PILL = (30, 58, 95)


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Pick a readable system font, with a Pillow fallback for bare machines."""
    candidates = [
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Arial.ttf",
    ]
    for candidate in candidates:
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default(size=size)


def gradient() -> Image.Image:
    image = Image.new("RGB", (WIDTH, HEIGHT), BACKGROUND_TOP)
    draw = ImageDraw.Draw(image)
    for y in range(HEIGHT):
        t = y / max(1, HEIGHT - 1)
        color = tuple(round(a + (b - a) * t) for a, b in zip(BACKGROUND_TOP, BACKGROUND_BOTTOM))
        draw.line([(0, y), (WIDTH, y)], fill=color)
    return image


def rounded_screenshot() -> Image.Image:
    shot = Image.open(SCREENSHOT).convert("RGB")
    target_w, target_h = 660, 412
    shot = shot.resize((target_w, target_h), Image.Resampling.LANCZOS)
    mask = Image.new("L", (target_w, target_h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, target_w - 1, target_h - 1], radius=18, fill=255)
    rounded = Image.new("RGBA", (target_w, target_h), (0, 0, 0, 0))
    rounded.paste(shot, (0, 0), mask)
    return rounded


def main() -> None:
    image = gradient().convert("RGBA")
    draw = ImageDraw.Draw(image)

    # Left column: name, positioning, and the install command.
    draw.text((72, 86), "dsh-waypoint", font=font(72, bold=True), fill=WHITE)
    draw.text((74, 184), "SSH remote development for", font=font(34), fill=ACCENT)
    draw.text((74, 228), "DeepSeek Harness (DSH)", font=font(34, bold=True), fill=WHITE)
    draw.text((74, 300), "Remote workspaces, Sessions, terminals,", font=font(23), fill=MUTED)
    draw.text((74, 332), "files and dev servers — in the local", font=font(23), fill=MUTED)
    draw.text((74, 364), "DSH Conversation UI.", font=font(23), fill=MUTED)

    command = "dsh-waypoint@2.2.3"
    command_font = font(22, bold=True)
    command_width = draw.textlength(command, font=command_font)
    draw.rounded_rectangle([72, 448, 72 + command_width + 44, 500], radius=14, fill=PILL)
    draw.text((94, 460), command, font=command_font, fill=WHITE)
    draw.text((74, 530), "github.com/wooyang2018/dsh-waypoint", font=font(21), fill=MUTED)

    # Right column: the real product screenshot, with a soft shadow and border.
    shot = rounded_screenshot()
    shot_x, shot_y = 548, 114
    shadow = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        [shot_x + 8, shot_y + 14, shot_x + shot.width + 8, shot_y + shot.height + 14],
        radius=22,
        fill=(0, 0, 0, 150),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(18))
    image = Image.alpha_composite(image, shadow)
    image.alpha_composite(shot, (shot_x, shot_y))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(
        [shot_x, shot_y, shot_x + shot.width - 1, shot_y + shot.height - 1],
        radius=18,
        outline=(71, 85, 105, 255),
        width=2,
    )

    OUT.parent.mkdir(parents=True, exist_ok=True)
    image.convert("RGB").save(OUT, "PNG", optimize=True)
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes, {WIDTH}x{HEIGHT})")


if __name__ == "__main__":
    main()
