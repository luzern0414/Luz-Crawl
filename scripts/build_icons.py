#!/usr/bin/env python3
"""Render every LuzCrawl icon from the same transparent SVG using PyMuPDF."""
from pathlib import Path
import fitz

ROOT = Path(__file__).resolve().parents[1]


def build():
    source = ROOT / "assets" / "logo.svg"
    with fitz.open(stream=source.read_bytes(), filetype="svg") as document:
        page = document[0]
        for size in (16, 32, 48, 128, 400):
            target = ROOT / "browser-extension" / "icons" / f"icon-{size}.png" if size != 400 else ROOT / "assets" / "icon-400.png"
            page.get_pixmap(matrix=fitz.Matrix(size / page.rect.width, size / page.rect.height), alpha=True).save(target)
    (ROOT / "assets" / "logo.png").write_bytes((ROOT / "assets" / "icon-400.png").read_bytes())
    (ROOT / "browser-extension" / "icons" / "logo.svg").write_bytes(source.read_bytes())


if __name__ == "__main__":
    build()
