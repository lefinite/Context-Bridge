#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ContextBridge —— 图标生成器（纯标准库，无第三方依赖）

设计：indigo 圆角方底 + 白色「选择框」glyph（四角括号 + 中心点），
      呼应"框选网页元素"的产品语义。采用 4× 超采样获得平滑抗锯齿。

用法：python3 tools/make-icons.py
输出：icons/icon{16,32,48,128}.png
"""
import os
import struct
import zlib

INDIGO = (99, 102, 241)      # #6366f1
INDIGO_HI = (99, 102, 241)   # 主体
WHITE = (255, 255, 255)

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")
SIZES = [16, 32, 48, 128]
SS = 4  # 超采样倍数


def clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def in_rounded_rect(x, y, size, radius):
    """点是否在 [0,size]²、圆角半径 radius 的圆角矩形内。"""
    if x < 0 or y < 0 or x > size or y > size:
        return False
    nx = clamp(x, radius, size - radius)
    ny = clamp(y, radius, size - radius)
    dx = x - nx
    dy = y - ny
    return dx * dx + dy * dy <= radius * radius


def in_rect(x, y, x0, x1, y0, y1):
    return x0 <= x <= x1 and y0 <= y <= y1


def in_circle(x, y, cx, cy, r):
    dx = x - cx
    dy = y - cy
    return dx * dx + dy * dy <= r * r


def in_glyph(x, y, size):
    """白色选择框 glyph：四角括号 + 中心点。"""
    a = size * 0.30
    b = size * 0.70
    w = size * 0.075          # 笔画半宽
    arm = size * 0.17         # 括号臂长
    cr = size * 0.055         # 中心点半径

    # 四角括号（每角：水平臂 + 垂直臂）
    brackets = [
        # 左上
        (a, a + arm, a - w, a + w), (a - w, a + w, a, a + arm),
        # 右上
        (b - arm, b, a - w, a + w), (b - w, b + w, a, a + arm),
        # 左下
        (a, a + arm, b - w, b + w), (a - w, a + w, b - arm, b),
        # 右下
        (b - arm, b, b - w, b + w), (b - w, b + w, b - arm, b),
    ]
    for (x0, x1, y0, y1) in brackets:
        if in_rect(x, y, x0, x1, y0, y1):
            return True
    # 中心点
    return in_circle(x, y, size / 2.0, size / 2.0, cr)


def render(size):
    """渲染指定尺寸的 RGBA 像素缓冲。"""
    sup = size * SS
    radius = size * 0.22
    # 先在超采样网格上累加覆盖，再降采样
    cover_bg = bytearray(sup * sup)
    cover_glyph = bytearray(sup * sup)
    for j in range(sup):
        y = (j + 0.5) / SS
        row = j * sup
        for i in range(sup):
            x = (i + 0.5) / SS
            if in_rounded_rect(x, y, size, radius):
                cover_bg[row + i] = 1
                if in_glyph(x, y, size):
                    cover_glyph[row + i] = 1

    buf = bytearray()
    for j in range(size):
        row0 = j * SS
        buf.append(0)  # 滤镜字节
        for i in range(size):
            col0 = i * SS
            bg_sum = 0
            glyph_sum = 0
            for jj in range(SS):
                sub_row = (row0 + jj) * sup
                for ii in range(SS):
                    idx = sub_row + col0 + ii
                    if cover_bg[idx]:
                        bg_sum += 1
                        if cover_glyph[idx]:
                            glyph_sum += 1
            total = SS * SS
            alpha = int(round(255 * bg_sum / total))
            if alpha == 0:
                buf.extend(b"\x00\x00\x00\x00")
                continue
            # 颜色：glyph 像素取白色占比，否则靛蓝
            if glyph_sum > 0:
                g_frac = glyph_sum / bg_sum
                r = int(round(WHITE[0] * g_frac + INDIGO[0] * (1 - g_frac)))
                g = int(round(WHITE[1] * g_frac + INDIGO[1] * (1 - g_frac)))
                b = int(round(WHITE[2] * g_frac + INDIGO[2] * (1 - g_frac)))
            else:
                r, g, b = INDIGO
            buf.extend((r, g, b, alpha))
    return bytes(buf)


def write_png(path, size, rgba):
    def chunk(tag, data):
        c = tag + data
        crc = zlib.crc32(c) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + c + struct.pack(">I", crc)

    width = height = size
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)  # 8-bit, RGBA
    compressed = zlib.compress(rgba, 9)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for s in SIZES:
        rgba = render(s)
        path = os.path.join(OUT_DIR, "icon%d.png" % s)
        write_png(path, s, rgba)
        print("生成 %s (%dx%d)" % (path, s, s))


if __name__ == "__main__":
    main()
