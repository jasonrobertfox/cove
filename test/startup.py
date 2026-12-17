"""Run against an executable without a browser or internet dependency."""
import json
import os
from pathlib import Path
from http.client import HTTPConnection
from urllib.parse import urlsplit
import subprocess
import tempfile
import sys
import time

exe = Path(sys.argv[1] if len(sys.argv)>1 else
           'target/release/cove' + ('.exe' if os.name == 'nt' else '')).resolve()
with tempfile.TemporaryDirectory() as temp:
    profile = Path(temp) / "private"
    args = [str(exe), "--headless", "--data-dir", str(profile), "--local-port", "31768"]
    previous = None
    for _ in range(2):
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL)
        try:
            for _ in range(500):
                assert proc.poll() is None, "Process exited early"
                session = profile / "session"
                if session.exists() and session.stat().st_size:
                    break
                time.sleep(.1)
            uri = urlsplit(session.read_text())
            assert uri.hostname == '127.0.0.1' and len(uri.fragment) == 43
            base = 'http://' + uri.netloc
            def request(path, token=uri.fragment, host=uri.netloc, origin=base, method="POST"):
                conn = HTTPConnection('127.0.0.1', uri.port, timeout=12)
                headers = {'X-Cove': token, 'Host':host, 'Origin':origin, 'Content-Type':'application/json'}
                conn.request(method, path, '{}' if method == 'POST' else '', headers)
                res = conn.getresponse()
                body = res.read()
                conn.close()
                return res.status, body
            assert request('/api/info', token='wrong')[0] == 401
            assert request('/api/info', origin='http://example.org')[0] == 403
            assert request('/api/info', host='example.org')[0] == 403
            assert b'Opening Cove' in request('/', method='GET')[1]
            assert b'Join your friends' in request('/app.mjs', method='GET')[1]
            assert b'Lucide' in request('/notices.txt', method='GET')[1]
            assert request('/cove.sqlite3', method='GET')[0] == 404
            info = json.loads(request('/api/info')[1])
            assert info['url'].startswith('cove:') and info['vault'] is None
            if previous:
                old_url, old_token = previous
                assert old_url == info['url']
                assert request('/api/info', token=old_token)[0] == 401
            previous = (info['url'], uri.fragment)
            subprocess.run(args, check=True, stdout=subprocess.DEVNULL, timeout=15)
            assert request('/api/quit')[0] == 200
            assert proc.wait(timeout=15) == 0
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
print("PASS packaged app startup, access controls, asset embedding, single instance and restart")
