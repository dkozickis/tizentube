"""Package the Tizen 10 single-app Household YouTube Cobalt widget."""
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

W = '{http://www.w3.org/ns/widgets}'
T = '{http://tizen.org/ns/widgets}'
ET.register_namespace('', W[1:-1])
ET.register_namespace('tizen', T[1:-1])
APP_VERSION = '2.2.0'
DEFAULT_NATIVE_ID = 'com.samsung.tv.cobalt-app-test'
here = Path(__file__).parent

if len(sys.argv) < 3:
    raise SystemExit('Usage: package.py <service-build.wgt> <out-dir> --proxy-host <TV_IP> [--native-id <id>]')

out = Path(sys.argv[2])
proxy_host = None
native_id = DEFAULT_NATIVE_ID
args = sys.argv[3:]
i = 0
while i < len(args):
    if args[i] == '--proxy-host' and i + 1 < len(args):
        proxy_host = args[i + 1].strip()
        i += 2
    elif args[i] == '--native-id' and i + 1 < len(args):
        native_id = args[i + 1].strip()
        i += 2
    elif args[i] == '--single-app':
        # Single-app is the sole packaging mode for Tizen 10; keep flag as no-op for CLI compatibility.
        i += 1
    else:
        raise SystemExit(f'Unknown argument: {args[i]}')

if not proxy_host:
    raise SystemExit('Missing required --proxy-host <TV_IP> (Tizen 10 requires the TV static LAN/VLAN IP)')
if proxy_host in ('127.0.0.1', '127.0.0.2', 'localhost'):
    raise SystemExit(f'Invalid --proxy-host {proxy_host!r}: Tizen 10 blocks loopback proxy hosts; pass the TV static IP')
if not native_id:
    raise SystemExit('Invalid --native-id: must be non-empty')


def ensure_privileges(root, names):
    existing = {el.get('name') for el in root.findall(T + 'privilege')}
    for name in names:
        full = 'http://tizen.org/privilege/' + name
        if full not in existing:
            ET.SubElement(root, T + 'privilege', {'name': full})
            existing.add(full)


def configure_cobalt_metadata(root, dial_name):
    for entry in list(root.findall(T + 'metadata')):
        if entry.get('key', '').endswith('/prelaunch.support'):
            root.remove(entry)
    native_meta = next(
        m for m in root.findall(T + 'metadata') if m.get('key', '').endswith('/nativeID')
    )
    native_meta.set('value', native_id)
    userdata = next(
        m for m in root.findall(T + 'metadata') if m.get('key', '').endswith('/native.userdata')
    )
    userdata.set(
        'value',
        userdata.get('value')
        .replace('https://www.youtube.com/tv', f'http://{proxy_host}:18101/household-start')
        .replace('127.0.0.2:8101', f'{proxy_host}:18101')
        .replace('--dial_name=TizenTube', f'--dial_name={dial_name}'),
    )


out.mkdir(parents=True, exist_ok=True)
with ZipFile(sys.argv[1]) as z:
    files = {name: z.read(name) for name in z.namelist()}

root = ET.fromstring(files['config.xml'])
root.set('version', APP_VERSION)
configure_cobalt_metadata(root, 'HouseholdYouTube')
ensure_privileges(root, ('filesystem.read', 'filesystem.write'))
for name in ('isrg-root-x1.pem', 'isrg-root-x2.pem'):
    files['service/dist/' + name] = (here / name).read_bytes()
root.find(W + 'name').text = 'Household YouTube'

for icon in root.findall(W + 'icon'):
    old_name = icon.get('src')
    shape = {'icon.png': 'square', 'icon_16b9.png': 'wide'}[old_name]
    name = f'home-{shape}.png'
    icon.set('src', name)
    del files[old_name]
    files[name] = (here / 'icons' / name).read_bytes()

files['config.xml'] = ET.tostring(root, encoding='utf-8', xml_declaration=True)
pkg_path = out / f'Household-YouTube-Cobalt-{APP_VERSION}-{proxy_host}.wgt'
with ZipFile(pkg_path, 'w') as z:
    for name in sorted(files):
        z.writestr(ZipInfo(name, (2020, 1, 1, 0, 0, 0)), files[name], compress_type=ZIP_DEFLATED)
print(pkg_path)
