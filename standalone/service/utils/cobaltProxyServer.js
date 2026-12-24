"use strict";

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const forge = require('node-forge');
const url = require('url');

const proxyPort = 18101;
const MIN_VALID_EPOCH_MS = 1735689600000; // 2025-01-01T00:00:00Z (cold-boot 1970 clock guard)
const household = require('../../../household/bridge');
const telemetry = {
    startHits: 0,
    connectCount: 0,
    mitmCount: 0,
    tlsOk: 0,
    connectHosts: [],
    mitmHosts: [],
    tlsErrors: 0,
    lastTlsError: '',
    tvHits: 0,
    lastTvStatus: 0,
    lastTvContentType: '',
    tvInjected: 0,
    tvInjectErrors: 0,
    apiBrowse: 0,
    bridgeHits: { boot: 0, upstream: 0, state: 0, status: 0, observe: 0, other: 0 },
    upstreamErrors: 0,
    lastUpstreamError: '',
    mitmReady: false,
    mitmError: '',
    mitmDiag: null,
    certInfo: null
};
function touchHousehold() {
    if (household && typeof household.touch === 'function') {
        try { household.touch(); } catch (_) {}
    }
}
function trackHost(list, host, cap) {
    if (host && list.indexOf(host) === -1 && list.length < cap) list.push(host);
}

function localAddresses() {
    const out = { '127.0.0.1': true, '127.0.0.2': true, '::1': true };
    try {
        const ifaces = os.networkInterfaces();
        Object.keys(ifaces).forEach(name => {
            (ifaces[name] || []).forEach(info => {
                if (info && info.address) out[info.address] = true;
            });
        });
    } catch (_) {}
    return out;
}
function normalizeAddr(addr) {
    if (!addr) return '';
    return addr.indexOf('::ffff:') === 0 ? addr.slice(7) : addr;
}
function isLocalAddr(addr) {
    const clean = normalizeAddr(addr);
    if (!clean) return false;
    if (clean === '::1' || clean.indexOf('127.') === 0) return true;
    return Boolean(localAddresses()[clean]);
}
function isLocalProxyHost(hostHeader, port) {
    if (!hostHeader) return false;
    const suffix = ':' + (port || proxyPort);
    if (hostHeader.slice(-suffix.length) !== suffix) return false;
    let host = hostHeader.slice(0, -suffix.length).toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    return host === 'localhost' || host === 'tizentube' || isLocalAddr(host);
}

function isBlockedYouTubeWebHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
    if (!h) return false;
    if (h === 'youtu.be' || h === 'www.youtu.be' ||
        h === 'youtube-nocookie.com' || h.endsWith('.youtube-nocookie.com')) {
        return true;
    }
    return (
        h === 'm.youtube.com' ||
        h === 'music.youtube.com' ||
        h === 'kids.youtube.com' ||
        h === 'studio.youtube.com' ||
        h === 'gaming.youtube.com' ||
        h === 'tv.youtube.com'
    );
}

