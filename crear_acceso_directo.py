"""Crea los accesos directos "Grabadora" en el Escritorio y en el menú Inicio (sin consola, sin .bat).

Uso: python crear_acceso_directo.py
"""
import ctypes
import os
import subprocess
import sys
import uuid
from ctypes import wintypes

CARPETA = os.path.dirname(os.path.abspath(__file__))
LANZADOR = os.path.join(CARPETA, "Grabadora.pyw")
ICONO = os.path.join(CARPETA, "grabadora.ico")
DESCRIPCION = "Grabadora y editor de voz sin pérdida"
SIN_VENTANA = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

FOLDERID_DESKTOP = "{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}"
FOLDERID_PROGRAMS = "{A77F5D77-2E2B-44C3-A6A2-ABA601054A51}"


def carpeta_conocida(folder_id):
    """Ruta real de una carpeta conocida (respeta la redirección a OneDrive)."""
    class GUID(ctypes.Structure):
        _fields_ = [("d1", wintypes.DWORD), ("d2", wintypes.WORD), ("d3", wintypes.WORD), ("d4", ctypes.c_ubyte * 8)]
    u = uuid.UUID(folder_id)
    g = GUID(u.fields[0], u.fields[1], u.fields[2], (ctypes.c_ubyte * 8)(*u.bytes[8:]))
    ruta = ctypes.c_wchar_p()
    hr = ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(g), 0, None, ctypes.byref(ruta))
    if hr != 0:
        raise OSError(f"SHGetKnownFolderPath falló (0x{hr & 0xFFFFFFFF:08X})")
    try:
        return ruta.value
    finally:
        ctypes.windll.ole32.CoTaskMemFree(ruta)


def pythonw():
    cand = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
    return cand if os.path.isfile(cand) else sys.executable


def crear_lnk(destino_lnk):
    def ps(s):
        return "'" + s.replace("'", "''") + "'"
    script = (
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut(" + ps(destino_lnk) + ");"
        f"$s.TargetPath={ps(pythonw())};"
        f"$s.Arguments={ps(chr(34) + LANZADOR + chr(34))};"
        f"$s.WorkingDirectory={ps(CARPETA)};"
        f"$s.IconLocation={ps(ICONO + ',0')};"
        f"$s.Description={ps(DESCRIPCION)};"
        "$s.WindowStyle=1;$s.Save()"
    )
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-Command", script], check=True, creationflags=SIN_VENTANA,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def main():
    if not os.path.isfile(ICONO):
        subprocess.run([sys.executable, os.path.join(CARPETA, "generar_icono.py")], check=True,
                       creationflags=SIN_VENTANA)
    hechos = []
    for fid in (FOLDERID_DESKTOP, FOLDERID_PROGRAMS):
        lnk = os.path.join(carpeta_conocida(fid), "Grabadora.lnk")
        crear_lnk(lnk)
        hechos.append(lnk)
    print("Accesos directos creados:")
    for h in hechos:
        print("  " + h)


if __name__ == "__main__":
    main()
