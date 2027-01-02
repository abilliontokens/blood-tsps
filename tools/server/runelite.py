"""Run the private named R3 client against the same local TSPS world as Blood.

From client/: uv run --no-project python -B tools/server/runelite.py [--smoke]
Requires the sibling runelite/ R3-03 bundle, desktop JDK 21, and TSPS running.
Build tsps/runelite-gateway with gradlew installDist (JDK 17) first. TSPS_DIR
and R3_DIR override the sibling paths. Only use disposable local characters.
--smoke exits at the title screen; it does not submit account information.
"""
import argparse
import http.client
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager

WORKSPACE = Path(__file__).resolve().parents[3]
TSPS = Path(os.environ.get('TSPS_DIR', WORKSPACE / 'tsps')).resolve()
R3 = Path(os.environ.get('R3_DIR', WORKSPACE / 'runelite')).resolve()
HOST = '127.0.0.1'
# Client.java:1572,4136: param 15 selects the non-live port 40000 + world.
# Leave 43594 to the browser server and 43595 to R3's local config service.
GAME_PORT = 40001


def output(process, lines):
    for line in process.stdout:
        lines.put(line.rstrip())
        if line.startswith('RSProx target:'):
            # Only startup output is needed. Drain gateway logs without retaining player data.
            for _ in process.stdout:
                pass
            break
    lines.put(None)


@contextmanager
def child(command, cwd, env):
    with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, errors='replace') as process:
        lines = queue.Queue()
        reader = threading.Thread(target=output, args=(process, lines), daemon=True)
        reader.start()
        try:
            yield process, lines
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(8)
                except subprocess.TimeoutExpired:
                    process.kill()
            reader.join(3)


def receive(lines, deadline, stage):
    try:
        return lines.get(timeout=max(0, deadline - time.monotonic()) if deadline else None)
    except queue.Empty:
        raise SystemExit(f'Timed out waiting for {stage}') from None


@contextmanager
def gateway(java, folder):
    lib = TSPS / 'runelite-gateway/build/install/tsps-gateway/lib'
    if not lib.is_dir():
        raise SystemExit('Build runelite-gateway with gradlew installDist first')
    conn = http.client.HTTPConnection(HOST, 43594, timeout=5)
    try:
        conn.request('GET', '/gateway/jav_config.ws')
        res = conn.getresponse()
        if res.status != 200 or not re.search(rb'(?m)^param=25=243(?:\.1)?\r?$', res.read()):
            raise SystemExit('Expected a revision-243 TSPS server on 127.0.0.1:43594')
    except OSError as exc:
        raise SystemExit(f'Start the TSPS server on 127.0.0.1:43594 first: {exc}') from exc
    finally:
        conn.close()
    env = dict(os.environ, GATEWAY_PORT=str(GAME_PORT), GATEWAY_BIND_HOST=HOST,
               WEBSOCKET_PORT='43594', PUBLIC_HOST=HOST, GATEWAY_LOGIN_HTTP_PORT='0')
    with child([java, '-cp', lib / '*', 'gateway.MainKt'], TSPS, env) as (process, lines):
        deadline = time.monotonic() + 90
        while True:
            line = receive(lines, deadline, 'the TSPS gateway')
            if line is None:
                raise SystemExit(f'Gateway exited during startup ({process.wait()})')
            if line.startswith('RSProx target:'):
                break
            print(line, flush=True)
        # The gateway publishes the public modulus at startup. Never open its key file.
        match = re.search(rf'game_server_port {GAME_PORT}, revision 243(?:\.1)?, modulus ([0-9a-f]{{256}})$', line)
        if not match:
            raise SystemExit('Unexpected gateway target; check revision, port and public key format')
        public = folder / 'modulus.txt'
        public.write_text(match[1], encoding='ascii')
        yield public


