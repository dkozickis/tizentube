'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { identity, playerIdentity, evaluateIdentity, filterPayload, evaluator, isBrowse } = require('../policy');
const video = 'abcDEF123_-',
  channel = 'UC' + 'A'.repeat(22),
  other = 'UC' + 'B'.repeat(22);
const owner = (id, handle) => ({
  runs: [
    {
      text: 'Same name',
      navigationEndpoint: {
        browseEndpoint: { browseId: id, canonicalBaseUrl: handle && '/' + handle },
      },
    },
  ],
});
const tile = (id = channel, handle) => ({
  tileRenderer: {
    style: 'TILE_STYLE_YTLR_DEFAULT',
    contentId: video,
    metadata: {
      tileMetadataRenderer: {
        title: { simpleText: 'Example' },
        lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: owner(id, handle) } }] } }],
      },
    },
  },
});
const lock = {
  lockupViewModel: {
    contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
    contentId: video,
    metadata: {
      lockupMetadataViewModel: {
        title: { content: 'Example' },
        metadata: {
          contentMetadataViewModel: {
            metadataRows: [{ metadataParts: [{ text: owner(channel) }] }],
          },
        },
      },
    },
  },
};
const simple = { videoRenderer: { videoId: video, ownerText: owner(channel) } };
const next = {
  continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'page2' } } },
};
const policy = (overrides = {}, report = () => {}) =>
  evaluator(
    Object.assign({ rules: [], block: [channel], warn: [], mode: 'list', results: {} }, overrides),
    report,
    Date.now,
  );
test('recognizes verified author identities in both TV renderer families', () => {
  assert.equal(identity(tile()).channel_id, channel);
  assert.equal(identity(lock).channel_id, channel);
  assert.equal(identity(simple).video_id, video);
  const weak = tile(null);
  weak.tileRenderer.unrelated = { browseEndpoint: { browseId: channel } };
  assert.equal(identity(weak).channel_id, '');
  assert.equal(policy()(weak), true);
  assert.equal(policy()(tile(other)), true);
  assert.equal(
    policy({ rules: [{ scope: 'channel', subject: '@Examples', decision: 'block' }] })(
      tile(other, '@examples'),
    ),
    false,
  );
  assert.equal(identity({ tileRenderer: { style: 'TILE_STYLE_YTLR_DEFAULT' } }).video_id, '');
});
test('policy precedence, warnings, identity holds and expiring classification', () => {
  const queue = [];
  const report = (k, v) => queue.push([k, v.video_id]);
  const allowVideo = { scope: 'video', subject: video, decision: 'allow' };
  assert.equal(policy({ rules: [allowVideo] })(tile()), true);
  assert.equal(
    policy({ rules: [allowVideo, { scope: 'channel', subject: channel, decision: 'block' }] })(
      tile(),
    ),
    false,
  );
  assert.equal(policy({ block: [], warn: [channel] }, report)(tile()), false);
  assert.equal(policy({ mode: 'screened', rules: [allowVideo] }, report)(tile(null)), false);
  assert.equal(policy({ mode: 'screened', block: [] }, report)(tile()), false);
  assert.deepEqual(
    queue.map((x) => x[0]),
    ['warning', 'identity', 'candidate'],
  );
  const results = {
    [video]: { status: 'allow', expires_at: new Date(Date.now() + 100000).toISOString() },
  };
  assert.equal(policy({ mode: 'screened', block: [], results })(tile()), true);
  results[video].expires_at = new Date(0).toISOString();
  assert.equal(policy({ mode: 'screened', block: [], results })(tile()), false);
});
test('Home, Search and continuation arrays retain controls; player stays intact', () => {
  const shelves = () => ({
    sectionListRenderer: {
      contents: [
        { shelfRenderer: { content: { horizontalListRenderer: { items: [tile(), next] } } } },
      ],
    },
  });
  const shapes = [
    {
      contents: {
        tvBrowseRenderer: { content: { tvSurfaceContentRenderer: { content: shelves() } } },
      },
    },
    {
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [{ itemSectionRenderer: { contents: [simple, next] } }],
            },
          },
        },
      },
    },
    { continuationContents: { horizontalListContinuation: { items: [lock, next] } } },
    { continuationContents: { gridContinuation: { items: [tile(), next] } } },
    {
      continuationContents: {
        sectionListContinuation: { contents: shelves().sectionListRenderer.contents },
      },
    },
    {
      onResponseReceivedCommands: [
        {
          appendContinuationItemsAction: {
            continuationItems: [{ richItemRenderer: { content: lock } }, next],
          },
        },
      ],
    },
  ];
  for (const obj of shapes) {
    assert.equal(filterPayload(obj, policy(), true), true);
    assert.doesNotMatch(JSON.stringify(obj), /abcDEF123_-/);
    assert.match(JSON.stringify(obj), /page2/);
  }
  const watchNext = { contents: { singleColumnWatchNextResults: { pivot: shelves() } } };
  assert.equal(filterPayload(watchNext, policy(), true), true);
  assert.doesNotMatch(JSON.stringify(watchNext), /abcDEF123_-/);
  assert.equal(isBrowse('#/search?query=foo'), true);
  assert.equal(isBrowse('#/watch?v=x'), true);
  assert.equal(isBrowse('#/browse?c=FEhistory'), true);
  assert.equal(isBrowse('#/browse?c=FElibrary'), true);
  assert.equal(isBrowse('#/browse?c=FEplaylist'), false);
});

