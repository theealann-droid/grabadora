"""Genera grabadora.ico (16/32/48/256, PNG embebido), icon-256.png, icon-512.png y apple-touch-icon.png (180) con Python puro (zlib + struct).

Diseño: micrófono blanco sobre degradado azul-violeta con brillo de vidrio. Se dibuja por campos de
distancia (SDF) a cada tamaño, así los tamaños pequeños quedan nítidos sin reescalar.
Uso: python generar_icono.py
"""
import math
import os
import struct
import zlib

CARPETA = os.path.dirname(os.path.abspath(__file__))
C1 = (0x5B, 0x8D, 0xFF)   # azul
C2 = (0x8B, 0x5C, 0xF6)   # violeta


def mezclar(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def caja_redondeada(px, py, cx, cy, hx, hy, r):
    qx = abs(px - cx) - hx + r
    qy = abs(py - cy) - hy + r
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r


def segmento(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def arco_inferior(px, py, cx, cy, r):
    """Distancia a la mitad inferior de una circunferencia (y hacia abajo)."""
    if py >= cy:
        return abs(math.hypot(px - cx, py - cy) - r)
    return min(math.hypot(px - (cx - r), py - cy), math.hypot(px - (cx + r), py - cy))


def cobertura(d, px):
    return max(0.0, min(1.0, 0.5 - d / px))


def dibujar(n, radio_fondo=0.225):
    """radio_fondo=0 da un cuadrado opaco a sangre (apple-touch-icon: iOS aplica su propia máscara)."""
    px = 1.0 / n
    trazo = max(0.05, 1.6 / n)          # en tamaños pequeños el trazo no baja de ~1.6 px
    if n <= 24:   # geometría simplificada y más separada para que se lea a 16 px
        cap = (0.5, 0.31, 0.12, 0.19, 0.12)
        arc, pie, base = (0.5, 0.36, 0.28), (0.5, 0.66, 0.5, 0.80), (0.31, 0.84, 0.69, 0.84)
    else:
        cap = (0.5, 0.36, 0.105, 0.165, 0.105)
        arc, pie, base = (0.5, 0.40, 0.20), (0.5, 0.60, 0.5, 0.76), (0.39, 0.78, 0.61, 0.78)
    filas = []
    for j in range(n):
        fila = bytearray([0])
        y = (j + 0.5) / n
        for i in range(n):
            x = (i + 0.5) / n
            # Fondo: rectángulo redondeado con degradado diagonal
            m = 0.5 - px * 0.5 if radio_fondo > 0 else 0.5 + px  # sin radio: opaco hasta el borde
            d_bg = caja_redondeada(x, y, 0.5, 0.5, m, m, radio_fondo)
            a_bg = cobertura(d_bg, px)
            if a_bg <= 0:
                fila += b"\0\0\0\0"
                continue
            col = mezclar(C1, C2, max(0.0, min(1.0, (x * 0.45 + y * 0.75) / 1.2)))
            # Brillo de vidrio: elipse suave en la mitad superior
            g = 1.0 - ((x - 0.5) / 0.62) ** 2 - ((y - 0.06) / 0.5) ** 2
            if g > 0:
                col = mezclar(col, (255, 255, 255), min(0.28, g * 0.45))
            # Borde interior claro (solo se aprecia en tamaños grandes)
            if n >= 48 and radio_fondo > 0:
                borde = cobertura(abs(d_bg + 1.5 * px) - 0.75 * px, px) * 0.35
                col = mezclar(col, (255, 255, 255), borde)
            # Micrófono
            d_cap = caja_redondeada(x, y, *cap)
            d_mic = min(d_cap, arco_inferior(x, y, *arc) - trazo / 2,
                        segmento(x, y, *pie) - trazo / 2, segmento(x, y, *base) - trazo / 2)
            # Sombra suave bajo el micrófono
            sy = y - 0.025
            d_sombra = min(caja_redondeada(x, sy, *cap), arco_inferior(x, sy, *arc) - trazo / 2,
                           segmento(x, sy, *pie) - trazo / 2, segmento(x, sy, *base) - trazo / 2)
            if n >= 32:
                sombra = max(0.0, 1.0 - max(d_sombra, 0) / 0.05) ** 2 * 0.22
                col = mezclar(col, (30, 20, 80), sombra)
            a_mic = cobertura(d_mic, px)
            blanco = (255, 255, 255)
            # Rejilla sutil en la cápsula (solo tamaños grandes)
            if n >= 48 and d_cap < 0:
                for ly in (0.30, 0.36, 0.42):
                    if abs(y - ly) < 0.008 and abs(x - 0.5) < 0.06:
                        blanco = mezclar(blanco, C2, 0.35)
            col = mezclar(col, blanco, a_mic)
            fila += bytes((int(round(col[0])), int(round(col[1])), int(round(col[2])),
                           int(round(255 * a_bg))))
        filas.append(bytes(fila))
    return b"".join(filas)


def png(n, crudo):
    def bloque(tipo, datos):
        return (struct.pack(">I", len(datos)) + tipo + datos
                + struct.pack(">I", zlib.crc32(tipo + datos) & 0xFFFFFFFF))
    return (b"\x89PNG\r\n\x1a\n" + bloque(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 6, 0, 0, 0))
            + bloque(b"IDAT", zlib.compress(crudo, 9)) + bloque(b"IEND", b""))


def main():
    tam = (16, 32, 48, 256)
    imgs = [png(n, dibujar(n)) for n in tam]
    cab = struct.pack("<HHH", 0, 1, len(tam))
    desp = 6 + 16 * len(tam)
    dirs = b""
    for n, im in zip(tam, imgs):
        dirs += struct.pack("<BBBBHHII", n % 256, n % 256, 0, 0, 1, 32, len(im), desp)
        desp += len(im)
    with open(os.path.join(CARPETA, "grabadora.ico"), "wb") as f:
        f.write(cab + dirs + b"".join(imgs))
    with open(os.path.join(CARPETA, "icon-256.png"), "wb") as f:
        f.write(imgs[-1])
    # PWA / iPad: 512 para el manifest y 180 opaco a sangre para apple-touch-icon
    with open(os.path.join(CARPETA, "icon-512.png"), "wb") as f:
        f.write(png(512, dibujar(512)))
    with open(os.path.join(CARPETA, "apple-touch-icon.png"), "wb") as f:
        f.write(png(180, dibujar(180, radio_fondo=0.0)))


if __name__ == "__main__":
    main()
