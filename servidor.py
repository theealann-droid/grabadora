"""Servidor de la Grabadora (sin dependencias de Python; usa el openssl de Git para los certificados).

Uso: python servidor.py
  - PC:   http://localhost:8765            (localhost ya es contexto seguro: graba sin certificado)
  - iPad: https://<IP-LAN>:8766            (HTTPS para que Safari permita el micrófono)
  - Certificado para instalar en el iPad (una sola vez): http://<IP-LAN>:8765/certificado

La autoridad (CA) se crea una sola vez en ./certs y se conserva: el iPad confía en ella para siempre.
El certificado del servidor se regenera solo si cambia la IP del PC o se acerca su vencimiento.
"""
import datetime
import http.server
import os
import shutil
import socket
import socketserver
import ssl
import subprocess
import sys
import threading
import time

PUERTO = 8765          # http (PC + descarga del certificado)
PUERTO_HTTPS = 8766    # https (iPad)
CARPETA = os.path.dirname(os.path.abspath(__file__))
CERTS = os.path.join(CARPETA, "certs")
USAR_HTTPS = True


def buscar_openssl():
    ruta = shutil.which("openssl")
    if ruta:
        return ruta
    for r in (r"C:\Program Files\Git\mingw64\bin\openssl.exe",
              r"C:\Program Files\Git\usr\bin\openssl.exe",
              r"C:\Program Files (x86)\Git\mingw64\bin\openssl.exe"):
        if os.path.isfile(r):
            return r
    return None


SIN_VENTANA = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # openssl nunca abre consola


def _ossl(openssl, *args):
    subprocess.run([openssl, *args], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE, creationflags=SIN_VENTANA)


def preparar_certificados(ip, avisar=print):
    """Crea la CA (si no existe) y un certificado de servidor válido para ip/localhost. Devuelve (cert, key) o None."""
    openssl = buscar_openssl()
    if not openssl:
        avisar("Aviso: no encontré openssl; el iPad podrá editar pero no grabar.")
        return None
    os.makedirs(CERTS, exist_ok=True)
    ca_key = os.path.join(CERTS, "ca.key")
    ca_crt = os.path.join(CERTS, "grabadora-ca.crt")
    srv_key = os.path.join(CERTS, "servidor.key")
    srv_crt = os.path.join(CERTS, "servidor.crt")
    marca = os.path.join(CERTS, "servidor.ip")

    if not (os.path.isfile(ca_key) and os.path.isfile(ca_crt)):
        _ossl(openssl, "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
              "-days", "3650", "-keyout", ca_key, "-out", ca_crt,
              "-subj", "/CN=Grabadora CA local/O=Grabadora",
              "-addext", "basicConstraints=critical,CA:TRUE",
              "-addext", "keyUsage=critical,keyCertSign,cRLSign")

    regenerar = True
    if os.path.isfile(srv_crt) and os.path.isfile(marca):
        with open(marca, encoding="utf-8") as f:
            ip_ant, fecha = (f.read().split("|") + [""])[:2]
        try:
            vence = datetime.date.fromisoformat(fecha)
            regenerar = ip_ant != ip or (vence - datetime.date.today()).days < 30
        except ValueError:
            regenerar = True

    if regenerar:
        ext = os.path.join(CERTS, "ext.cnf")
        with open(ext, "w", encoding="utf-8") as f:
            f.write("basicConstraints=CA:FALSE\n"
                    "keyUsage=critical,digitalSignature,keyEncipherment\n"
                    "extendedKeyUsage=serverAuth\n"
                    f"subjectAltName=IP:{ip},IP:127.0.0.1,DNS:localhost\n")
        csr = os.path.join(CERTS, "servidor.csr")
        _ossl(openssl, "req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
              "-keyout", srv_key, "-out", csr, "-subj", f"/CN={ip}")
        dias = 397  # límite de Apple para certificados de servidor
        _ossl(openssl, "x509", "-req", "-in", csr, "-CA", ca_crt, "-CAkey", ca_key,
              "-CAcreateserial", "-out", srv_crt, "-days", str(dias), "-sha256", "-extfile", ext)
        vence = datetime.date.today() + datetime.timedelta(days=dias)
        with open(marca, "w", encoding="utf-8") as f:
            f.write(f"{ip}|{vence.isoformat()}")
        for p in (csr, ext):
            try:
                os.remove(p)
            except OSError:
                pass
    return srv_crt, srv_key


