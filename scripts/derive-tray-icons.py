# Derives the stalled app icons from the connected ones and the in-use and
# service-down and lockdown icons from the disconnected one, then the tray SVGs from the app icon SVGs: a
# transparent-background set for macOS/Windows, and a full-color set with a
# circular (rather than square) backdrop for Linux.
# Run after changing an app icon SVG, then run generate-icons.sh and commit
# the regenerated SVGs and PNGs.
import re
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
APP = REPO / "src-tauri/icons/app-icons/svg"
TRAY = REPO / "src-tauri/icons/tray-icons/svg"
TRAY.mkdir(exist_ok=True)
TRAY_LINUX = TRAY / "linux"
TRAY_LINUX.mkdir(exist_ok=True)

# tray name -> app svg source
MAPPING = {
    "tray-icon-disconnected": "app-icon-disconnected",
    "tray-icon-disconnected-low-funds": "app-icon-disconnected-low-funds",
    "tray-icon-disconnected-out-of-funds": "app-icon-disconnected-out-of-funds",
    "tray-icon-connecting-1": "app-icon-connecting-1",
    "tray-icon-connecting-2": "app-icon-connecting-2",
    "tray-icon-connecting-low-funds-1": "app-icon-connecting-low-funds-1",
    "tray-icon-connecting-low-funds-2": "app-icon-connecting-low-funds-2",
    "tray-icon-connecting-out-of-funds-1": "app-icon-connecting-out-of-funds-1",
    "tray-icon-connecting-out-of-funds-2": "app-icon-connecting-out-of-funds-2",
    "tray-icon-connected": "app-icon-connected",
    "tray-icon-connected-low-funds": "app-icon-connected-low-funds",
    "tray-icon-connected-out-of-funds": "app-icon-connected-out-of-funds",
    "tray-icon-connected-stalled": "app-icon-connected-stalled",
    "tray-icon-connected-stalled-low-funds": "app-icon-connected-stalled-low-funds",
    "tray-icon-connected-stalled-out-of-funds": "app-icon-connected-stalled-out-of-funds",
    "tray-icon-in-use": "app-icon-in-use",
    "tray-icon-service-down": "app-icon-service-down",
    "tray-icon-lockdown": "app-icon-lockdown",
}

# The connected badge: one solid green dot, drawn twice (fill + stroke).
CONNECTED_DOT = 'fill="#22D363" stroke="#22D363"/>'
# Stalled turns it into a ring; shape must carry it, macOS template mode renders alpha-only.
STALLED_RING = 'fill="none" stroke="#F97316" stroke-width="6"/>'


def derive_stalled(lines):
    out, ring_drawn = [], False
    for line in lines:
        if not line.strip().endswith(CONNECTED_DOT):
            out.append(line)
        elif not ring_drawn:
            out.append(line.replace(CONNECTED_DOT, STALLED_RING))
            ring_drawn = True
    assert ring_drawn, "connected dot not found"
    return out


for suffix in ("", "-low-funds", "-out-of-funds"):
    lines = (APP / f"app-icon-connected{suffix}.svg").read_text().rstrip("\n").split("\n")
    (APP / f"app-icon-connected-stalled{suffix}.svg").write_text("\n".join(derive_stalled(lines)) + "\n")

