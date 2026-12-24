// Loaded from the packaged service as a blocking script before the upstream TV scripts.
(function (boot) {
  'use strict';
  var policy = window.householdPolicy;
  var rawParse = JSON.parse,
    rawStringify = JSON.stringify;
  var items = {},
    scope = boot.path,
    bundle = boot.bundle;
  var session = String(Date.now()) + '-' + String(Math.random()).slice(2);
  var active = true,
    reported = '',
    pollBusy = false,
    submitting = false,
    rendered = false;
  var stale = false,
    visibleVideos = {},
    keptCards = {},
    keptOrder = [],
    hiddenVideos = {},
    hasHidden = false,
    playerVerdicts = {},
    playerOrder = [],
    initialLandingDone = false,
    sawSubscriptions = false,
    lastRedirectAt = 0,
    toastUntil = 0,
    toastTimer = null,
    lastReport = 0,
    lastRoute = location.hash;
  var diag = {
    hashes: [],
    isBrowse: false,
    dispSrc: '',
    initSub: '',
    parseN: 0,
    parseYt: 0,
    rjsonN: 0,
    rjsonYt: 0,
    fltN: 0,
    fltHit: 0,
    cardsTot: 0,
    cardsKept: 0,
    cardsBlocked: 0,
    rootKeys: [],
    xhrBrowse: 0,
    xhrTypes: [],
    yttvN: 0,
    dom: { tgt: 0, hits: 0, soft: 0 },
    player: { chk: 0, ok: 0, blk: 0, redir: 0, lastBlk: '' },
  };
  function sanitizeHash(h) {
    return String(h || '')
      .replace(/([?&]q=)[^&]*/gi, '$1*')
      .slice(0, 64);
  }
  function pushUnique(arr, val, cap) {
    if (val && arr.indexOf(val) === -1 && arr.length < cap) arr.push(val);
  }
  function recordHash() {
    var h = sanitizeHash(location.hash);
    if (h !== '' && diag.hashes.indexOf(h) === -1 && diag.hashes.length < 6) diag.hashes.push(h);
    else if (h === '' && diag.hashes.indexOf('#') === -1 && diag.hashes.length < 6) diag.hashes.push('#');
    diag.isBrowse = policy.isBrowse(location.hash);
    if (isSubscriptionsRoute(location.hash)) sawSubscriptions = true;
  }
  function report(kind, candidate) {
    if (!candidate.video_id) return;
    if (Object.keys(visibleVideos).length < 128) visibleVideos[candidate.video_id] = true;
    var key = kind + ':' + candidate.video_id;
    if (!items[key] && Object.keys(items).length < 128)
      items[key] = Object.assign({ kind: kind }, candidate);
  }
  function post(method, data, done) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', scope + method);
    xhr.timeout = 8000;
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onload = function () {
      if (xhr.status === 403 || xhr.status === 404) {
        active = false;
        location.reload();
        return;
      }
      if (xhr.status === 200) {
        try {
          done(null, rawParse(xhr.responseText));
        } catch (e) {
          done(e);
        }
      } else done(new Error('bridge'));
    };
    xhr.onerror = xhr.ontimeout = function () {
      done(new Error('network'));
    };
    xhr.send(rawStringify(data));
  }
  function display(message, toastMs) {
    var root = document.documentElement;
    if (!root) return;
    root.setAttribute('data-household-ready', '1');
    if (toastMs && message) toastUntil = Date.now() + toastMs;
    else if (!message && Date.now() < toastUntil) return;
    var note = document.getElementById('household-note');
    if (!note && message && document.body) {
      note = document.createElement('div');
      note.id = 'household-note';
      note.style.cssText =
        'position:fixed;bottom:5%;left:5%;background:#171717;color:white;padding:12px 20px;z-index:20000;font:22px sans-serif;pointer-events:none';
      document.body.appendChild(note);
    }
    if (note) {
      note.textContent = message || '';
      note.style.display = message ? 'block' : 'none';
    }
  }
  function acknowledge(value) {
    if (reported === value) return;
    reported = value;
    post(
      'status',
      {
        surface_state: value,
        session_id: session,
        generation: bundle.generation,
        sequence: bundle.sequence,
      },
      function (err) {
        if (err) reported = '';
      },
    );
  }
  var decide = policy.evaluator(bundle, report, Date.now);
  function isShortsRoute(hash) {
    var h = String(hash || '');
    return /^#\/?shorts(?:[/?]|$)/i.test(h) || /FEshorts/i.test(h);
  }
  function currentWatchVideoId(hash) {
    var h = String(hash || '');
    var sm = /^#\/?shorts\/([a-zA-Z0-9_-]{11})(?:[/?&]|$)/i.exec(h);
    if (sm) return sm[1];
    if (!/^#\/?watch(?:[/?]|$)/i.test(h) && !/[?&]v=[a-zA-Z0-9_-]{11}(?:&|$)/.test(h)) return '';
    var m = /[?&]v=([a-zA-Z0-9_-]{11})(?:&|$)/.exec(h);
    return m ? m[1] : '';
  }
  function isSubscriptionsRoute(hash) {
    return /^#\/?browse\?[^#]*\bc=FEsubscriptions\b/i.test(String(hash || ''));
  }
  function isHomeRoute(hash) {
    var h = String(hash || '');
    if (isShortsRoute(h) || currentWatchVideoId(h)) return false;
    return (
      h === '' ||
      h === '#' ||
      h === '#/' ||
      /^#\/?\?/.test(h) ||
      /^#\/?(?:home|browse\?[^#]*\bc=FEwhat_to_watch\b)(?:[&/?]|$)/i.test(h)
    );
  }
  function stopActiveVideo() {
    if (!document || !document.querySelectorAll) return;
    try {
      var vids = document.querySelectorAll('video');
      for (var i = 0; i < vids.length; i++) {
        var v = vids[i];
        try {
          if (typeof v.pause === 'function') v.pause();
        } catch (_) {}
        try {
          if (v.src) {
            v.removeAttribute('src');
            if (typeof v.load === 'function') v.load();
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  function navigateToSubscriptions() {
    if (!window._yttv || typeof window._yttv !== 'object') return false;
    var ks = Object.keys(window._yttv);
    for (var i = 0; i < ks.length; i++) {
      var entry = window._yttv[ks[i]];
      if (entry && entry.instance && typeof entry.instance.resolveCommand === 'function') {
        entry.instance.resolveCommand({ browseEndpoint: { browseId: 'FEsubscriptions' } });
        return true;
      }
    }
    return false;
  }
  function redirectToSubscriptions(reason, vid, channelId) {
    if (Date.now() - lastRedirectAt < 1500) return;
    lastRedirectAt = Date.now();
    stopActiveVideo();
    diag.player.redir++;
    diag.player.lastBlk = String(vid || '') + ':' + String(channelId || '');
    display(reason || 'Channel not approved — returning to Subscriptions', 3500);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = null;
      toastUntil = 0;
      display('');
    }, 3500);
    navigateToSubscriptions();
    setTimeout(function () {
      if (currentWatchVideoId(location.hash) || isShortsRoute(location.hash)) {
        location.hash = '#/browse?c=FEsubscriptions';
      }
    }, 400);
  }
  function enforceWatchRoute() {
    if (isShortsRoute(location.hash)) {
      redirectToSubscriptions('Shorts are blocked — returning to Subscriptions', currentWatchVideoId(location.hash), 'SHORTS');
      return;
    }
    var vid = currentWatchVideoId(location.hash);
    if (!vid) return;
    var pv = playerVerdicts[vid];
    if (pv && !pv.allowed) {
      redirectToSubscriptions(
        'Channel not approved — returning to Subscriptions',
        vid,
        pv.who && pv.who.channel_id,
      );
    } else if (hiddenVideos[vid] && !keptCards[vid]) {
      redirectToSubscriptions('Channel not approved — returning to Subscriptions', vid, '');
    }
  }
  function maybeLandOnSubscriptions() {
    if (initialLandingDone) return;
    diag.yttvN = typeof window._yttv === 'object' && window._yttv ? Object.keys(window._yttv).length : 0;
    if (isSubscriptionsRoute(location.hash) && rendered) {
      initialLandingDone = true;
      diag.initSub = diag.initSub || 'url';
      return;
    }
    if (
      rendered &&
      diag.parseYt + diag.rjsonYt > 0 &&
      isHomeRoute(location.hash) &&
      !isWatching() &&
      diag.yttvN > 0
    ) {
      initialLandingDone = true;
      diag.initSub = 'redirect';
      navigateToSubscriptions();
      if (isHomeRoute(location.hash) && !sawSubscriptions) {
        setTimeout(function () {
          if (isHomeRoute(location.hash) && !isWatching() && !sawSubscriptions) {
            location.hash = '#/browse?c=FEsubscriptions';
          }
        }, 400);
      }
    }
  }
  function recordPlayerVerdict(pWho, allowed) {
    if (!playerVerdicts[pWho.video_id]) {
      playerOrder.push(pWho.video_id);
      if (playerOrder.length > 128) delete playerVerdicts[playerOrder.shift()];
    }
    playerVerdicts[pWho.video_id] = { allowed: allowed, who: pWho, at: Date.now() };
  }
  function runFilter(data, isRjson) {
    if (isRjson) diag.rjsonN++;
    else diag.parseN++;
    recordHash();
    var pWho = policy.playerIdentity(data);
    if (pWho && pWho.video_id) {
      diag.player.chk++;
      var playerAllowed = !pWho.is_short && policy.evaluateIdentity(bundle, pWho, report, Date.now);
      recordPlayerVerdict(pWho, playerAllowed);
      if (playerAllowed) {
        diag.player.ok++;
      } else {
        diag.player.blk++;
        try {
          delete data.streamingData;
          data.playabilityStatus = {
            status: 'UNPLAYABLE',
            reason: 'Channel not approved. Returning to Subscriptions.',
          };
        } catch (_) {}
        flush();
        if (currentWatchVideoId(location.hash) === pWho.video_id || isShortsRoute(location.hash)) {
          setTimeout(function () {
            redirectToSubscriptions(
              pWho.is_short
                ? 'Shorts are blocked — returning to Subscriptions'
                : 'Channel not approved — returning to Subscriptions',
              pWho.video_id,
              pWho.channel_id,
            );
          }, 0);
        }
      }
    }
    var isYt = Boolean(
      data &&
        typeof data === 'object' &&
        (data.contents ||
          data.continuationContents ||
          data.onResponseReceivedActions ||
          data.onResponseReceivedCommands ||
          data.onResponseReceivedEndpoints),
    );
    if (isYt) {
      if (isRjson) diag.rjsonYt++;
      else diag.parseYt++;
      if (data.contents && typeof data.contents === 'object') {
        Object.keys(data.contents).forEach(function (k) {
          pushUnique(diag.rootKeys, k, 8);
        });
      }
      if (data.continuationContents && typeof data.continuationContents === 'object') {
        Object.keys(data.continuationContents).forEach(function (k) {
          pushUnique(diag.rootKeys, k, 8);
        });
      }
    }
    var total = 0,
      kept = 0;
    diag.fltN++;
    var covered = policy.filterPayload(
      data,
      function (card) {
        total++;
        if (stale) return false;
        if (!decide(card)) return false;
        var who = policy.identity(card);
        if (who && who.video_id) {
          visibleVideos[who.video_id] = true;
          if (!keptCards[who.video_id]) {
            keptOrder.push(who.video_id);
            if (keptOrder.length > 1500) delete keptCards[keptOrder.shift()];
          }
          keptCards[who.video_id] = {
            videoRenderer: {
              videoId: who.video_id,
              ownerText: {
                runs: [
                  {
                    text: who.channel_title || '',
                    navigationEndpoint: {
                      browseEndpoint: {
                        browseId: who.channel_id || '',
                        canonicalBaseUrl: who.handle ? '/' + who.handle : '',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        kept++;
        return true;
      },
      policy.isBrowse(location.hash),
    );
    diag.cardsTot += total;
    diag.cardsKept += kept;
    diag.cardsBlocked += Math.max(0, total - kept);
    if (covered && !stale) {
      diag.fltHit++;
      diag.dispSrc = diag.dispSrc || 'covered';
      rendered = true;
      setTimeout(function () {
        display(total && !kept ? 'No available videos in this row.' : '');
        acknowledge('applied');
        maybeLandOnSubscriptions();
      }, 0);
    }
    return data;
  }
  JSON.parse = function () {
    return runFilter(rawParse.apply(JSON, arguments), false);
  };
  if (typeof Response === 'function' && Response.prototype && typeof Response.prototype.json === 'function') {
    var rawRespJson = Response.prototype.json;
    Response.prototype.json = function () {
      return rawRespJson.apply(this, arguments).then(function (data) {
        return runFilter(data, true);
      });
    };
  }
  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    var rawXhrOpen = XMLHttpRequest.prototype.open;
    var rawXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (_method, url) {
      this._ttBrowse = typeof url === 'string' && /\/youtubei\/v1\/(browse|search)/.test(url);
      return rawXhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      if (this._ttBrowse) {
        diag.xhrBrowse++;
        pushUnique(diag.xhrTypes, this.responseType || 'text', 4);
      }
      return rawXhrSend.apply(this, arguments);
    };
  }
  function flush() {
    if (submitting) return;
    var keys = Object.keys(items).slice(0, 32);
    if (!keys.length) return;
    submitting = true;
    post(
      'observe',
      {
        items: keys.map(function (k) {
          return items[k];
        }),
      },
      function (err) {
        submitting = false;
        if (!err)
          keys.forEach(function (k) {
            delete items[k];
          });
      },
    );
  }
  var pendingRefresh = '';
  var refreshTimer = null;
  var lastAutoRefreshAt = 0;
  function extractDomVideoId(el) {
    if (!el || el.nodeType !== 1) return '';
    var src = el.currentSrc || (el.getAttribute && el.getAttribute('src')) || '';
    if (!src && el.style && el.style.backgroundImage) src = el.style.backgroundImage;
    if (!src && el.getAttribute) src = el.getAttribute('style') || '';
    if (!src && typeof getComputedStyle === 'function' && (el.tagName === 'YTLR-THUMBNAIL-DETAILS' || el.tagName === 'YT-THUMBNAIL-VIEW-MODEL' || (el.getAttribute && (el.getAttribute('idomkey') || '').indexOf('thumbnail') !== -1))) {
      try {
        src = getComputedStyle(el).backgroundImage || '';
      } catch (_) {}
    }
    if (!src) return '';
    var m = /\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//.exec(src) || /[?&]videoID=([A-Za-z0-9_-]{11})/.exec(src);
    return m ? m[1] : '';
  }
  function scanMountedDom(collectVisible) {
    var mounted = {};
    function walk(root) {
      if (!root || !root.querySelectorAll) return;
      var els = root.querySelectorAll('*');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (el.tagName === 'IMG' || (el.getAttribute && ((el.getAttribute('style') || '').indexOf('ytimg') !== -1 || (el.getAttribute('style') || '').indexOf('dearrow-thumb') !== -1 || (el.getAttribute('idomkey') || '').indexOf('thumbnail') !== -1)) || el.tagName === 'YTLR-THUMBNAIL-DETAILS' || el.tagName === 'YT-THUMBNAIL-VIEW-MODEL') {
          var vid = extractDomVideoId(el);
          if (vid) {
            mounted[vid] = true;
            if (collectVisible && Object.keys(visibleVideos).length < 64) visibleVideos[vid] = true;
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    }
    walk(document.body || document.documentElement);
    return mounted;
  }
  function isWatching() {
    if (String(location.hash || '').indexOf('#/watch') === 0) return true;
    var v = document.querySelector && document.querySelector('video');
    return Boolean(v && !v.paused && !v.ended && v.readyState > 2);
  }
  function softReloadPage() {
    if (!window._yttv || typeof window._yttv !== 'object') return false;
    var ks = Object.keys(window._yttv);
    for (var i = 0; i < ks.length; i++) {
      var entry = window._yttv[ks[i]];
      if (entry && entry.instance && typeof entry.instance.resolveCommand === 'function') {
        entry.instance.resolveCommand({ signalAction: { signal: 'SOFT_RELOAD_PAGE' } });
        diag.dom.soft++;
        return true;
      }
    }
    return false;
  }
  function flushPendingRefresh() {
    if (!pendingRefresh || !policy.isBrowse(location.hash) || isWatching()) return;
    if (pendingRefresh === 'verdict' && Date.now() - lastAutoRefreshAt < 45000) return;
    var kind = pendingRefresh;
    pendingRefresh = '';
    if (softReloadPage()) {
      if (kind === 'verdict') lastAutoRefreshAt = Date.now();
    } else {
      pendingRefresh = kind;
    }
  }
  function scheduleRefresh(kind, delayMs) {
    if (kind === 'rule' || !pendingRefresh) pendingRefresh = kind;
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      flushPendingRefresh();
    }, delayMs);
  }
  function applyUpdate(r) {
    if (!r.bundle && !r.results) {
      stale = true;
      if (policy.isBrowse(location.hash)) {
        document.documentElement.removeAttribute('data-household-ready');
        location.reload();
      } else acknowledge('pending_refresh');
      return;
    }
    var prevMode = bundle.mode;
    var prevGen = bundle.generation;
    var prevSeq = bundle.sequence;
    if (r.bundle) {
      bundle = r.bundle;
      reported = '';
    } else {
      bundle.version = r.version || bundle.version;
      bundle.results = r.results || {};
    }
    if ((prevMode !== bundle.mode || prevGen !== bundle.generation) && policy.isBrowse(location.hash) && !isWatching()) {
      stale = true;
      document.documentElement.removeAttribute('data-household-ready');
      location.reload();
      return;
    }
    decide = policy.evaluator(bundle, report, Date.now);
    var recheck = policy.evaluator(bundle, function () {}, Date.now);
    var mounted = scanMountedDom(false);
    var newlyHidden = [];
    var mountedHits = 0;
    for (var i = keptOrder.length - 1; i >= 0; i--) {
      var vid = keptOrder[i];
      var card = keptCards[vid];
      if (!card || !recheck(card)) {
        hiddenVideos[vid] = true;
        hasHidden = true;
        newlyHidden.push(vid);
        if (mounted[vid]) mountedHits++;
        delete keptCards[vid];
        keptOrder.splice(i, 1);
      }
    }
    diag.dom.tgt = Object.keys(hiddenVideos).length;
    diag.dom.hits += mountedHits;
    for (var j = 0; j < playerOrder.length; j++) {
      var pvid = playerOrder[j];
      var pv = playerVerdicts[pvid];
      if (pv && pv.who) {
        pv.allowed = !pv.who.is_short && policy.evaluateIdentity(bundle, pv.who, function () {}, Date.now);
      }
    }
    enforceWatchRoute();
    if (r.bundle && prevSeq !== bundle.sequence) {
      scheduleRefresh('rule', 300);
    } else if (mountedHits > 0) {
      scheduleRefresh('verdict', 1200);
    }
  }
  function tick() {
    if (!active || document.hidden) return;
    if (location.hash !== lastRoute) {
      lastRoute = location.hash;
      visibleVideos = {};
    }
    recordHash();
    diag.yttvN = typeof window._yttv === 'object' && window._yttv ? Object.keys(window._yttv).length : 0;
    enforceWatchRoute();
    maybeLandOnSubscriptions();
    if (!policy.isBrowse(location.hash)) {
      diag.dispSrc = diag.dispSrc || 'non_browse';
      display('');
    }
    if (rendered && reported !== 'applied') acknowledge('applied');
    if (Object.keys(visibleVideos).length < 16) scanMountedDom(true);
    flushPendingRefresh();
    flush();
    if (pollBusy) return;
    pollBusy = true;
    post(
      'state',
      { version: bundle.version, visible: Object.keys(visibleVideos).slice(0, 64), diag: diag },
      function (err, r) {
        pollBusy = false;
        if (err) return;
        if (r.changed) {
          applyUpdate(r);
        } else if (!rendered && Date.now() - lastReport > 15000) {
          lastReport = Date.now();
          acknowledge('pending_refresh');
        }
      },
    );
  }
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('hashchange', function () {
    enforceWatchRoute();
    tick();
  });
  setInterval(tick, 2000);
  setTimeout(tick, 0);
})(window.householdBoot);
delete window.householdBoot;
