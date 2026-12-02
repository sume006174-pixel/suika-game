"""依存なしでスイカのアイコンPNGを生成する"""
import zlib, struct, math, os

def png(path, n):
    rows = []
    cx = cy = n / 2
    R = n * 0.36
    for y in range(n):
        row = bytearray([0])
        for x in range(n):
            dx, dy = x + .5 - cx, y + .5 - cy * 1.06
            d = math.hypot(dx, dy)
            col = (243, 223, 184)  # 背景クリーム
            if d < R:
                stripe = math.sin((dx / R) * 9 + math.sin(dy / R * 10) * 0.6) > 0.35
                col = (28, 107, 42) if stripe else (63, 174, 73)
                if math.hypot(dx + R * .4, dy + R * .45) < R * .18: col = (170, 230, 170)
                for ex in (-.3, .3):
                    if math.hypot(dx - ex * R, dy) < R * .09: col = (58, 36, 22)
                    if math.hypot(dx - ex * R - R * .03, dy + R * .04) < R * .035: col = (255, 255, 255)
                for ex in (-.52, .52):
                    if ((dx - ex * R) / 1.6) ** 2 + (dy - R * .2) ** 2 < (R * .08) ** 2: col = (255, 150, 170)
                if abs(math.hypot(dx, dy - R * .08) - R * .14) < R * .03 and dy > R * .1: col = (58, 36, 22)
            elif d < R * 1.04:
                col = (20, 80, 30)
            row += bytes(col)
        rows.append(bytes(row))
    raw = b''.join(rows)
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', n, n, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    open(path, 'wb').write(data)

os.makedirs('icons', exist_ok=True)
png('icons/icon-192.png', 192)
png('icons/icon-512.png', 512)
png('icons/apple-touch-icon.png', 180)
print('ok')
