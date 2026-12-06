"""Lanzador de la Grabadora como aplicación de Windows (se ejecuta con pythonw: sin consola).

Por defecto abre la versión publicada (GitHub Pages) en Edge en modo aplicación con un perfil
dedicado, sin servidor local; el proceso termina cuando se cierra la ventana.
Con el argumento --local usa el modo antiguo:
- Si la Grabadora ya está en marcha (puerto 8765), solo abre otra ventana y termina.
- Si no, levanta el servidor en hilos de este mismo proceso, abre Edge en modo aplicación con un
  perfil dedicado y, cuando se cierra la última ventana, apaga el servidor y termina.
Registro de errores: %LOCALAPPDATA%\\Grabadora\\grabadora.log
"""
import ctypes
import json
import logging
import logging.handlers
import os
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.request

CARPETA = os.path.dirname(os.path.abspath(__file__))
DATOS = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Grabadora")
PERFIL = os.path.join(DATOS, "perfil")
URL_WEB = "https://theealann-droid.github.io/grabadora/"
URL_LOCAL = "http://localhost:8765"
URL = URL_LOCAL
SIN_VENTANA = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
TITULO = "Grabadora"

# pythonw no tiene consola: cualquier print fallaría. Todo va al registro.
if sys.stdout is None or sys.stderr is None:
    sys.stdout = sys.stderr = open(os.devnull, "w", encoding="utf-8")

os.makedirs(DATOS, exist_ok=True)
log = logging.getLogger("grabadora")
log.setLevel(logging.INFO)
_h = logging.handlers.RotatingFileHandler(os.path.join(DATOS, "grabadora.log"), maxBytes=256_000,
                                          backupCount=1, encoding="utf-8")
_h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
log.addHandler(_h)


def mensaje(texto, error=True):
    flags = 0x10 if error else 0x40  # MB_ICONERROR / MB_ICONINFORMATION
    ctypes.windll.user32.MessageBoxW(None, texto, TITULO, flags | 0x00010000)  # MB_SETFOREGROUND


def estado_puerto():
    """'app' si la Grabadora ya responde en 8765, 'otro' si el puerto lo usa otra cosa, None si está libre."""
    import socket
    s = socket.socket()
    try:  # comprobar con bind es instantáneo (un connect rechazado en Windows tarda ~2 s)
        s.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_EXCLUSIVEADDRUSE", socket.SO_REUSEADDR), 1)
        s.bind(("0.0.0.0", 8765))
        return None
    except OSError:
        pass
    finally:
        s.close()
    try:
        with urllib.request.urlopen("http://127.0.0.1:8765/manifest.webmanifest", timeout=3) as r:
            return "app" if b"Grabadora" in r.read(4096) else "otro"
    except Exception:
        return "otro"


def buscar_navegador():
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    local = os.environ.get("LOCALAPPDATA", "")
    for r in (os.path.join(pf86, r"Microsoft\Edge\Application\msedge.exe"),
              os.path.join(pf, r"Microsoft\Edge\Application\msedge.exe"),
              os.path.join(pf, r"Google\Chrome\Application\chrome.exe"),
              os.path.join(pf86, r"Google\Chrome\Application\chrome.exe"),
              os.path.join(local, r"Google\Chrome\Application\chrome.exe")):
        if r and os.path.isfile(r):
            return r
    return None