function startServer(options) {
    const opts = options || {};
    const shareDir = opts.shareDir || '/home/owner/share';
    const listenPort = opts.port !== undefined ? opts.port : proxyPort;
    const listenHost = opts.host || '0.0.0.0';
    const prepareFn = typeof opts.prepare === 'function' ? opts.prepare : null;
    const getPlayerState = typeof opts.getPlayerState === 'function' ? opts.getPlayerState : null;
    const launchStatusFn = typeof opts.launchStatus === 'function' ? opts.launchStatus : () => household.launchStatus();
    const upstreamRequestFn = typeof opts.upstreamRequest === 'function' ? opts.upstreamRequest : null;
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    let caPem = '';
    let caSha256 = '';
    let caCertificate = null;
    let caPrivateKey = null;

    function createHostCertificate(hostname) {
        const now = nowFn();
        if (now < MIN_VALID_EPOCH_MS) {
            throw new Error('clock_not_synced');
        }
        const cachePath = path.join(shareDir, 'tizentube-host-' + hostname + '.json');
        try {
            if (fs.existsSync(cachePath)) {
                const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                if (cached && cached.certVer === 3 && cached.leafOnly === true && cached.caSha256 === caSha256 && cached.key && cached.cert &&
                    Number(cached.notBefore) >= MIN_VALID_EPOCH_MS &&
                    Number(cached.notBefore) <= now &&
                    Number(cached.notAfter) > now + 30 * 24 * 60 * 60 * 1000) {
                    if (hostname === 'www.youtube.com') {
                        try {
                            const parsedCert = forge.pki.certificateFromPem(cached.cert);
                            telemetry.certInfo = {
                                cached: true,
                                leafOnly: true,
                                notBefore: parsedCert.validity.notBefore.getTime(),
                                notAfter: parsedCert.validity.notAfter.getTime(),
                                now,
                                serial: parsedCert.serialNumber
                            };
                        } catch (_) {}
                    }
                    return { key: cached.key, cert: cached.cert };
                }
            }
        } catch (_) {}

        const keys = forge.pki.rsa.generateKeyPair(2048);
        const certificate = forge.pki.createCertificate();

        certificate.publicKey = keys.publicKey;
        certificate.serialNumber = '01' + crypto.randomBytes(8).toString('hex');
        certificate.validity.notBefore = new Date(now - 24 * 60 * 60 * 1000);
        certificate.validity.notAfter = new Date(
            now + 365 * 24 * 60 * 60 * 1000
        );

        certificate.setSubject([{ name: 'commonName', value: hostname }]);
        certificate.setIssuer(caCertificate.subject.attributes);
        certificate.setExtensions([
            { name: 'basicConstraints', cA: false, critical: true },
            {
                name: 'keyUsage',
                digitalSignature: true,
                keyEncipherment: true,
                critical: true
            },
            { name: 'extKeyUsage', serverAuth: true },
            {
                name: 'subjectAltName',
                altNames: [{ type: 2, value: hostname }]
            },
            { name: 'subjectKeyIdentifier' },
            {
                name: 'authorityKeyIdentifier',
                keyIdentifier: caCertificate.generateSubjectKeyIdentifier().getBytes()
            }
        ]);

        certificate.sign(caPrivateKey, forge.md.sha256.create());

        // Send leaf certificate only (RFC 8446 §4.4.2): the root CA is already
        // installed in Cobalt's trust store, and omitting it keeps Server Flight 1
        // under 1448B TCP MSS (~1250B vs ~2088B).
        const pair = {
            key: forge.pki.privateKeyToPem(keys.privateKey),
            cert: forge.pki.certificateToPem(certificate)
        };
        if (hostname === 'www.youtube.com') {
            telemetry.certInfo = {
                cached: false,
                leafOnly: true,
                notBefore: certificate.validity.notBefore.getTime(),
                notAfter: certificate.validity.notAfter.getTime(),
                now: Date.now(),
                serial: certificate.serialNumber
            };
        }
        try {
            fs.writeFileSync(cachePath, JSON.stringify({
                certVer: 3,
                leafOnly: true,
                caSha256,
                notBefore: certificate.validity.notBefore.getTime(),
                notAfter: certificate.validity.notAfter.getTime(),
                key: pair.key,
                cert: pair.cert
            }));
        } catch (_) {}
        return pair;
    }

    function tunnel(hostname, port, clientSocket, initialData) {
        const targetSocket = net.connect(port, hostname, () => {
            clientSocket.write(
                'HTTP/1.1 200 Connection Established\r\n\r\n'
            );

            if (initialData.length) {
                targetSocket.write(initialData);
            }

            clientSocket.pipe(targetSocket);
            targetSocket.pipe(clientSocket);
        });

        targetSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => targetSocket.destroy());
    }

    let ytTlsWWW = null;
    let ytTls = null;
    let mitmReady = false;
    let mitmError = '';
    let warming = false;
    let serverClosed = false;
    const pendingMitm = [];
    telemetry.mitmReady = false;
    telemetry.mitmError = '';

    function completeMitm(hostname, port, clientSocket, initialData, reqHeaders) {
        telemetry.mitmCount++;
        trackHost(telemetry.mitmHosts, hostname, 8);
        const tlsServer = hostname === 'www.youtube.com' ? ytTlsWWW : ytTls;
        const tlsAddr = tlsServer && typeof tlsServer.address === 'function' ? tlsServer.address() : null;
        if (!tlsAddr || !tlsAddr.port) {
            try { clientSocket.destroy(); } catch (_) {}
            return;
        }
        const diag = {
            host: hostname,
            remote: normalizeAddr(clientSocket.remoteAddress),
            initLen: initialData ? initialData.length : 0,
            r0: clientSocket.bytesRead,
            w0: clientSocket.bytesWritten,
            trace: [],
            cEnd: false,
            sEnd: false
        };
        telemetry.mitmDiag = diag;
        touchHousehold();
        try { clientSocket.setNoDelay(true); } catch (_) {}
        const backend = net.connect(tlsAddr.port, '127.0.0.1', () => {
            try { backend.setNoDelay(true); } catch (_) {}
            if (clientSocket.destroyed) {
                try { backend.destroy(); } catch (_) {}
                return;
            }
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            diag.r1 = clientSocket.bytesRead;
            diag.w1 = clientSocket.bytesWritten;
            if (initialData && initialData.length) {
                if (diag.trace.length < 8) {
                    diag.trace.push('I:' + initialData.length + ':' + initialData.slice(0, 6).toString('hex'));
                }
                backend.write(initialData);
            }
            clientSocket.on('data', chunk => {
                if (diag.trace.length < 8) {
                    diag.trace.push('C:' + chunk.length + ':' + chunk.slice(0, 6).toString('hex'));
                }
            });
            backend.on('data', chunk => {
                if (diag.trace.length < 8) {
                    diag.trace.push('S:' + chunk.length + ':' + chunk.slice(0, 6).toString('hex'));
                }
            });
            clientSocket.once('end', () => { diag.cEnd = true; });
            backend.once('end', () => { diag.sEnd = true; });
            clientSocket.pipe(backend);
            backend.pipe(clientSocket);
        });
        clientSocket.once('close', hadErr => {
            diag.closed = true;
            diag.hadErr = Boolean(hadErr);
            diag.rClose = clientSocket.bytesRead;
            diag.wClose = clientSocket.bytesWritten;
            try { if (!backend.destroyed) backend.destroy(); } catch (_) {}
        });
        backend.once('close', () => {
            try { if (!clientSocket.destroyed) clientSocket.destroy(); } catch (_) {}
        });
        backend.on('error', err => {
            diag.bErr = (err && (err.code || err.message)) || 'backend error';
            try { clientSocket.destroy(); } catch (_) {}
        });
        clientSocket.on('error', err => {
            diag.cErr = (err && (err.code || err.message)) || 'client error';
            try { backend.destroy(); } catch (_) {}
        });
    }

    function failWarm(err) {
        warming = false;
        mitmReady = false;
        mitmError = (err && (err.code || err.message)) || 'mitm init error';
        telemetry.mitmReady = false;
        telemetry.mitmError = mitmError;
        while (pendingMitm.length) {
            const entry = pendingMitm.shift();
            if (!entry.cancelled && entry.socket && !entry.socket.destroyed) {
                try { entry.socket.destroy(); } catch (_) {}
            }
        }
        if (!serverClosed) {
            proxyServer.emit('mitmError', err instanceof Error ? err : new Error(mitmError));
        }
    }

    function scheduleWarm() {
        if (mitmReady || warming || mitmError || serverClosed) return;
        warming = true;
        setImmediate(() => {
            if (serverClosed) return;
            try {
                if (nowFn() < MIN_VALID_EPOCH_MS) {
                    return failWarm(new Error('clock_not_synced'));
                }
                if (prepareFn) prepareFn();
                caPem = fs.readFileSync(opts.caCertPath || path.join(shareDir, 'tizentube-ca.crt'), 'utf8');
                caSha256 = crypto.createHash('sha256').update(caPem).digest('hex');
                caCertificate = forge.pki.certificateFromPem(caPem);
                caPrivateKey = forge.pki.privateKeyFromPem(
                    fs.readFileSync(opts.caKeyPath || path.join(shareDir, 'tizentube-ca.key'), 'utf8')
                );
            } catch (err) {
                return failWarm(err);
            }
            setImmediate(() => {
                if (serverClosed) return;
                try {
                    const ytCertWWW = createHostCertificate('www.youtube.com');
                    ytTlsWWW = createMitmServer('www.youtube.com', ytCertWWW);
                } catch (err) {
                    return failWarm(err);
                }
                setImmediate(() => {
                    if (serverClosed) return;
                    try {
                        const ytCert = createHostCertificate('youtube.com');
                        ytTls = createMitmServer('youtube.com', ytCert);
                        let listeningCount = 0;
                        const onTlsListening = () => {
                            if (serverClosed) return;
                            listeningCount++;
                            if (listeningCount < 2) return;
                            warming = false;
                            mitmReady = true;
                            mitmError = '';
                            telemetry.mitmReady = true;
                            telemetry.mitmError = '';
                            proxyServer.emit('mitmReady');
                            while (pendingMitm.length) {
                                const entry = pendingMitm.shift();
                                if (entry.cleanup) entry.cleanup();
                                if (!entry.cancelled && entry.socket && !entry.socket.destroyed) {
                                    completeMitm(entry.hostname, entry.port, entry.socket, entry.initialData, entry.reqHeaders);
                                }
                            }
                        };
                        ytTlsWWW.once('error', failWarm);
                        ytTls.once('error', failWarm);
                        ytTlsWWW.listen(0, '127.0.0.1', onTlsListening);
                        ytTls.listen(0, '127.0.0.1', onTlsListening);
                    } catch (err) {
                        failWarm(err);
                    }
                });
            });
        });
    }

    function mitm(hostname, port, clientSocket, initialData, reqHeaders) {
        if (mitmError) {
            try { clientSocket.destroy(); } catch (_) {}
            return;
        }
        if (mitmReady) {
            return completeMitm(hostname, port, clientSocket, initialData, reqHeaders);
        }
        const entry = {
            hostname,
            port,
            socket: clientSocket,
            initialData,
            reqHeaders,
            cancelled: false,
            cleanup: null
        };
        const onDrop = () => { entry.cancelled = true; };
        clientSocket.once('close', onDrop);
        clientSocket.once('error', onDrop);
        entry.cleanup = () => {
            clientSocket.removeListener('close', onDrop);
            clientSocket.removeListener('error', onDrop);
        };
        pendingMitm.push(entry);
        scheduleWarm();
    }

    function createMitmServer(hostname, certPair) {
        const tlsServer = new tls.Server({
            key: certPair.key,
            cert: certPair.cert,
            minVersion: 'TLSv1.2',
            ALPNProtocols: ['http/1.1'],
            handshakeTimeout: 30000
        });

        const httpServer = http.createServer((request, response) => {
            const port = (request.socket && request.socket._ttTargetPort) || 443;
            let targetRequest = null;
            request.on('error', () => { if (targetRequest) targetRequest.destroy(); });
            response.on('error', () => {});
            response.on('close', () => {
                if (targetRequest && !response.writableEnded) targetRequest.destroy();
            });
            if (request.url.startsWith('/_tizentube_household/')) {
                const op = (request.url.split('/')[3] || '').replace(/\.js$/, '');
                telemetry.bridgeHits[op in telemetry.bridgeHits ? op : 'other']++;
            }
            if (household.serve(request, response)) return;
            if (/^\/youtubei\/v1\/(browse|search)(?:[/?]|$)/.test(request.url)) {
                telemetry.apiBrowse++;
            }
            const isTvPath =
                request.url === '/tv' ||
                request.url.startsWith('/tv?') || request.url === '/tv/' || request.url.startsWith('/tv/?');
            if (isTvPath) {
                telemetry.tvHits++;
                touchHousehold();
            }

            const page = isTvPath ? household.prepare() : null;
            if (page && page.waiting) {
                response.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
                response.end(page.waiting);
                return;
            }
            const reqHeaders = Object.assign({}, request.headers);

            if (isTvPath) {
                reqHeaders['accept-encoding'] = 'identity';
                delete reqHeaders['if-none-match'];
                delete reqHeaders['if-modified-since'];
            }

            const doUpstream = upstreamRequestFn || ((reqOpts, cb) => https.request(reqOpts, cb));

            targetRequest = doUpstream({
                hostname,
                port,
                method: request.method,
                path: request.url,
                headers: reqHeaders,
                servername: hostname,
                rejectUnauthorized: true,
                maxHeaderSize: 1024 * 1024
            }, targetResponse => {
                targetResponse.on('error', () => response.destroy());
                const headers = Object.assign({}, targetResponse.headers);
                const isHtml = /text\/html/i.test(headers['content-type'] || '');
                if (isTvPath) {
                    telemetry.lastTvStatus = targetResponse.statusCode || 0;
                    telemetry.lastTvContentType = String(headers['content-type'] || '').split(';')[0];
                }

                // Fail closed: never pipe uninjected YouTube HTML on non-/tv paths (e.g. /, /watch, /shorts/*).
                if (!isTvPath && isHtml) {
                    targetResponse.resume();
                    response.writeHead(302, {
                        Location: 'https://www.youtube.com/tv#/browse?c=FEsubscriptions',
                        'Cache-Control': 'no-store',
                        Connection: 'close'
                    });
                    return response.end();
                }

                if (!isTvPath || targetResponse.statusCode !== 200 || !isHtml) {
                    response.writeHead(
                        targetResponse.statusCode,
                        headers
                    );

                    return targetResponse.pipe(response);
                }

                delete headers['content-security-policy'];
                delete headers['content-security-policy-report-only'];
                headers['content-security-policy'] = [
                    "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
                    'img-src * https://dearrow-thumb.ajay.app data: blob:',
                    'media-src * data: blob:',
                    "script-src * https://cdn.jsdelivr.net https://sponsor.ajay.app data: blob: 'unsafe-inline' 'unsafe-eval'",
                    "style-src * data: blob: 'unsafe-inline'",
                    'connect-src * https://cdn.jsdelivr.net https://sponsor.ajay.app https://dearrow-thumb.ajay.app',
                    'font-src * data:'
                ].join('; ');

                const chunks = [];

                targetResponse.on('data', chunk => chunks.push(chunk));

                targetResponse.on('end', () => {
                    let body = Buffer.concat(chunks).toString('utf8');

                    delete headers['content-length'];
                    delete headers['transfer-encoding'];
                    delete headers['content-encoding'];
                    delete headers['connection'];

                    body = body.replace(
                        /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy(?:-Report-Only)?["'][^>]*>/gi,
                        ''
                    );

                    try {
                        body = page.inject(body);
                        telemetry.tvInjected++;
                    }
                    catch (err) {
                        telemetry.tvInjectErrors++;
                        response.writeHead(503, {'Content-Type':'text/plain','Cache-Control':'no-store'});
                        response.end('Household feed unavailable. Reopen the app.');
                        return;
                    }
                    headers['cache-control'] = 'no-store';
                    headers['referrer-policy'] = 'no-referrer';

                    headers['content-length'] = Buffer.byteLength(body, 'utf8');
                    headers['connection'] = 'close';
                    headers['content-encoding'] = 'identity';

                    response.writeHead(
                        targetResponse.statusCode,
                        headers
                    );

                    response.end(body);
                });
            });

            targetRequest.on('error', error => {
                telemetry.upstreamErrors++;
                telemetry.lastUpstreamError = (error && (error.code || error.message)) || 'upstream error';
                response.destroy();
            });

            request.pipe(targetRequest);
        });

        httpServer.on('clientError', (_err, socket) => {
            try { socket.destroy(); } catch (_) {}
        });

        tlsServer.on('secureConnection', clientTlsSocket => {
            telemetry.tlsOk++;
            const parent = clientTlsSocket._parent;
            clientTlsSocket._ttTargetPort = (parent && parent._ttTargetPort) || 443;
            const diag = (parent && parent._ttMitmDiag) || telemetry.mitmDiag;
            if (diag) {
                diag.tlsOk = true;
                diag.rOk = parent ? parent.bytesRead : -1;
                diag.wOk = parent ? parent.bytesWritten : -1;
                diag.proto = typeof clientTlsSocket.getProtocol === 'function' ? clientTlsSocket.getProtocol() : '';
                diag.alpn = clientTlsSocket.alpnProtocol || '';
                diag.readyState = parent ? parent.readyState : '';
                diag.wLen = parent ? parent.writableLength : -1;
            }
            clientTlsSocket.on('error', () => clientTlsSocket.destroy());
            httpServer.emit('connection', clientTlsSocket);
        });

        tlsServer.on('tlsClientError', (err, tlsSocket) => {
            telemetry.tlsErrors++;
            telemetry.lastTlsError = (err && (err.code || err.message)) || 'tlsClientError';
            const parent = tlsSocket && tlsSocket._parent;
            const diag = (parent && parent._ttMitmDiag) || telemetry.mitmDiag;
            if (diag) {
                diag.rErr = parent ? parent.bytesRead : -1;
                diag.wErr = parent ? parent.bytesWritten : -1;
                diag.errMsg = (err && (err.code || err.message)) || 'tlsClientError';
                diag.proto = tlsSocket && typeof tlsSocket.getProtocol === 'function' ? tlsSocket.getProtocol() : '';
                diag.alpn = (tlsSocket && tlsSocket.alpnProtocol) || '';
                diag.readyState = parent ? parent.readyState : '';
                diag.wLen = parent ? parent.writableLength : -1;
            }
            touchHousehold();
            try {
                if (tlsSocket && typeof tlsSocket.destroy === 'function') tlsSocket.destroy();
            } catch (_) {}
        });

        return tlsServer;
    }

    const proxyServer = http.createServer((request, response) => {
        const targetUrl = url.parse(request.url);
        const boundPort = (proxyServer.address() && proxyServer.address().port) || listenPort;
        if (targetUrl.pathname === '/__tizentube/ping' &&
            isLocalProxyHost(request.headers.host, boundPort)) {
            const origin = request.headers.origin || '*';
            const pingHeaders = {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': origin,
                'Access-Control-Allow-Methods': 'GET, OPTIONS',
                'Access-Control-Allow-Private-Network': 'true'
            };
            if (request.method === 'OPTIONS') {
                response.writeHead(204, pingHeaders);
                return response.end();
            }
            if (request.method !== 'GET') {
                response.writeHead(405, pingHeaders);
                return response.end('{"error":"method_not_allowed"}');
            }
            const currentPlayerState = getPlayerState
                ? getPlayerState()
                : (mitmError ? 'failed' : (mitmReady && proxyServer.listening ? 'ready' : 'starting'));
            response.writeHead(200, pingHeaders);
            return response.end(JSON.stringify({
                ok: true,
                mitmReady,
                playerState: currentPlayerState,
                mitmError: mitmError || undefined
            }));
        }
        // Cobalt can send origin-form (direct) or absolute-form (via its proxy).
        if (targetUrl.pathname === '/household-start' &&
            isLocalProxyHost(request.headers.host, boundPort)) {
            telemetry.startHits++;
            touchHousehold();
            const status = launchStatusFn();
            if (!mitmReady || status.state !== 'ready') {
                const msg = status.state === 'pair' && status.code
                    ? 'Open ' + household.ORIGIN + ' and approve code <strong>' + status.code + '</strong>.'
                    : 'Starting Household YouTube…';
                const refreshSec = status.state === 'ready' ? 1 : 2;
                response.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'});
                return response.end('<!doctype html><html><head><meta http-equiv="refresh" content="' + refreshSec + '"><style>html{background:#151515;color:#fff;font:36px sans-serif}main{margin:15vh 8vw}</style></head><body><main><h1>Household YouTube</h1><p>' + msg + '</p></main></body></html>');
            }
            response.writeHead(302, {'Location':'https://www.youtube.com/tv#/browse?c=FEsubscriptions','Cache-Control':'no-store','Connection':'close'});
            return response.end();
        }

        if (!targetUrl.hostname) {
            response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            return response.end('{"error":"forbidden"}');
        }

        const plainHost = String(targetUrl.hostname || '').toLowerCase().replace(/\.$/, '');
        if (plainHost === 'youtube.com' || plainHost === 'www.youtube.com' || isBlockedYouTubeWebHost(plainHost)) {
            response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
            return response.end('Forbidden');
        }

        const targetRequest = http.request({
            hostname: targetUrl.hostname,
            port: targetUrl.port || 80,
            method: request.method,
            path: targetUrl.path || '/',
            headers: request.headers
        }, targetResponse => {
            response.writeHead(
                targetResponse.statusCode,
                targetResponse.headers
            );

            targetResponse.pipe(response);
        });

        targetRequest.on('error', () => response.destroy());
        request.on('error', () => targetRequest.destroy());
        request.pipe(targetRequest);
    });

    proxyServer.on('connection', socket => {
        if (!isLocalAddr(socket.remoteAddress)) {
            try { socket.destroy(); } catch (_) {}
        }
    });

    proxyServer.on('clientError', (_err, socket) => {
        try { socket.destroy(); } catch (_) {}
    });

    proxyServer.on('connect', (request, clientSocket, initialData) => {
        const reqUrl = request.url.split(':');
        const hostname = String(reqUrl[0] || '').toLowerCase().replace(/\.$/, '');
        const port = reqUrl[1] || 443;
        telemetry.connectCount++;
        trackHost(telemetry.connectHosts, hostname, 16);

        if (isBlockedYouTubeWebHost(hostname)) {
            try {
                clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            } catch (_) {}
            try { clientSocket.destroy(); } catch (_) {}
            return;
        }

        if (hostname !== 'youtube.com' && hostname !== 'www.youtube.com') {
            return tunnel(
                hostname,
                Number(port),
                clientSocket,
                initialData
            );
        }

        mitm(
            hostname,
            Number(port),
            clientSocket,
            initialData,
            request.headers
        );
    });

    proxyServer.once('listening', scheduleWarm);
    proxyServer.once('close', () => {
        serverClosed = true;
        while (pendingMitm.length) {
            const entry = pendingMitm.shift();
            if (entry.cleanup) entry.cleanup();
            if (!entry.cancelled && entry.socket && !entry.socket.destroyed) {
                try { entry.socket.destroy(); } catch (_) {}
            }
        }
        try { if (ytTlsWWW) ytTlsWWW.close(); } catch (_) {}
        try { if (ytTls) ytTls.close(); } catch (_) {}
    });

    return proxyServer.listen(listenPort, listenHost);
}

startServer.telemetry = telemetry;
module.exports = startServer;