test('household block survives conflicting alias-expanded subject in either wire order', () => {
  const block = { scope: 'channel', subject: channel, decision: 'block' };
  const allow = { ...block, decision: 'allow' };
  for (const rules of [
    [block, allow],
    [allow, block],
  ])
    assert.equal(policy({ block: [], rules })(tile()), false);
});

test('non-video Home browse prompt (searchBarRenderer + feedNudgeRenderer) is covered and retained', () => {
  const nudge = {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              sectionListRenderer: {
                contents: [{ searchBarRenderer: {} }, { feedNudgeRenderer: {} }],
              },
            },
          },
        },
      },
    },
  };
  assert.equal(isBrowse('#/'), true);
  assert.equal(filterPayload(nudge, policy(), true), true);
  assert.equal(
    nudge.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents.length,
    2,
  );
});

test('audit mode allows unknown videos while reporting candidates and hides resolved hide verdicts and music lockups', () => {
  const seen = [];
  const musicLockup = {
    lockupViewModel: {
      contentId: 'music123456',
      contentType: 'LOCKUP_CONTENT_TYPE_MUSIC',
      metadata: {
        lockupMetadataViewModel: {
          title: { content: 'Track' },
          metadata: {
            contentMetadataViewModel: {
              metadataRows: [{ metadataParts: [{ text: { content: 'Artist' } }] }],
            },
          },
        },
      },
    },
  };
  const decide = policy({ mode: 'audit', block: [], warn: [] }, (k, v) => seen.push([k, v]));
  assert.equal(decide(musicLockup), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'candidate');
  assert.equal(seen[0][1].video_id, 'music123456');

  const decideHidden = policy({
    mode: 'audit',
    block: [],
    warn: [],
    results: { music123456: { status: 'hide', expires_at: new Date(Date.now() + 60000).toISOString() } },
  });
  assert.equal(decideHidden(musicLockup), false);
});