def envolver_ssl(httpd, cert, key):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    return httpd


class Manejador(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".html": "text/html",
        ".svg": "image/svg+xml",
        ".webmanifest": "application/manifest+json",
        ".wav": "audio/wav",
    }

    def __init__(self, *a, **k):
        super().__init__(*a, directory=CARPETA, **k)

    def do_GET(self):
        ruta = self.path.split("?")[0]
        if ruta in ("/certificado", "/certificado/", "/grabadora-ca.crt"):
            return self._enviar_ca()
        if ruta.startswith("/certs"):  # nunca exponer las claves privadas
            self.send_error(404)
            return
        return super().do_GET()

    def _enviar_ca(self):
        ca = os.path.join(CERTS, "grabadora-ca.crt")
        if not os.path.isfile(ca):
            self.send_error(404)
            return
        with open(ca, "rb") as f:
            datos = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/x-x509-ca-cert")
        self.send_header("Content-Disposition", 'attachment; filename="grabadora-ca.crt"')
        self.send_header("Content-Length", str(len(datos)))
        self.end_headers()
        self.wfile.write(datos)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, formato, *args):  # consola silenciosa
        pass


class Servidor(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):
        # HTTPServer.server_bind llama a socket.getfqdn("0.0.0.0"): búsqueda DNS inversa que en Windows
        # tarda varios segundos por servidor. No se usa el nombre, así que se omite.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name, self.server_port = host, port


def ip_lan():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no envía nada; solo elige la interfaz de salida
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def iniciar(avisar=print):
    """Crea y arranca los servidores en hilos (no bloquea). Devuelve (servidores, info).

    avisar: función para los avisos (print por defecto; el lanzador pasa su logger).
    info: dict con ip, puerto, puerto_https (None si no hay HTTPS).
    """
    ip = ip_lan()
    servidores = [Servidor(("0.0.0.0", PUERTO), Manejador)]
    certs = None
    if USAR_HTTPS:
        try:
            certs = preparar_certificados(ip, avisar)
        except subprocess.CalledProcessError as e:
            avisar("Aviso: falló openssl: " + (e.stderr or b"").decode(errors="ignore")[:300])
        except OSError as e:
            avisar(f"Aviso: no se pudo ejecutar openssl: {e}")
        if certs:
            try:
                servidores.append(envolver_ssl(
                    Servidor(("0.0.0.0", PUERTO_HTTPS), Manejador), *certs))
            except (OSError, ssl.SSLError) as e:
                avisar(f"Aviso: no se pudo abrir HTTPS en {PUERTO_HTTPS}: {e}")
                certs = None
    for s in servidores:
        threading.Thread(target=s.serve_forever, daemon=True, name=f"srv-{s.server_address[1]}").start()
    return servidores, {"ip": ip, "puerto": PUERTO, "puerto_https": PUERTO_HTTPS if certs else None}


def detener(servidores):
    for s in servidores:
        try:
            s.shutdown()
        except Exception:
            pass
        try:
            s.server_close()
        except Exception:
            pass


def main():
    servidores, info = iniciar(lambda m: print("  " + m))
    ip = info["ip"]
    print("Grabadora en marcha")
    print(f"  En este PC:   http://localhost:{PUERTO}")
    if info["puerto_https"]:
        print(f"  En el iPad:   https://{ip}:{PUERTO_HTTPS}")
        print(f"  Certificado (solo la primera vez, abrir en Safari del iPad): http://{ip}:{PUERTO}/certificado")
    else:
        print(f"  En el iPad:   http://{ip}:{PUERTO}  (edita, pero no graba)")
    print("Pulsa Ctrl+C para detener.")
    sys.stdout.flush()
    try:
        while True:  # sleep corto: en Windows Ctrl+C no interrumpe un wait() sin límite
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        detener(servidores)


if __name__ == "__main__":
    main()
