"""
纯 Python 标准库拼接左右并排对比图：
左边：re/screens/{name}.png（Wenku8_Flutter 官方 390x844）
右边：re/shots/{name}.png（wenkuweb 实机 DPR=1 截图）
"""
import importlib.util
import pathlib
import struct
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('pixel_diff', ROOT / 'tools' / 'pixel-diff.py')
pixel_diff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pixel_diff)


def _chunk(ctype: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
    return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', crc)


def encode_png_rgb(width: int, height: int, rgb_bytes: bytearray) -> bytes:
    stride = width * 3
    raw = bytearray((stride + 1) * height)
    for y in range(height):
        raw[y * (stride + 1)] = 0
        raw[y * (stride + 1) + 1 : (y + 1) * (stride + 1)] = rgb_bytes[y * stride : (y + 1) * stride]
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + _chunk(b'IHDR', ihdr) + _chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + _chunk(b'IEND', b'')


def make_pair(name: str):
    w1, h1, px1 = pixel_diff.decode_png_rgba(ROOT / 're' / 'screens' / f'{name}.png')
    w2, h2, px2 = pixel_diff.decode_png_rgba(ROOT / 're' / 'shots' / f'{name}.png')
    gap = 8
    w = w1 + gap + w2
    h = max(h1, h2)
    buf = bytearray([210, 210, 210] * (w * h))

    for y in range(h):
        row_off = y * w * 3
        if y < h1:
            for x in range(w1):
                r, g, b = px1(x, y)
                o = row_off + x * 3
                buf[o] = r
                buf[o + 1] = g
                buf[o + 2] = b
        if y < h2:
            for x in range(w2):
                r, g, b = px2(x, y)
                o = row_off + (w1 + gap + x) * 3
                buf[o] = r
                buf[o + 1] = g
                buf[o + 2] = b

    out_path = ROOT / 're' / 'shots' / f'cmp-{name}.png'
    out_path.write_bytes(encode_png_rgb(w, h, buf))
    print(f'wrote {out_path} ({w}x{h})')


if __name__ == '__main__':
    for n in ('discovery', 'settings', 'reader'):
        make_pair(n)
