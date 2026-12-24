"""Check the unsigned widget against source files, XML relationships and pinned assets."""
import hashlib
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
archive = Path(sys.argv[1]).resolve()
with ZipFile(archive) as widget:
    assert widget.testzip() is None
    ns = {"w":"http://www.w3.org/ns/widgets", "t":"http://tizen.org/ns/widgets"}
    xml = ET.fromstring(widget.read("config.xml"))
    app, service = xml.find("t:application", ns), xml.find("t:service", ns)
    package = app.attrib["package"]
    assert re.fullmatch(r"[A-Za-z0-9]{10}",package)
    assert app.attrib["id"] == package+".TizenTubeStandalone"
    assert service.attrib["id"] == package+".StandaloneService"
    assert xml.find("w:name",ns).text == "Household YouTube"
    assert xml.find("w:content",ns).attrib["src"] in widget.namelist()
    service_file = service.find("t:content",ns).attrib["src"]
    compiled = widget.read(service_file)
    metadata = {m.attrib["key"]:m.attrib["value"] for m in xml.findall("t:metadata",ns)}
    assert metadata["http://samsung.com/tv/metadata/nativeID"]=="com.samsung.tv.cobalt-yt"
    assert "--proxy=http://127.0.0.2:8101" in metadata["http://samsung.com/tv/metadata/native.userdata"]
    for marker in [b"wgt-private",b"/_tizentube_household/",b"/device/v1/",b"boot.js",b"upstream.js"]:
        assert marker in compiled, marker
    assert b"@foxreis/tizentube/dist/userScript" not in compiled
    assert widget.read("service/dist/policy.js") == (root/"household/policy.js").read_bytes()
    assert widget.read("service/dist/browser.js") == (root/"household/browser.js").read_bytes()
    assert widget.read("service/dist/userScript.js") == (root/"dist/userScript.js").read_bytes()
    assert b"sponsor.ajay.app" in widget.read("service/dist/userScript.js")
    assert not {"author-signature.xml","signature1.xml"}.intersection(widget.namelist())
print("Verified unsigned Q70D package, app/service IDs, Cobalt launch metadata and embedded code.")
print(hashlib.sha256(archive.read_bytes()).hexdigest(), archive.name)
