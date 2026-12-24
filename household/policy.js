// Runs before YouTube initializes. Keep this file compatible with Cobalt's JS runtime.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.householdPolicy = factory();
})(this, function () {
  'use strict';
  var videoID = /^[a-zA-Z0-9_-]{11}$/;
  var channelID = /^UC[a-zA-Z0-9_-]{22}$/;
  function text(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    return (
      value.content ||
      value.simpleText ||
      (value.runs || [])
        .map(function (run) {
          return run.text;
        })
        .join('')
    );
  }
  function ownerFrom(node) {
    if (!node || typeof node !== 'object') return '';
    var ep = node.browseEndpoint || (node.navigationEndpoint || {}).browseEndpoint;
    if (ep && channelID.test(ep.browseId || '')) return ep.browseId;
    var keys = [
      'runs',
      'commandRuns',
      'onTap',
      'innertubeCommand',
      'command',
      'navigationEndpoint',
    ];
    for (var i = 0; i < keys.length; i++) {
      var list = node[keys[i]];
      if (!list) continue;
      if (!Array.isArray(list)) list = [list];
      for (var k = 0; k < list.length; k++) {
        var id = ownerFrom(list[k]);
        if (id) return id;
      }
    }
    return '';
  }
  function ownerHandle(node) {
    if (!node || typeof node !== 'object') return '';
    var ep = node.browseEndpoint || (node.navigationEndpoint || {}).browseEndpoint;
    var url = ep && ep.canonicalBaseUrl;
    if (typeof url === 'string' && /^\/@[^\s/?#@]{1,100}\/?$/.test(url)) {
      try {
        return decodeURIComponent(url.split('/')[1]).toLowerCase();
      } catch (_) {
        return '';
      }
    }
    var keys = [
      'runs',
      'commandRuns',
      'onTap',
      'innertubeCommand',
      'command',
      'navigationEndpoint',
    ];
    for (var i = 0; i < keys.length; i++) {
      var vals = node[keys[i]];
      if (!vals) continue;
      if (!Array.isArray(vals)) vals = [vals];
      for (var j = 0; j < vals.length; j++) {
        var h = ownerHandle(vals[j]);
        if (h) return h;
      }
    }
    return '';
  }
  function identity(card) {
    var tile = card && card.tileRenderer;
    var lock = card && card.lockupViewModel;
    if (
      tile &&
      (tile.style === 'TILE_STYLE_YTLR_DEFAULT' || (tile.onSelectCommand || {}).watchEndpoint)
    ) {
      var meta = (tile.metadata || {}).tileMetadataRenderer || {};
      var line = ((meta.lines || [])[0] || {}).lineRenderer || {};
      var owner = (((line.items || [])[0] || {}).lineItemRenderer || {}).text;
      var video = tile.contentId || ((tile.onSelectCommand || {}).watchEndpoint || {}).videoId;
      return {
        video_id: videoID.test(video || '') ? video : '',
        channel_id: ownerFrom(owner),
        handle: ownerHandle(owner),
        title: text(meta.title).slice(0, 240),
        channel_title: text(owner).slice(0, 120),
      };
    }
    if (
      lock &&
      (lock.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ||
        lock.contentType === 'LOCKUP_CONTENT_TYPE_MUSIC')
    ) {
      var metadata = (lock.metadata || {}).lockupMetadataViewModel || {};
      var rows = ((metadata.metadata || {}).contentMetadataViewModel || {}).metadataRows || [];
      var part = (((rows[0] || {}).metadataParts || [])[0] || {}).text;
      return {
        video_id: videoID.test(lock.contentId || '') ? lock.contentId : '',
        channel_id: ownerFrom(part),
        handle: ownerHandle(part),
        title: text(metadata.title).slice(0, 240),
        channel_title: text(part).slice(0, 120),
      };
    }
    // Compact and legacy Search renderers expose explicit owner endpoints.
    var simple =
      card &&
      (card.videoRenderer ||
        card.compactVideoRenderer ||
        card.gridVideoRenderer ||
        card.videoWithContextRenderer);
    if (simple) {
      var byline = simple.ownerText || simple.longBylineText || simple.shortBylineText;
      return {
        video_id: videoID.test(simple.videoId || '') ? simple.videoId : '',
        channel_id: ownerFrom(byline),
        handle: ownerHandle(byline),
        title: text(simple.title).slice(0, 240),
        channel_title: text(byline).slice(0, 120),
      };
    }
    return null;
  }
  function evaluateIdentity(bundle, who, report, now) {
    var rules = { channel: new Map(), video: new Map() };
    bundle.rules.forEach(function (rule) {
      var index = rules[rule.scope];
      var subject = rule.subject[0] === '@' ? rule.subject.toLowerCase() : rule.subject;
      if (index && index.get(subject) !== 'block') index.set(subject, rule.decision);
    });
    var blocked = new Set(bundle.block),
      warned = new Set(bundle.warn);
    return checkIdentity(bundle, rules, blocked, warned, who, report, now);
  }
  function checkIdentity(bundle, rules, blocked, warned, who, report, now) {
    if (!who) return true;
    if (who.is_short) return false;
    var vr = rules.video.get(who.video_id),
      cr = rules.channel.get(who.channel_id),
      hr = rules.channel.get(who.handle);
    if (vr === 'block' || cr === 'block' || hr === 'block') return false;
    if (!who.channel_id && (bundle.mode === 'screened' || bundle.mode === 'allowlist')) {
      var resolvedVerdict = bundle.results[who.video_id];
      if (resolvedVerdict && Date.parse(resolvedVerdict.expires_at) > now()) {
        return resolvedVerdict.status === 'allow';
      }
      report('identity', who);
      return false;
    }
    if (vr === 'allow' || cr === 'allow' || hr === 'allow') return true;
    if (blocked.has(who.channel_id)) return false;
    if (warned.has(who.channel_id)) {
      report('warning', who);
      return false;
    }
    if (bundle.mode === 'allowlist') {
      report('candidate', who);
      return false;
    }
    if (bundle.mode === 'audit') {
      var verdict = bundle.results[who.video_id];
      if (verdict && Date.parse(verdict.expires_at) > now()) return verdict.status !== 'hide';
      report('candidate', who);
      return true;
    }
    if (bundle.mode !== 'screened') return true;
    var screenedVerdict = bundle.results[who.video_id];
    if (screenedVerdict && Date.parse(screenedVerdict.expires_at) > now()) {
      return screenedVerdict.status === 'allow';
    }
    report('candidate', who);
    return false;
  }
  function evaluator(bundle, report, now) {
    var rules = { channel: new Map(), video: new Map() };
    bundle.rules.forEach(function (rule) {
      var index = rules[rule.scope];
      var subject = rule.subject[0] === '@' ? rule.subject.toLowerCase() : rule.subject;
      if (index && index.get(subject) !== 'block') index.set(subject, rule.decision);
    });
    var blocked = new Set(bundle.block),
      warned = new Set(bundle.warn);
    return function keep(card) {
      var who = identity(card);
      return checkIdentity(bundle, rules, blocked, warned, who, report, now);
    };
  }
  function playerIdentity(data) {
    if (!data || typeof data !== 'object' || !data.videoDetails || typeof data.videoDetails !== 'object') {
      return null;
    }
    var vd = data.videoDetails;
    var vid = videoID.test(vd.videoId || '') ? vd.videoId : '';
    if (!vid) return null;
    var mf = (data.microformat && data.microformat.playerMicroformatRenderer) || {};
    var cid = channelID.test(vd.channelId || '')
      ? vd.channelId
      : channelID.test(mf.externalChannelId || '')
        ? mf.externalChannelId
        : '';
    var handle = '';
    var profileUrl = mf.ownerProfileUrl;
    if (typeof profileUrl === 'string') {
      var m = /\/(@[^\s/?#@]{1,100})(?:[/?#]|$)/.exec(profileUrl);
      if (m) {
        try {
          handle = decodeURIComponent(m[1]).toLowerCase();
        } catch (_) {}
      }
    }
    var isShort = Boolean(
      (data.overlay && data.overlay.reelPlayerOverlayRenderer) ||
        vd.isShort ||
        (vd.musicVideoType && /SHORT/i.test(String(vd.musicVideoType))),
    );
    return {
      video_id: vid,
      channel_id: cid,
      handle: handle,
      title: String(vd.title || '').slice(0, 240),
      channel_title: String(vd.author || mf.ownerChannelName || '').slice(0, 120),
      is_short: isShort,
    };
  }
  function isShortEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    var g = entry.guideEntryRenderer || entry.pivotBarItemRenderer || entry.tvSecondaryNavItemRenderer;
    if (!g || typeof g !== 'object') return false;
    var nav = g.navigationEndpoint || g.endpoint || {};
    var browseId = (nav.browseEndpoint && nav.browseEndpoint.browseId) || '';
    var iconType = String((g.icon && g.icon.iconType) || '');
    var label = text(g.formattedTitle || g.title).trim().toLowerCase();
    return (
      browseId === 'FEshorts' ||
      /SHORTS/i.test(iconType) ||
      Boolean(nav.reelWatchEndpoint) ||
      label === 'shorts'
    );
  }
  function stripShortsGuide(response) {
    if (!response || typeof response !== 'object' || !Array.isArray(response.items)) return;
    response.items.forEach(function (secWrap) {
      var sec = secWrap && (secWrap.guideSectionRenderer || secWrap.pivotBarRenderer);
      if (!sec || !Array.isArray(sec.items)) return;
      sec.items = sec.items.filter(function (entry) {
        return !isShortEntry(entry);
      });
    });
  }
  function hasReelEndpoint(cmd) {
    if (!cmd || typeof cmd !== 'object') return false;
    if (cmd.reelWatchEndpoint) return true;
    if (cmd.innertubeCommand && cmd.innertubeCommand.reelWatchEndpoint) return true;
    if (cmd.commandExecutorCommand && Array.isArray(cmd.commandExecutorCommand.commands)) {
      for (var i = 0; i < cmd.commandExecutorCommand.commands.length; i++) {
        if (hasReelEndpoint(cmd.commandExecutorCommand.commands[i])) return true;
      }
    }
    return false;
  }
  function hasShortsOverlay(obj) {
    if (!obj || typeof obj !== 'object') return false;
    var overlays = obj.thumbnailOverlays || (obj.header && obj.header.tileHeaderRenderer && obj.header.tileHeaderRenderer.thumbnailOverlays);
    if (Array.isArray(overlays)) {
      for (var i = 0; i < overlays.length; i++) {
        var o = overlays[i];
        var ts = o && o.thumbnailOverlayTimeStatusRenderer;
        if (ts && (/SHORT/i.test(String(ts.style || '')) || text(ts.text).trim().toLowerCase() === 'shorts')) {
          return true;
        }
      }
    }
    var vmOverlays = obj.contentImage && obj.contentImage.thumbnailViewModel && obj.contentImage.thumbnailViewModel.overlays;
    if (Array.isArray(vmOverlays)) {
      for (var j = 0; j < vmOverlays.length; j++) {
        var vo = vmOverlays[j];
        var badges = vo && vo.thumbnailOverlayBadgeViewModel && vo.thumbnailOverlayBadgeViewModel.thumbnailBadges;
        if (Array.isArray(badges)) {
          for (var k = 0; k < badges.length; k++) {
            var b = badges[k] && badges[k].thumbnailBadgeViewModel;
            if (b && (/SHORT/i.test(String(b.badgeStyle || '')) || String(b.text || '').trim().toLowerCase() === 'shorts')) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }
  function isShortShelf(shelf) {
    if (!shelf || typeof shelf !== 'object') return false;
    if (/SHORT/i.test(String(shelf.tvhtml5ShelfRendererType || ''))) return true;
    if (/SHORT/i.test(String((shelf.icon && shelf.icon.iconType) || ''))) return true;
    var hdr = shelf.headerRenderer && (shelf.headerRenderer.shelfHeaderRenderer || shelf.headerRenderer.tileHeaderRenderer);
    if (hdr) {
      if (/SHORT/i.test(String((hdr.icon && hdr.icon.iconType) || ''))) return true;
      if (text(hdr.title).trim().toLowerCase() === 'shorts') return true;
    }
    if (text(shelf.title).trim().toLowerCase() === 'shorts') return true;
    return false;
  }
  function isShortCard(card, wrapped) {
    if (!wrapped || typeof wrapped !== 'object') return false;
    if (isShortEntry(card) || isShortEntry(wrapped)) return true;
    if ((card && (card.reelShelfRenderer || isShortShelf(card.shelfRenderer) || isShortShelf(card.richShelfRenderer))) ||
        wrapped.reelShelfRenderer || isShortShelf(wrapped.shelfRenderer) || isShortShelf(wrapped.richShelfRenderer)) {
      return true;
    }
    if (wrapped.reelItemRenderer || wrapped.shortsLockupViewModel) return true;
    var tile = wrapped.tileRenderer;
    if (
      tile &&
      (/SHORT/i.test(String(tile.tvhtml5ShelfRendererType || '')) ||
        /SHORT/i.test(String(tile.style || '')) ||
        /SHORT/i.test(String(tile.contentType || '')) ||
        /SHORT/i.test(String((tile.header && tile.header.tileHeaderRenderer && tile.header.tileHeaderRenderer.style) || '')) ||
        hasShortsOverlay(tile) ||
        hasReelEndpoint(tile.onSelectCommand))
    ) {
      return true;
    }
    var lock = wrapped.lockupViewModel;
    if (
      lock &&
      (/SHORT/i.test(String(lock.contentType || '')) ||
        hasShortsOverlay(lock) ||
        hasReelEndpoint(((lock.rendererContext || {}).commandContext || {}).onTap))
    ) {
      return true;
    }
    var simple =
      wrapped.videoRenderer ||
      wrapped.compactVideoRenderer ||
      wrapped.gridVideoRenderer ||
      wrapped.videoWithContextRenderer;
    if (simple && (hasShortsOverlay(simple) || hasReelEndpoint(simple.navigationEndpoint))) {
      return true;
    }
    return false;
  }
  // Traverse only known browse/list structures; never walk player, command or ad payloads.
  function filterPayload(response, keep, surface) {
    stripShortsGuide(response);
    if (!response || typeof response !== 'object' || !surface) return false;
    var content = response.contents || {};
    var continuation = response.continuationContents || {};
    var roots = [
      content.tvBrowseRenderer,
      content.twoColumnBrowseResultsRenderer,
      content.singleColumnBrowseResultsRenderer,
      content.singleColumnWatchNextResults,
      content.sectionListRenderer,
      content.twoColumnSearchResultsRenderer,
      content.tvSearchResultsRenderer,
      content.singleColumnSearchResultsRenderer,
      continuation.sectionListContinuation,
      continuation.horizontalListContinuation,
      continuation.gridContinuation,
      continuation.itemSectionContinuation,
      continuation.richGridContinuation,
    ];
    var actions = []
      .concat(Array.isArray(response.onResponseReceivedActions) ? response.onResponseReceivedActions : [])
      .concat(Array.isArray(response.onResponseReceivedCommands) ? response.onResponseReceivedCommands : [])
      .concat(Array.isArray(response.onResponseReceivedEndpoints) ? response.onResponseReceivedEndpoints : []);
    actions.forEach(function (a) {
      if (!a) return;
      roots.push(
        a.appendContinuationItemsAction,
        a.reloadContinuationItemsCommand,
        a.replaceEnclosingAction,
      );
    });
    var keys = [
      'primaryContents',
      'tvSurfaceContentRenderer',
      'sectionListRenderer',
      'gridRenderer',
      'richGridRenderer',
      'contents',
      'items',
      'content',
      'shelfRenderer',
      'horizontalListRenderer',
      'itemSectionRenderer',
      'tvSecondaryNavRenderer',
      'tvSecondaryNavSectionRenderer',
      'sections',
      'tabs',
      'tabRenderer',
      'continuationItems',
      'richItemRenderer',
      'richSectionRenderer',
      'richShelfRenderer',
      'verticalListRenderer',
      'listViewModel',
      'listItems',
      'pivot',
      'results',
      'twoColumnSearchResultsRenderer',
    ];
    var nonVideoBrowse = [
      'feedNudgeRenderer',
      'searchBarRenderer',
      'messageRenderer',
      'backgroundPromoRenderer',
      'tvMessageRenderer',
      'errorScreenRenderer',
      'signInPromoRenderer',
      'upsellDialogRenderer',
      'channelRenderer',
      'compactChannelRenderer',
      'buttonRenderer',
    ];
    var touched = false;
    function hasNonVideoBrowse(obj) {
      return Boolean(
        obj &&
          typeof obj === 'object' &&
          nonVideoBrowse.some(function (k) {
            return Boolean(obj[k]);
          }),
      );
    }
    function visit(node, depth) {
      if (!node || depth > 28) return;
      if (Array.isArray(node)) {
        if (!node.length) touched = true;
        var write = 0;
        for (var i = 0; i < node.length; i++) {
          var card = node[i],
            wrapped = card && card.richItemRenderer ? card.richItemRenderer.content : card;
          if (isShortCard(card, wrapped)) {
            touched = true;
            continue;
          }
          if (identity(wrapped)) {
            touched = true;
            if (!keep(wrapped)) continue;
          } else if (hasNonVideoBrowse(card)) {
            touched = true;
          }
          node[write++] = card;
          visit(card, depth + 1);
        }
        node.length = write;
      } else if (typeof node === 'object') {
        if (hasNonVideoBrowse(node)) touched = true;
        keys.forEach(function (key) {
          if (node[key]) visit(node[key], depth + 1);
        });
      }
    }
    roots.forEach(function (r) {
      visit(r, 0);
    });
    if (
      content.tvBrowseRenderer ||
      content.tvSearchResultsRenderer ||
      content.twoColumnBrowseResultsRenderer ||
      content.singleColumnBrowseResultsRenderer
    ) {
      touched = true;
    }
    return touched;
  }
  function isBrowse(hash) {
    var route = String(hash || '').replace(/^#\/?/, '');
    if (!route) return true;
    if (/FEplaylist|[?&]list=|\/playlist/i.test(route)) return false;
    return /^\?/.test(route) || /^(home|search|browse|surface|watch)(?:[/?]|$)/i.test(route);
  }
  return {
    identity: identity,
    playerIdentity: playerIdentity,
    evaluateIdentity: evaluateIdentity,
    evaluator: evaluator,
    filterPayload: filterPayload,
    isBrowse: isBrowse,
  };
});