def perfil_en_uso():
    """Chromium mantiene <perfil>\\lockfile abierto en exclusiva mientras el navegador vive."""
    lf = os.path.join(PERFIL, "lockfile")
    if not os.path.exists(lf):
        return False
    try:
        os.remove(lf)  # si nadie lo tiene abierto se puede borrar (Chromium lo vuelve a crear)
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def preparar_perfil():
    """Concede el micrófono (web publicada y localhost) en el perfil dedicado (solo si el perfil no está abierto)."""
    if perfil_en_uso():
        return
    pref = os.path.join(PERFIL, "Default", "Preferences")
    try:
        os.makedirs(os.path.dirname(pref), exist_ok=True)
        datos = {}
        if os.path.isfile(pref):
            with open(pref, encoding="utf-8") as f:
                datos = json.load(f)
        exc = (datos.setdefault("profile", {}).setdefault("content_settings", {})
               .setdefault("exceptions", {}))
        cambio = False
        for origen in ("https://theealann-droid.github.io:443,*",
                       "http://localhost:8765,*", "http://127.0.0.1:8765,*"):
            mic = exc.setdefault("media_stream_mic", {})
            if mic.get(origen, {}).get("setting") != 1:
                mic[origen] = {"last_modified": str(int(time.time() * 1e6) + 11644473600000000),
                               "setting": 1}
                cambio = True
        if cambio:
            with open(pref, "w", encoding="utf-8") as f:
                json.dump(datos, f)
    except Exception:
        log.warning("No se pudo preparar el permiso de micrófono:\n%s", traceback.format_exc())


def abrir_ventana(nav, url=None):
    args = [nav, f"--app={url or URL}", f"--user-data-dir={PERFIL}", "--no-first-run",
            "--no-default-browser-check", "--window-size=1400,900",
            # Perfil aislado: sin sincronizar la cuenta ni extensiones (abrirían pestañas y lo mantendrían vivo)
            "--disable-sync", "--disable-extensions", "--disable-background-networking"]
    return subprocess.Popen(args, creationflags=SIN_VENTANA, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


def esperar_cierre(proc):
    """Espera a que se cierre la última ventana del perfil dedicado."""
    t0 = time.time()
    proc.wait()
    if time.time() - t0 < 5:
        log.info("El proceso del navegador salió pronto (%.1f s); vigilo el perfil.", time.time() - t0)
    # Tanto si salió pronto (otro proceso tomó el relevo) como si no, confirmo con el bloqueo del perfil.
    time.sleep(1.0)
    while perfil_en_uso():
        time.sleep(1.0)


def principal_web():
    """Modo por defecto: abre la app publicada; sin servidor local."""
    log.info("Inicio del lanzador (web).")
    nav = buscar_navegador()
    if not nav:
        os.startfile(URL_WEB)
        return
    if perfil_en_uso():  # ya hay una ventana abierta: abrir otra y salir
        abrir_ventana(nav, URL_WEB)
        return
    preparar_perfil()
    esperar_cierre(abrir_ventana(nav, URL_WEB))
    log.info("Ventana cerrada.")


def principal():
    if "--local" not in sys.argv[1:]:
        principal_web()
        return
    log.info("Inicio del lanzador (local).")
    estado = estado_puerto()
    nav = buscar_navegador()
    if estado == "app":
        log.info("Ya estaba en marcha: abro otra ventana.")
        if nav:
            abrir_ventana(nav)
        else:
            os.startfile(URL)
        return
    if estado == "otro":
        mensaje("El puerto 8765 está ocupado por otro programa.\nCiérralo e intenta de nuevo.")
        return

    sys.path.insert(0, CARPETA)
    os.chdir(CARPETA)
    import servidor
    try:
        servidores, info = servidor.iniciar(avisar=log.warning)
    except OSError as e:
        log.error("No se pudo iniciar el servidor: %s", e)
        mensaje(f"No se pudo iniciar el servidor de la Grabadora.\n\n{e}")
        return
    log.info("Servidor en marcha (https: %s, ip: %s).", info["puerto_https"], info["ip"])
    try:
        if nav:
            preparar_perfil()
            esperar_cierre(abrir_ventana(nav))
        else:
            os.startfile(URL)
            mensaje("No encontré Edge ni Chrome; la Grabadora se abrió en tu navegador.\n\n"
                    "Pulsa Aceptar cuando quieras cerrarla.", error=False)
    finally:
        servidor.detener(servidores)
        log.info("Servidor detenido.")


if __name__ == "__main__":
    try:
        principal()
    except Exception:
        log.error("Fallo grave:\n%s", traceback.format_exc())
        mensaje("La Grabadora no pudo arrancar.\n\nDetalles en:\n" + os.path.join(DATOS, "grabadora.log"))
    os._exit(0)