test('removes Shorts from sidebar guide menu and browse/search shelves', () => {
  const guide = {
    items: [
      {
        guideSectionRenderer: {
          items: [
            { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } } },
            { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEshorts' } }, icon: { iconType: 'TAB_SHORTS' } } },
            { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } } },
          ],
        },
      },
    ],
  };
  filterPayload(guide, policy(), false);
  const guideIds = guide.items[0].guideSectionRenderer.items.map(
    (x) => x.guideEntryRenderer.navigationEndpoint.browseEndpoint.browseId,
  );
  assert.deepEqual(guideIds, ['FEwhat_to_watch', 'FEsubscriptions']);

  const browse = {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              sectionListRenderer: {
                contents: [
                  { shelfRenderer: { tvhtml5ShelfRendererType: 'TVHTML5_SHELF_RENDERER_TYPE_SHORTS', content: { horizontalListRenderer: { items: [tile(other)] } } } },
                  {
                    shelfRenderer: {
                      content: {
                        horizontalListRenderer: {
                          items: [
                            { lockupViewModel: { contentId: 'short123456', contentType: 'LOCKUP_CONTENT_TYPE_SHORT' } },
                            { shortsLockupViewModel: {} },
                            tile(other),
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  };
  assert.equal(filterPayload(browse, policy(), true), true);
  const sections =
    browse.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents;
  assert.equal(sections.length, 1);
  assert.equal(sections[0].shelfRenderer.content.horizontalListRenderer.items.length, 1);
});

test('allowlist mode only allows explicit allow rules and ignores classifier verdicts for unapproved channels', () => {
  const queue = [];
  const report = (k, v) => queue.push([k, v.video_id]);
  const allowedCh = 'UC' + 'C'.repeat(22);
  const blockedCh = 'UC' + 'D'.repeat(22);
  const unknownCh = 'UC' + 'E'.repeat(22);
  const evalAllowlist = evaluator(
    {
      mode: 'allowlist',
      rules: [
        { scope: 'channel', subject: allowedCh, decision: 'allow' },
        { scope: 'channel', subject: blockedCh, decision: 'block' },
      ],
      block: [],
      warn: [],
      results: {
        [video]: { status: 'allow', expires_at: new Date(Date.now() + 60000).toISOString() },
      },
    },
    report,
    Date.now,
  );
  assert.equal(evalAllowlist(tile(allowedCh)), true);
  assert.equal(evalAllowlist(tile(blockedCh)), false);
  assert.equal(evalAllowlist(tile(unknownCh)), false);
  assert.deepEqual(queue, [['candidate', video]]);
  // Missing channel_id uses resolved household_rule result when present
  assert.equal(evalAllowlist(tile(null)), true);
});

test('strips modern Shorts renderers, overlays, reel shelves, and commandExecutor endpoints', () => {
  const browse = {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              sectionListRenderer: {
                contents: [
                  { reelShelfRenderer: { title: { simpleText: 'Shorts' }, items: [tile(other)] } },
                  { shelfRenderer: { title: { simpleText: 'Shorts' }, content: { horizontalListRenderer: { items: [tile(other)] } } } },
                  {
                    shelfRenderer: {
                      content: {
                        horizontalListRenderer: {
                          items: [
                            { tileRenderer: { contentId: 'sh123456789', style: 'TILE_STYLE_YTLR_SHORTS' } },
                            {
                              tileRenderer: {
                                contentId: 'sh223456789',
                                header: { tileHeaderRenderer: { thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'SHORTS' } }] } },
                              },
                            },
                            {
                              tileRenderer: {
                                contentId: 'sh323456789',
                                onSelectCommand: { commandExecutorCommand: { commands: [{ reelWatchEndpoint: { videoId: 'sh323456789' } }] } },
                              },
                            },
                            tile(other),
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  };
  assert.equal(filterPayload(browse, policy(), true), true);
  const sections =
    browse.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents;
  assert.equal(sections.length, 1);
  assert.equal(sections[0].shelfRenderer.content.horizontalListRenderer.items.length, 1);
});

test('playerIdentity and evaluateIdentity enforce channel allowlist and block Shorts', () => {
  const approvedCh = 'UC' + 'C'.repeat(22);
  const unknownCh = 'UC' + 'E'.repeat(22);
  const blockedCh = 'UC' + 'D'.repeat(22);
  const playerPayload = (vid, cid, extra = {}) => ({
    videoDetails: {
      videoId: vid,
      channelId: cid,
      title: 'Test Video',
      author: 'Creator',
      ...(extra.videoDetails || {}),
    },
    microformat: {
      playerMicroformatRenderer: {
        ownerProfileUrl: extra.profileUrl || 'http://www.youtube.com/@creator',
      },
    },
    ...(extra.overlay ? { overlay: extra.overlay } : {}),
  });

  const p1 = playerIdentity(playerPayload(video, approvedCh));
  assert.equal(p1.channel_id, approvedCh);
  assert.equal(p1.handle, '@creator');
  assert.equal(p1.is_short, false);

  const queue = [];
  const bundle = {
    mode: 'allowlist',
    rules: [
      { scope: 'channel', subject: approvedCh, decision: 'allow' },
      { scope: 'channel', subject: '@allowedhandle', decision: 'allow' },
      { scope: 'channel', subject: blockedCh, decision: 'block' },
      { scope: 'video', subject: 'vidALLOW123', decision: 'allow' },
    ],
    block: [],
    warn: [],
    results: {},
  };
  const report = (k, w) => queue.push([k, w.video_id, w.channel_id]);

  assert.equal(evaluateIdentity(bundle, p1, report, Date.now), true);
  assert.equal(
    evaluateIdentity(bundle, playerIdentity(playerPayload('vidHandle12', unknownCh, { profileUrl: 'https://www.youtube.com/@AllowedHandle' })), report, Date.now),
    true,
  );
  assert.equal(
    evaluateIdentity(bundle, playerIdentity(playerPayload('vidALLOW123', unknownCh)), report, Date.now),
    true,
  );
  assert.equal(
    evaluateIdentity(bundle, playerIdentity(playerPayload('vidBlockCh1', blockedCh)), report, Date.now),
    false,
  );
  assert.equal(
    evaluateIdentity(bundle, playerIdentity(playerPayload('vidUnknown1', unknownCh)), report, Date.now),
    false,
  );
  assert.deepEqual(queue, [['candidate', 'vidUnknown1', unknownCh]]);

  const shortPayload = playerIdentity(
    playerPayload('vidShort123', approvedCh, { overlay: { reelPlayerOverlayRenderer: {} } }),
  );
  assert.equal(shortPayload.is_short, true);
  assert.equal(evaluateIdentity(bundle, shortPayload, report, Date.now), false);
});

function createBrowserHarness(initialHash, opts = {}) {
  const approvedCh = 'UC' + 'C'.repeat(22);
  const blockedVid = 'unappVid123';
  const unknownCh = 'UC' + 'E'.repeat(22);
  const xhrs = [];
  const resolved = [];
  const timers = [];
  const listeners = {};
  let videoPaused = 0;
  let videoLoaded = 0;
  const videoEl = {
    paused: opts.paused !== undefined ? opts.paused : initialHash.indexOf('#/watch') !== 0,
    ended: false,
    readyState: initialHash.indexOf('#/watch') === 0 ? 4 : 0,
    src: initialHash.indexOf('#/watch') === 0 ? 'blob:yt' : '',
    pause: () => {
      videoEl.paused = true;
      videoPaused++;
    },
    removeAttribute: (attr) => {
      if (attr === 'src') videoEl.src = '';
    },
    load: () => {
      videoLoaded++;
    },
  };
  const rootAttrs = {};
  const noteEl = { id: 'household-note', style: {}, textContent: '' };
  class FakeXHR {
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader() {}
    send(body) {
      xhrs.push({ url: this.url, body: JSON.parse(body || '{}') });
      this.status = 200;
      if (this.url.endsWith('/state')) {
        this.responseText = JSON.stringify(
          typeof opts.onState === 'function' ? opts.onState(xhrs) : { changed: false },
        );
      } else {
        this.responseText = '{}';
      }
      if (this.onload) this.onload();
    }
  }
  const win = {
    location: { hash: initialHash, reload: () => { win._reloaded = true; } },
    addEventListener: (ev, fn) => {
      listeners[ev] = listeners[ev] || [];
      listeners[ev].push(fn);
    },
    householdPolicy: require('../policy'),
    householdBoot: {
      path: '/_tizentube_household/abc/',
      bundle: opts.bundle || {
        version: 'gen1:1:v1',
        generation: 'gen1',
        sequence: 1,
        mode: 'allowlist',
        rules: [{ scope: 'channel', subject: approvedCh, decision: 'allow' }],
        block: [],
        warn: [],
        results: {},
      },
    },
    _yttv: opts.noYttv
      ? undefined
      : {
          app: {
            instance: {
              resolveCommand: (cmd) => {
                resolved.push(cmd);
                if (cmd && cmd.browseEndpoint && cmd.browseEndpoint.browseId) {
                  win.location.hash = '#/browse?c=' + cmd.browseEndpoint.browseId;
                }
              },
            },
          },
        },
    XMLHttpRequest: FakeXHR,
    Response: undefined,
    document: {
      hidden: false,
      documentElement: {
        setAttribute: (k, v) => { rootAttrs[k] = v; },
        removeAttribute: (k) => { delete rootAttrs[k]; },
      },
      body: { appendChild: () => {} },
      getElementById: (id) => (id === 'household-note' ? noteEl : null),
      querySelector: () => videoEl,
      querySelectorAll: (sel) => (sel === 'video' ? [videoEl] : []),
      addEventListener: () => {},
    },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle) handle.cleared = true;
    },
    setInterval: () => 1,
    Date,
    Object,
    Array,
    String,
    Math,
    JSON,
    console,
  };
  win.window = win;
  const src = fs.readFileSync(path.join(__dirname, '..', 'browser.js'), 'utf8');
  vm.runInNewContext(src, win);
  const flushTimers = (maxMs = 500) => {
    for (let i = 0; i < timers.length; i++) {
      const t = timers[i];
      if (!t.cleared && t.ms <= maxMs) {
        t.cleared = true;
        t.fn();
      }
    }
  };
  return {
    win,
    approvedCh,
    blockedVid,
    unknownCh,
    xhrs,
    resolved,
    listeners,
    flushTimers,
    noteEl,
    getVideoStats: () => ({ videoPaused, videoLoaded, videoEl }),
  };
}

test('browser.js lands on Subscriptions on first Home render without hijacking pre-auth or repeat navigation', () => {
  const h = createBrowserHarness('#/');
  h.flushTimers(50);

  // Pre-auth JSON without YouTube browse content keeps rendered=false and does not redirect off Home.
  h.win.JSON.parse('{"status":"ok"}');
  h.flushTimers(50);
  assert.equal(h.win.location.hash, '#/');
  assert.equal(h.resolved.length, 0);

  // First real Home browse payload renders and triggers one-shot Subscriptions navigation.
  const homeBrowse = {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              sectionListRenderer: {
                contents: [
                  { shelfRenderer: { content: { horizontalListRenderer: { items: [tile(h.approvedCh)] } } } },
                ],
              },
            },
          },
        },
      },
    },
  };
  h.win.JSON.parse(JSON.stringify(homeBrowse));
  h.flushTimers(50);
  assert.equal(h.resolved.length, 1);
  assert.equal(h.resolved[0].browseEndpoint.browseId, 'FEsubscriptions');
  assert.equal(h.win.location.hash, '#/browse?c=FEsubscriptions');

  h.listeners.hashchange.forEach((fn) => fn());
  const lastState = h.xhrs.filter((x) => x.url.endsWith('/state')).pop();
  assert.equal(lastState.body.diag.initSub, 'redirect');

  // If the user explicitly navigates back to Home later, it must NOT hijack again.
  h.win.location.hash = '#/';
  h.win.JSON.parse(JSON.stringify(homeBrowse));
  h.flushTimers(500);
  assert.equal(h.resolved.length, 1);
  assert.equal(h.win.location.hash, '#/');

  // Direct boot onto #/browse?c=FEsubscriptions records initSub='url' with zero redirects.
  const direct = createBrowserHarness('#/browse?c=FEsubscriptions');
  direct.win.JSON.parse(JSON.stringify(homeBrowse));
  direct.flushTimers(500);
  direct.listeners.hashchange.forEach((fn) => fn());
  assert.equal(direct.resolved.length, 0);
  const directState = direct.xhrs.filter((x) => x.url.endsWith('/state')).pop();
  assert.equal(directState.body.diag.initSub, 'url');
});

test('browser.js blocks unapproved player payloads, redirects to Subscriptions, and blocks Shorts routes', () => {
  // Case 1: Approved video keeps streamingData and stays on watch route.
  const okHarness = createBrowserHarness('#/watch?v=goodVid1234');
  const approvedPlayer = okHarness.win.JSON.parse(
    JSON.stringify({
      videoDetails: { videoId: 'goodVid1234', channelId: okHarness.approvedCh, title: 'Ok' },
      streamingData: { formats: [{ itag: 18 }] },
      playabilityStatus: { status: 'OK' },
    }),
  );
  okHarness.flushTimers(500);
  assert.ok(approvedPlayer.streamingData);
  assert.equal(approvedPlayer.playabilityStatus.status, 'OK');
  assert.equal(okHarness.win.location.hash, '#/watch?v=goodVid1234');

  // Case 2: Unapproved video opened on watch route strips streamingData and redirects to Subscriptions.
  const blkHarness = createBrowserHarness('#/watch?v=' + 'unappVid123');
  const blockedPlayer = blkHarness.win.JSON.parse(
    JSON.stringify({
      videoDetails: { videoId: 'unappVid123', channelId: blkHarness.unknownCh, title: 'Nope' },
      streamingData: { formats: [{ itag: 18 }] },
      playabilityStatus: { status: 'OK' },
    }),
  );
  blkHarness.flushTimers(500);
  assert.equal(blockedPlayer.streamingData, undefined);
  assert.equal(blockedPlayer.playabilityStatus.status, 'UNPLAYABLE');
  assert.equal(blkHarness.win.location.hash, '#/browse?c=FEsubscriptions');
  assert.equal(blkHarness.getVideoStats().videoPaused, 1);
  assert.match(blkHarness.noteEl.textContent, /Subscriptions/);
  const obs = blkHarness.xhrs.find((x) => x.url.endsWith('/observe'));
  assert.equal(obs.body.items[0].video_id, 'unappVid123');

  // Case 3: Background prefetch while on Subscriptions strips streamingData WITHOUT redirecting;
  // entering #/watch?v=<vid> afterwards immediately redirects (even with hash fallback when _yttv missing).
  const preHarness = createBrowserHarness('#/browse?c=FEsubscriptions', { noYttv: true });
  const prefetched = preHarness.win.JSON.parse(
    JSON.stringify({
      videoDetails: { videoId: 'unappVid123', channelId: preHarness.unknownCh, title: 'Prefetch' },
      streamingData: { formats: [{ itag: 18 }] },
      playabilityStatus: { status: 'OK' },
    }),
  );
  preHarness.flushTimers(500);
  assert.equal(prefetched.streamingData, undefined);
  assert.equal(preHarness.win.location.hash, '#/browse?c=FEsubscriptions');
  preHarness.win.location.hash = '#/watch?v=unappVid123';
  preHarness.listeners.hashchange.forEach((fn) => fn());
  preHarness.flushTimers(500);
  assert.equal(preHarness.win.location.hash, '#/browse?c=FEsubscriptions');

  // Case 4: Navigating to Shorts redirects immediately to Subscriptions.
  const shortsHarness = createBrowserHarness('#/shorts/shortVid123');
  shortsHarness.listeners.hashchange.forEach((fn) => fn());
  shortsHarness.flushTimers(500);
  assert.equal(shortsHarness.win.location.hash, '#/browse?c=FEsubscriptions');

  // Case 5: Live rule update blocking an actively playing video redirects to Subscriptions.
  let pushBlock = false;
  const updHarness = createBrowserHarness('#/watch?v=goodVid1234', {
    onState: () => {
      if (!pushBlock) return { changed: false };
      return {
        changed: true,
        bundle: {
          version: 'gen1:2:v1',
          generation: 'gen1',
          sequence: 2,
          mode: 'allowlist',
          rules: [
            { scope: 'channel', subject: 'UC' + 'C'.repeat(22), decision: 'allow' },
            { scope: 'video', subject: 'goodVid1234', decision: 'block' },
          ],
          block: [],
          warn: [],
          results: {},
        },
      };
    },
  });
  updHarness.win.JSON.parse(
    JSON.stringify({
      videoDetails: { videoId: 'goodVid1234', channelId: updHarness.approvedCh, title: 'Ok' },
      streamingData: { formats: [{ itag: 18 }] },
      playabilityStatus: { status: 'OK' },
    }),
  );
  updHarness.flushTimers(500);
  assert.equal(updHarness.win.location.hash, '#/watch?v=goodVid1234');
  pushBlock = true;
  updHarness.listeners.hashchange.forEach((fn) => fn()); // triggers tick()
  updHarness.flushTimers(500);
  assert.equal(updHarness.win.location.hash, '#/browse?c=FEsubscriptions');
});

test('signed-out tvBrowseRenderer with backgroundPromoRenderer (not in array) uncovers and filters Shorts', () => {
  const signedOutSubs = {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              backgroundPromoRenderer: { title: { simpleText: 'Sign in to see your Subscriptions' } },
              sectionListRenderer: {
                contents: [{ reelShelfRenderer: { title: { simpleText: 'Shorts' }, items: [tile(other)] } }],
              },
            },
          },
        },
      },
    },
  };
  assert.equal(filterPayload(signedOutSubs, policy(), true), true);
  assert.equal(
    signedOutSubs.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents.length,
    0,
  );
});
