from http.server import HTTPServer,SimpleHTTPRequestHandler
import os
HTTPServer(("0.0.0.0", int(os.environ["PORT"])), SimpleHTTPRequestHandler).serve_forever()
