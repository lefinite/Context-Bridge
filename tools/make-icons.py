#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ContextBridge —— 图标生成器（纯标准库，无第三方依赖）

设计：靛蓝渐变圆角方底 + 白色「四角选择框」glyph（圆润 L 形角标 + 中心点），
      与 README hero 视觉一致。使用解析 SDF 渲染 + 分尺寸像素网格对齐，
      保证 16/32px 工具栏小图直边刀锋锐利、48/128px 大图圆角丝滑清晰。

用法：python3 tools/make-icons.py
输出：icons/icon{16,32,48,128}.png
"""
import math
import os
import struct
import zlib

# 渐变色板（与品牌色 #6366f1 / #4f46e5 一致）
BG_TOP = (109, 112, 248)     # #6d70f8 顶部略提亮
BG_BOT = (79, 70, 229)       # #4f46e5 底部更沉稳
WHITE = (255, 255, 255)

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")

# 分尺寸光学与像素对齐参数：
#   size: 输出边长
#   bg_r: 底板圆角半径
#   m:    外框距边缘的整数像素边距（直边严格落在 m 与 m+t 整数线上，杜绝亚像素发虚）
#   t:    笔画宽度（整数像素）
#   arm:  单边括号臂长（整数像素，从外角起算）
#   cr:   中心圆点半径
#   rim:  大尺寸顶部内高光强度（0 表示关闭）
SPECS = [
    {"size": 16,  "bg_r": 3.5,  "m": 3,  "t": 2,  "arm": 4,  "cr": 1.35, "rim": 0.0},
    {"size": 32,  "bg_r": 7.0,  "m": 6,  "t": 3,  "arm": 8,  "cr": 2.4,  "rim": 0.08},
    {"size": 48,  "bg_r": 10.5, "m": 10, "t": 4,  "arm": 11, "cr": 3.4,  "rim": 0.10},
    {"size": 128, "bg_r": 28.0, "m": 26, "t": 10, "arm": 29, "cr": 9.0,  "rim": 0.12},
]


def clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def lerp(a, b, t):
    return a + (b - a) * t


def sdf_rounded_box(px, py, cx, cy, hx, hy, r):
    """以 (cx, cy) 为中心、半宽 hx、半高 hy、圆角 r 的圆角矩形有符号距离。"""
    qx = abs(px - cx) - (hx - r)
    qy = abs(py - cy) - (hy - r)
    out_d = math.hypot(max(qx, 0.0), max(qy, 0.0))
    in_d = min(max(qx, qy), 0.0)
    return out_d + in_d - r


def sdf_segment(px, py, ax, ay, bx, by):
    """点 (px, py) 到线段 AB 的欧氏距离。"""
    vx = bx - ax
    vy = by - ay
    wx = px - ax
    wy = py - ay
    denom = vx * vx + vy * vy
    if denom <= 0.0:
        return math.hypot(wx, wy)
    t = clamp((wx * vx + wy * vy) / denom, 0.0, 1.0)
    return math.hypot(wx - vx * t, wy - vy * t)


def sdf_glyph(x, y, spec):
    """
    白色选择框 glyph 的有符号距离（<= 0 为内部）：
    - 四角 L 形圆头括号，利用对称性折叠到左上象限计算。
    - 中心定位圆点。
    """
    size = spec["size"]
    half = size * 0.5
    m = spec["m"]
    t = spec["t"]
    arm = spec["arm"]
    cr = spec["cr"]

    # 折叠到左上象限 [0, half] x [0, half]
    fx = x if x <= half else size - x
    fy = y if y <= half else size - y

    r = t * 0.5
    c0 = m + r
    c1 = m + arm - r

    # 水平臂 + 垂直臂的中心线段，扩张半径 r 后外边精确对齐 m 与 m+t，端点为圆头
    d_h = sdf_segment(fx, fy, c0, c0, c1, c0) - r
    d_v = sdf_segment(fx, fy, c0, c0, c0, c1) - r
    d_bracket = min(d_h, d_v)

    # 中心圆点
    d_dot = math.hypot(x - half, y - half) - cr

    return min(d_bracket, d_dot)


def render(spec):
    """使用解析 SDF 渲染指定规格的 RGBA 像素缓冲。"""
    size = spec["size"]
    half = size * 0.5
    bg_r = spec["bg_r"]
    rim_strength = spec["rim"]
    rim_width = max(1.0, size / 64.0)

    buf = bytearray()
    for j in range(size):
        y = j + 0.5
        buf.append(0)  # PNG 每行滤镜字节

        # 纵向渐变插值
        grad_t = y / size
        base_r = lerp(BG_TOP[0], BG_BOT[0], grad_t)
        base_g = lerp(BG_TOP[1], BG_BOT[1], grad_t)
        base_b = lerp(BG_TOP[2], BG_BOT[2], grad_t)

        for i in range(size):
            x = i + 0.5
            d_bg = sdf_rounded_box(x, y, half, half, half, half, bg_r)
            bg_cov = clamp(0.5 - d_bg, 0.0, 1.0)
            if bg_cov <= 0.0:
                buf.extend(b"\x00\x00\x00\x00")
                continue

            # 底板颜色（大尺寸加极细微的内描边高光，增强立体感与边缘清晰度）
            r, g, b = base_r, base_g, base_b
            if rim_strength > 0.0 and d_bg > -(rim_width + 1.0):
                # 仅在内边缘 1~2px 且偏上半部施加强度递减的高光
                rim_cov = clamp(1.0 - abs(d_bg + rim_width * 0.5) / (rim_width * 0.65), 0.0, 1.0)
                top_fade = clamp(1.15 - grad_t * 1.1, 0.0, 1.0)
                hl = rim_strength * rim_cov * top_fade
                if hl > 0.0:
                    r = lerp(r, 255.0, hl)
                    g = lerp(g, 255.0, hl)
                    b = lerp(b, 255.0, hl)

            # 叠加白色前景 glyph
            d_glyph = sdf_glyph(x, y, spec)
            g_cov = clamp(0.5 - d_glyph, 0.0, 1.0)
            if g_cov > 0.0:
                r = lerp(r, WHITE[0], g_cov)
                g = lerp(g, WHITE[1], g_cov)
                b = lerp(b, WHITE[2], g_cov)

            alpha = int(round(255.0 * bg_cov))
            buf.extend((int(round(r)), int(round(g)), int(round(b)), alpha))

    return bytes(buf)


def write_png(path, size, rgba):
    def chunk(tag, data):
        c = tag + data
        crc = zlib.crc32(c) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + c + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    compressed = zlib.compress(rgba, 9)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for spec in SPECS:
        s = spec["size"]
        rgba = render(spec)
        path = os.path.join(OUT_DIR, "icon%d.png" % s)
        write_png(path, s, rgba)
        print("生成 %s (%dx%d)" % (path, s, s))


if __name__ == "__main__":
    main()