# Badges on the disconnected owl differ in shape, not colour (macOS template mode); wallet-pill backdrop so the transforms below treat them as badges, paths because circularize() would round a <rect>.
PILL = '<path d="M190 180C190 187.732 183.732 194 176 194L133.612 194C125.88 194 119.612 187.732 119.612 180L119.612 151C119.612 143.268 125.88 137 133.612 137L176 137C183.732 137 190 143.268 190 151L190 180Z" fill="black"/>'
IN_USE_BADGE = [
    PILL,
    '<path d="M155 152.5A13 13 0 1 1 155 178.5A13 13 0 1 1 155 152.5Z" stroke="white" stroke-width="5" stroke-linecap="round" fill="none"/>',
    '<path d="M145.8 174.7L164.2 156.3" stroke="white" stroke-width="5" stroke-linecap="round" fill="none"/>',
]
SERVICE_DOWN_BADGE = [
    PILL,
    '<path d="M145 155.5L165 175.5M165 155.5L145 175.5" stroke="white" stroke-width="6.5" stroke-linecap="round" fill="none"/>',
]
# Lockdown blocks the internet while disconnected; the shield says the computer is held shut on purpose.
LOCKDOWN_BADGE = [
    PILL,
    '<path d="M155 148.5L169.5 154V165C169.5 174 163 179.5 155 183C147 179.5 140.5 174 140.5 165V154Z" fill="white"/>',
]
lines = (APP / "app-icon-disconnected.svg").read_text().rstrip("\n").split("\n")
(APP / "app-icon-lockdown.svg").write_text("\n".join([*lines[:-1], *LOCKDOWN_BADGE, lines[-1]]) + "\n")
(APP / "app-icon-in-use.svg").write_text("\n".join([*lines[:-1], *IN_USE_BADGE, lines[-1]]) + "\n")
(APP / "app-icon-service-down.svg").write_text("\n".join([*lines[:-1], *SERVICE_DOWN_BADGE, lines[-1]]) + "\n")

# Black-filled backdrop shapes (badge circle / wallet pill) start with M19x;
# the warning triangle's exclamation mark starts with M101.736. On the black
# dock background these read as gaps; on the transparent tray they must become
# cutouts (masks) or macOS template mode would render them as solid blobs.
BACKDROP = re.compile(r'^<path d="M19\d ')
EXCLAMATION = re.compile(r'^<path d="M101\.736 ')


def transform(lines):
    header, body, footer = lines[0], lines[1:-1], lines[-1]
    out = []
    backdrops = []
    exclamation = None
    seen_owl = False

    for line in body:
        s = line.strip()
        if s.startswith("<rect") and not seen_owl:
            continue  # background square
        if BACKDROP.match(s) and s.endswith('fill="black"/>'):
            backdrops.append(s)
            continue
        if EXCLAMATION.match(s) and s.endswith('fill="black"/>'):
            exclamation = s
            continue
        if s.startswith('<path d="M99.6523 '):  # warning triangle
            line = line.replace("/>", ' mask="url(#excl-cut)"/>')
        if not seen_owl and s.startswith("<path"):
            seen_owl = True
            if any(BACKDROP.match(l.strip()) for l in body):
                line = line.replace("/>", ' mask="url(#backdrop-cut)"/>')
        out.append(line)

    defs = []
    if backdrops:
        defs.append(
            '<mask id="backdrop-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="206" height="206">'
            '<rect width="206" height="206" fill="white"/>' + "".join(backdrops) + "</mask>"
        )
    if exclamation:
        defs.append(
            '<mask id="excl-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="206" height="206">'
            '<rect width="206" height="206" fill="white"/>' + exclamation + "</mask>"
        )
    return "\n".join([header, *defs, *out, footer]) + "\n"


# Linux keeps the full-color app icon design (see PR #177: theme-aware
# monochrome icons were invisible on some panels) but the owl's backdrop
# square is turned into a circle inscribed in the canvas, tangent to all
# four edges, so the icon reads as a badge rather than a filled square next
# to flat symbolic tray icons. Every badge (funds dot, wallet pill, warning
# triangle) already draws its own independent black backdrop shape, so
# shrinking the outer square to a circle never clips them.
def circularize(line):
    width = re.search(r'width="([\d.]+)"', line)
    if not width or 'rx="' not in line:
        return line
    radius = float(width.group(1)) / 2
    return re.sub(r'rx="[\d.]+"', f'rx="{radius:g}"', line)


def transform_linux(lines):
    header, body, footer = lines[0], lines[1:-1], lines[-1]
    out = [circularize(line) if line.strip().startswith("<rect") else line for line in body]
    return "\n".join([header, *out, footer]) + "\n"


for tray_name, app_name in MAPPING.items():
    lines = (APP / f"{app_name}.svg").read_text().rstrip("\n").split("\n")
    (TRAY / f"{tray_name}.svg").write_text(transform(lines))
    linux_name = tray_name.removeprefix("tray-icon-")
    (TRAY_LINUX / f"{linux_name}.svg").write_text(transform_linux(lines))
    print(tray_name)