def run_client(r3, base, java, folder, public, smoke):
    config = r3.config(R3 / 'r3/named.json', 'named')
    jars, entry = r3.select(config)
    jars[36], _ = r3.prepare(jars[36], r3.sha(jars[36].read_bytes()), 'named', folder, public)
    env = base.isolated(folder, java)
    # Rebuild only the observer in the disposable profile. Keep the same single
    # allowed loopback game destination and run all of its route self-checks.
    source = (R3 / 'r3/R3Main.java').read_text(encoding='utf-8')
    base.require(source.count('43594') == 4, 'Unexpected R3 observer; check the port contract')
    observer = folder / 'R3Main.java'
    observer.write_text(source.replace('43594', str(GAME_PORT)), encoding='utf-8')
    cp = os.pathsep.join(map(str, jars))
    subprocess.run([java.with_name('javac' + java.suffix), '-proc:none', '-encoding', 'UTF-8',
                    '-cp', cp, observer], cwd=folder, env=env, check=True)
    base.require(config['world'] == 1 and base.PARAMS[15] == '0', 'Unexpected R3 world contract')
    base.PARAMTEXT = ''.join(f'{k}={v}\n' for k, v in (base.PARAMS | {15: '1'}).items())
    (folder / 'params.properties').write_text(base.PARAMTEXT, encoding='ascii')
    r3.save(folder / 'rt.json', dict(props={'runelite.discord.enable': False}, sysProps={}))
    props = {'r3.entry': entry, 'r3.archive': jars[36].name, 'user.home': env['HOME'],
             'java.io.tmpdir': env['TMP'], 'java.util.prefs.userRoot': folder / 'prefs',
             'runelite.rtconf': folder / 'rt.json', 'java.security.manager': 'allow',
             'java.net.preferIPv4Stack': 'true', 'java.net.useSystemProxies': 'false',
             'runelite.http-service.url': base.BASE + 'api/', 'runelite.ws.url': base.BASE + 'disabled/ws',
             'runelite.session.url': base.BASE + 'disabled/session', 'runelite.static.url': base.BASE + 'disabled/static',
             'https.proxyHost': HOST, 'https.proxyPort': '43595', 'http.nonProxyHosts': HOST}
    cmd = [java, '-Xmx768m', *(f'-D{k}={v}' for k, v in props.items()),
           '-cp', cp + os.pathsep + str(folder), 'R3Main', 'launch']
    server = r3.serve(config, True)
    try:
        base.verify_http(config)
        print('Starting RuneLite. Use a disposable TSPS character only.', flush=True)
        with child(cmd, folder, env) as (process, lines):
            markers = {}
            deadline = time.monotonic() + 150
            while True:
                line = receive(lines, deadline, 'RuneLite title screen')
                if line is None:
                    break
                if line.startswith('R3|'):
                    _, key, value = line.split('|', 2)
                    markers[key] = value
                    print(line, flush=True)
                elif line.startswith('error_game_') or 'ERROR injected-client - Client error' in line:
                    raise SystemExit('RuneLite engine failed: ' + line.split(' ', 1)[0])
                if deadline and markers.get('loginScreenState') == 'true' and markers.get('ready') == 'launch':
                    base.require(markers.get('guardChecks') == '7' and markers.get('gameRoute') == 'loopback-requested',
                                 'Missing R3 guard or route evidence')
                    print('TSPS title screen reached. Review the first-run terms in RuneLite.', flush=True)
                    if smoke:
                        return
                    deadline = None
            if process.wait() or markers.get('enteredWorld') != 'true':
                raise SystemExit('RuneLite closed without confirmed world entry')
    finally:
        server.shutdown()
        server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--smoke', action='store_true')
    args = parser.parse_args()
    subprocess.run([sys.executable, '-B', 'tools/verify.py', '--checksums-only'], cwd=R3, check=True)
    sys.path.insert(0, str(R3))
    from r2 import run as base
    from r3 import run as r3
    java = base.desktop_java()
    with tempfile.TemporaryDirectory(prefix='tsps-r3-') as tmp:
        folder = Path(tmp)
        with gateway(java, folder) as public:
            run_client(r3, base, java, folder, public, args.smoke)


if __name__ == '__main__':
    main()
