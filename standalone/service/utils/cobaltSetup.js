const { writeFileSync, readFileSync, existsSync, statSync, mkdirSync, readdirSync, chmodSync } = require('fs');
const { pki, md, asn1 } = require('node-forge');
const { createHash } = require('crypto');
const { join } = require('path');
const ogPath = '/usr/apps/com.samsung.tv.cobalt/content/app/cobalt/content';
const oldTizenPath = '/usr/apps/com.samsung.tv.cobalt/content/data';
const newPath = '/home/owner/share/tizentube-content';

function copyRecursiveSync(src, dest) {
    const exists = existsSync(src);
    const stats = exists && statSync(src);
    const isDirectory = exists && stats.isDirectory();

    if (isDirectory) {
        if (!existsSync(dest)) {
            mkdirSync(dest, { recursive: true });
        }
        readdirSync(src).forEach(function (childItemName) {
            copyRecursiveSync(join(src, childItemName), join(dest, childItemName));
        });
    } else {
        writeFileSync(dest, readFileSync(src));
    }
}

function safeChmod(targetPath, mode) {
    try { chmodSync(targetPath, mode); } catch (_) {}
}

function copyCobaltContent() {
    const pathToUse = existsSync(ogPath) ? ogPath : (existsSync(oldTizenPath) ? oldTizenPath : null);
    if (!pathToUse || !existsSync(pathToUse)) return false;
    try {
        if (!existsSync(join(newPath, 'ssl', 'certs'))) {
            copyRecursiveSync(pathToUse, newPath);
        }
        safeChmod(newPath, 0o755);
        safeChmod(join(newPath, 'ssl'), 0o755);
        safeChmod(join(newPath, 'ssl', 'certs'), 0o755);
        return true;
    } catch (err) {
        return false;
    }
}

const MIN_VALID_EPOCH_MS = 1735689600000; // 2025-01-01T00:00:00Z

function createX509Certificate() {
    try {
        if (Date.now() < MIN_VALID_EPOCH_MS) {
            return false;
        }
        if (existsSync('/home/owner/share/tizentube-ca.crt') && existsSync('/home/owner/share/tizentube-ca.key')) {
            const existing = pki.certificateFromPem(readFileSync('/home/owner/share/tizentube-ca.crt', 'utf8'));
            if (existing.validity && existing.validity.notBefore &&
                existing.validity.notBefore.getTime() >= MIN_VALID_EPOCH_MS) {
                return existing;
            }
        }
        const keys = pki.rsa.generateKeyPair(2048);
        const caCert = pki.createCertificate();

        caCert.publicKey = keys.publicKey;
        caCert.serialNumber = '01';
        caCert.validity.notBefore = new Date();
        caCert.validity.notAfter = new Date();
        caCert.validity.notAfter.setFullYear(caCert.validity.notBefore.getFullYear() + 10);

        const attrs = [
            { name: 'commonName', value: 'TizenTube Proxy CA' }
        ];
        caCert.setSubject(attrs);
        caCert.setIssuer(attrs);

        caCert.setExtensions([
            { name: 'basicConstraints', cA: true, critical: true },
            { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
            { name: 'subjectKeyIdentifier' }
        ]);

        caCert.sign(keys.privateKey, md.sha256.create());

        // Convert to PEM format
        const caPemCert = pki.certificateToPem(caCert);
        const caPemPrivateKey = pki.privateKeyToPem(keys.privateKey);

        writeFileSync('/home/owner/share/tizentube-ca.crt', caPemCert);
        writeFileSync('/home/owner/share/tizentube-ca.key', caPemPrivateKey);
        return caCert;
    } catch (err) {
        return false;
    }
}

function getCaSubjectHashes(ca) {
    const commonName = ca.subject.attributes.find(attribute => attribute.name === 'commonName').value;
    const encodedName = (value, outerSequence) => {
        const oid = asn1.create(
            asn1.Class.UNIVERSAL,
            asn1.Type.OID,
            false,
            asn1.oidToDer('2.5.4.3').getBytes()
        );
        const text = asn1.create(
            asn1.Class.UNIVERSAL,
            asn1.Type.UTF8,
            false,
            value
        );
        const attribute = asn1.create(
            asn1.Class.UNIVERSAL,
            asn1.Type.SEQUENCE,
            true,
            [oid, text]
        );
        const set = asn1.create(
            asn1.Class.UNIVERSAL,
            asn1.Type.SET,
            true,
            [attribute]
        );
        const name = outerSequence
            ? asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [set])
            : set;
        return Buffer.from(asn1.toDer(name).getBytes(), 'binary');
    };
    const der = encodedName(commonName, true);
    const canonicalSubject = encodedName(
        commonName.replace(/\s+/g, ' ').trim().toLowerCase(),
        false
    );
    const hashName = (algorithm, value) => {
        const hex = createHash(algorithm)
            .update(value)
            .digest()
            .readUInt32LE(0)
            .toString(16);
        return ('00000000' + hex).slice(-8);
    };
    return [
        hashName('sha1', canonicalSubject),
        hashName('md5', der)
    ];
}

