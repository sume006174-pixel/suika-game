"""キャッシュ残りを防ぐCache-Controlヘッダ付き開発サーバー (IPv4 0.0.0.0 & IPv6 :: デュアルスタック :5173)"""
import os
import socket
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

os.chdir(os.path.dirname(os.path.abspath(__file__)))

class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

class DualStackServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6
    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        return super().server_bind()

def get_lan_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('8.8.8.8', 80))
            return s.getsockname()[0]
    except Exception:
        return '127.0.0.1'

if __name__ == '__main__':
    try:
        srv = DualStackServer(('::', 5173), NoCacheHandler)
    except Exception:
        srv = ThreadingHTTPServer(('0.0.0.0', 5173), NoCacheHandler)
    print(f'Serving on http://0.0.0.0:5173 and [::]:5173 (LAN: http://{get_lan_ip()}:5173/)', flush=True)
    srv.serve_forever()
