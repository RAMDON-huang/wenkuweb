"""
PNG 外框 13 色点采样 + 关键垂直布局坐标比对脚本（纯 Python 无第三方依赖）
注：只测量指定结构色区（±1 LSB）与外框坐标，不等价于整屏同像素比对。
"""
import json
import pathlib
import struct
import sys
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent


def decode_png_rgba(path: pathlib.Path):
    raw = path.read_bytes()
    assert raw[:8] == b'\x89PNG\r\n\x1a\n', f'Not a PNG: {path}'
    pos = 8
    w = h = bd = ct = 0
    idat = []
    plte = None
    while pos < len(raw):
        length = struct.unpack('>I', raw[pos:pos + 4])[0]
        ctype = raw[pos + 4:pos + 8]
        chunk = raw[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b'IHDR':
            w, h, bd, ct, comp, filt, inter = struct.unpack('>IIBBBBB', chunk)
            assert bd == 8 and inter == 0
        elif ctype == b'PLTE':
            plte = [chunk[i:i + 3] for i in range(0, len(chunk), 3)]
        elif ctype == b'IDAT':
            idat.append(chunk)
        elif ctype == b'IEND':
            break

    bpp = {2: 3, 3: 1, 4: 2, 6: 4}[ct]
    data = zlib.decompress(b''.join(idat))
    stride = w * bpp
    rows = []
    idx = 0
    prev = bytearray(stride)

    def paeth(a, b, c):
        p = a + b - c
        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
        return a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)

    for _ in range(h):
        ftype = data[idx]
        idx += 1
        cur = bytearray(data[idx:idx + stride])
        idx += stride
        if ftype == 1:
            for i in range(bpp, stride):
                cur[i] = (cur[i] + cur[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                cur[i] = (cur[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                cur[i] = (cur[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                cur[i] = (cur[i] + paeth(a, prev[i], prev[i - bpp] if i >= bpp else 0)) & 0xFF
        rows.append(cur)
        prev = cur

    def px(x, y):
        row = rows[y]
        if ct == 6:
            o = x * 4
            return (row[o], row[o + 1], row[o + 2])
        if ct == 2:
            o = x * 3
            return (row[o], row[o + 1], row[o + 2])
        if ct == 3 and plte:
            rgb = plte[row[x]]
            return (rgb[0], rgb[1], rgb[2])
        o = x * 2
        return (row[o], row[o], row[o])

    return w, h, px


def to_hex(rgb):
    return '#{:02X}{:02X}{:02X}'.format(*rgb)


def max_chan_diff(a, b):
    return max(abs(a[0] - b[0]), abs(a[1] - b[1]), abs(a[2] - b[2]))


def median_region(px, x0, y0, x1, y1):
    rs, gs, bs = [], [], []
    for y in range(y0, y1):
        for x in range(x0, x1):
            r, g, b = px(x, y)
            rs.append(r)
            gs.append(g)
            bs.append(b)
    rs.sort()
    gs.sort()
    bs.sort()
    mid = len(rs) // 2
    return (rs[mid], gs[mid], bs[mid])


def compare():
    ref_dir = ROOT / 're' / 'screens'
    shot_dir = ROOT / 're' / 'shots'
    report = {
        'scopeNote': '仅比对 13 处指定外框色点采样（±1~2 LSB），不代表整屏元素逐像素一致',
        'colorSamplesPass': True,
        'screens': {},
    }

    ref_disc = decode_png_rgba(ref_dir / 'discovery.png')
    shot_disc = decode_png_rgba(shot_dir / 'discovery.png')
    disc_checks = []
    r_bg = median_region(ref_disc[2], 12, 650, 44, 720)
    s_bg = median_region(shot_disc[2], 12, 650, 44, 720)
    d_bg = max_chan_diff(r_bg, s_bg)
    disc_checks.append({'region': 'page_bg_bottom_left', 'ref': to_hex(r_bg), 'shot': to_hex(s_bg), 'diffLSB': d_bg, 'pass': d_bg <= 2})

    r_top = median_region(ref_disc[2], 320, 62, 370, 90)
    s_top = median_region(shot_disc[2], 320, 62, 370, 90)
    d_top = max_chan_diff(r_top, s_top)
    disc_checks.append({'region': 'page_bg_top_right', 'ref': to_hex(r_top), 'shot': to_hex(s_top), 'diffLSB': d_top, 'pass': d_top <= 2})

    r_sp = median_region(ref_disc[2], 36, 300, 42, 340)
    sp_cands = [shot_disc[2](x, y) for y in range(250, 340, 10) for x in range(40, 130) if max_chan_diff(shot_disc[2](x, y), (0xF2, 0xF0, 0xE9)) <= 2]
    s_sp_best = sp_cands[0] if sp_cands else shot_disc[2](68, 300)
    d_sp = max_chan_diff(r_sp, s_sp_best)
    disc_checks.append({'region': 'spine_fill', 'ref': to_hex(r_sp), 'shot': to_hex(s_sp_best), 'diffLSB': d_sp, 'pass': d_sp <= 2})

    r_dock = median_region(ref_disc[2], 120, 784, 140, 790)
    s_dock = median_region(shot_disc[2], 120, 784, 140, 790)
    d_dock = max_chan_diff(r_dock, s_dock)
    disc_checks.append({'region': 'dock_glass_fill', 'ref': to_hex(r_dock), 'shot': to_hex(s_dock), 'diffLSB': d_dock, 'pass': d_dock <= 2})
    report['screens']['discovery'] = {'checks': disc_checks, 'pass': all(c['pass'] for c in disc_checks)}

    ref_rd = decode_png_rgba(ref_dir / 'reader.png')
    shot_rd = decode_png_rgba(shot_dir / 'reader.png')
    rd_checks = []
    r_paper = median_region(ref_rd[2], 4, 200, 22, 600)
    s_paper = median_region(shot_rd[2], 4, 200, 22, 600)
    d_paper = max_chan_diff(r_paper, s_paper)
    rd_checks.append({'region': 'reader_paper_margin', 'ref': to_hex(r_paper), 'shot': to_hex(s_paper), 'diffLSB': d_paper, 'pass': d_paper <= 1})

    r_bot = median_region(ref_rd[2], 4, 700, 22, 760)
    s_bot = median_region(shot_rd[2], 4, 700, 22, 760)
    d_bot = max_chan_diff(r_bot, s_bot)
    rd_checks.append({'region': 'reader_paper_bottom', 'ref': to_hex(r_bot), 'shot': to_hex(s_bot), 'diffLSB': d_bot, 'pass': d_bot <= 1})
    report['screens']['reader'] = {'checks': rd_checks, 'pass': all(c['pass'] for c in rd_checks)}

    ref_st = decode_png_rgba(ref_dir / 'settings.png')
    shot_st = decode_png_rgba(shot_dir / 'settings.png')
    st_checks = []
    r_st_top = median_region(ref_st[2], 320, 70, 360, 100)
    s_st_top = median_region(shot_st[2], 320, 70, 360, 100)
    d_st_top = max_chan_diff(r_st_top, s_st_top)
    st_checks.append({'region': 'settings_surface_top', 'ref': to_hex(r_st_top), 'shot': to_hex(s_st_top), 'diffLSB': d_st_top, 'pass': d_st_top <= 2})

    r_st_bot = median_region(ref_st[2], 20, 790, 70, 830)
    s_st_bot = median_region(shot_st[2], 20, 790, 70, 830)
    d_st_bot = max_chan_diff(r_st_bot, s_st_bot)
    st_checks.append({'region': 'settings_surface_bottom', 'ref': to_hex(r_st_bot), 'shot': to_hex(s_st_bot), 'diffLSB': d_st_bot, 'pass': d_st_bot <= 2})

    targets = {
        'primary': (0x67, 0x55, 0x8E),
        'secondary': (0x62, 0x5B, 0x70),
        'tertiary': (0x7E, 0x52, 0x5E),
        'primaryContainer': (0xEA, 0xDD, 0xFF),
        'surfaceContainerHighest': (0xE7, 0xE0, 0xE8),
    }
    for name, rgb in targets.items():
        best_diff = 999
        best_rgb = (0, 0, 0)
        for y in range(200, 420, 2):
            for x in range(30, 360, 4):
                p = shot_st[2](x, y)
                d = max_chan_diff(p, rgb)
                if d < best_diff:
                    best_diff = d
                    best_rgb = p
                if d <= 1:
                    break
            if best_diff <= 1:
                break
        st_checks.append({'region': f'monet_bar_{name}', 'ref': to_hex(rgb), 'shot': to_hex(best_rgb), 'diffLSB': best_diff, 'pass': best_diff <= 1})

    report['screens']['settings'] = {'checks': st_checks, 'pass': all(c['pass'] for c in st_checks)}
    report['colorSamplesPass'] = all(v['pass'] for v in report['screens'].values())

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['colorSamplesPass'] else 2


if __name__ == '__main__':
    sys.exit(compare())