function copyCertToCertFolder(ca, maxSlots = 5) {
    try {
        const certsDir = newPath + '/ssl/certs';

        const pem = pki.certificateToPem(ca);
        const hashes = getCaSubjectHashes(ca);

        let allHashesInstalled = true;

        for (const h of hashes) {
            let hashInstalled = false;

            for (let i = 0; i < maxSlots; i++) {
                const file = join(certsDir, `${h}.${i}`);
                try {
                    if (readFileSync(file, 'utf8') === pem) {
                        safeChmod(file, 0o644);
                        hashInstalled = true;
                        break;
                    }
                } catch {
                    writeFileSync(file, pem, { mode: 0o644 });
                    safeChmod(file, 0o644);
                    hashInstalled = true;
                    break;
                }
            }

            if (!hashInstalled) allHashesInstalled = false;
        }

        return allHashesInstalled;
    } catch (err) {
        return false;
    }
}

function checkAndSetupCobaltContent() {
    if (!copyCobaltContent()) {
        return false;
    }

    const caCert = createX509Certificate();
    if (!caCert) {
        return false;
    }

    return copyCertToCertFolder(caCert);
}

function getCaDiag() {
    const sslDir = join(newPath, 'ssl');
    const certsDir = join(sslDir, 'certs');
    let sslEntries = [];
    let dirMode = '';
    try { sslEntries = readdirSync(sslDir).slice(0, 16); } catch (_) {}
    try { dirMode = (statSync(certsDir).mode & 0o777).toString(8); } catch (_) {}
    try {
        if (!existsSync('/home/owner/share/tizentube-ca.crt')) {
            return { caHashPresent: false, caNotBefore: 0, caNotAfter: 0, dirMode, certMode: '', sslEntries };
        }
        const ca = pki.certificateFromPem(readFileSync('/home/owner/share/tizentube-ca.crt', 'utf8'));
        const [sha1Hash] = getCaSubjectHashes(ca);
        const sha1File = join(certsDir, `${sha1Hash}.0`);
        let certMode = '';
        try { certMode = (statSync(sha1File).mode & 0o777).toString(8); } catch (_) {}
        return {
            caHashPresent: existsSync(sha1File),
            caNotBefore: ca.validity && ca.validity.notBefore ? ca.validity.notBefore.getTime() : 0,
            caNotAfter: ca.validity && ca.validity.notAfter ? ca.validity.notAfter.getTime() : 0,
            dirMode,
            certMode,
            sslEntries
        };
    } catch (_) {
        return { caHashPresent: false, caNotBefore: 0, caNotAfter: 0, dirMode, certMode: '', sslEntries };
    }
}

checkAndSetupCobaltContent.isCaHashPresent = () => getCaDiag().caHashPresent;
checkAndSetupCobaltContent.getCaDiag = getCaDiag;
module.exports = checkAndSetupCobaltContent;