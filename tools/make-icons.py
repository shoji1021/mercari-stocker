"""メルカリストックのアイコン（icons/icon16〜128.png）を作る。

Python の標準ライブラリだけで動く（追加の道具は要らない）。
使い方: python tools/make-icons.py
形: ティールの角丸の四角に、タブ（上の小さな四角3つ）と一覧の線が2行。URLストック（濃紺）と見分けられる色にする。
"""
import pathlib
import struct
import zlib

NAVY = (0x1E, 0x29, 0x3B)
PAPER = (0xF8, 0xFA, 0xFC)
TEAL = (0x0F, 0x76, 0x6E)
SIZES = (16, 32, 48, 128)
SUPERSAMPLE = 4


def in_round_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    dx = max(x0 + r - x, 0, x - (x1 - r))
    dy = max(y0 + r - y, 0, y - (y1 - r))
    return dx * dx + dy * dy <= r * r


def shape_color(u, v):
    """0〜1 の座標 (u, v) の色。何も無ければ None（透明）。"""
    if not in_round_rect(u, v, 0.0, 0.0, 1.0, 1.0, 0.22):
        return None
    for i, x0 in enumerate((0.18, 0.41, 0.64)):
        if in_round_rect(u, v, x0, 0.20, x0 + 0.18, 0.36, 0.04):
            return PAPER if i == 0 else NAVY
    for cy in (0.53, 0.74):
        if in_round_rect(u, v, 0.18, cy - 0.05, 0.82, cy + 0.05, 0.05):
            return PAPER
    return TEAL


def render(size):
    n = size * SUPERSAMPLE
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG の行の先頭（フィルタなし）
        for px in range(size):
            r = g = b = a = 0
            for sy in range(SUPERSAMPLE):
                for sx in range(SUPERSAMPLE):
                    u = (px * SUPERSAMPLE + sx + 0.5) / n
                    v = (py * SUPERSAMPLE + sy + 0.5) / n
                    c = shape_color(u, v)
                    if c is not None:
                        r += c[0]
                        g += c[1]
                        b += c[2]
                        a += 1
            total = SUPERSAMPLE * SUPERSAMPLE
            if a:
                row += bytes((r // a, g // a, b // a, round(255 * a / total)))
            else:
                row += bytes((0, 0, 0, 0))
        rows.append(bytes(row))
    return b"".join(rows)


def png_bytes(size, raw):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def main():
    out_dir = pathlib.Path(__file__).resolve().parent.parent / "icons"
    out_dir.mkdir(exist_ok=True)
    for size in SIZES:
        path = out_dir / f"icon{size}.png"
        path.write_bytes(png_bytes(size, render(size)))
        print(f"wrote {path.name}")


if __name__ == "__main__":
    main()
