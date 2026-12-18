/*
 * Video playback. HLS (.m3u8) and VOD files use the TV's native player;
 * MPEG-TS live streams go through mpegts.js (Media Source Extensions).
 *
 * Streams drop, stall and get refused (busy connection slot) all the time, so the
 * player recovers by itself: on an error, an early end or a stall it reopens the
 * stream after a growing pause, switches a live channel to its other format after
 * repeated failures, and resumes movies where they were. It only gives up after
 * MAX_TOTAL attempts in a row, and retry() starts over from there.
 */
var Player = (function () {
  'use strict';

  var RETRY_DELAYS = [1000, 2000, 4000, 6000, 8000];
  var MAX_TOTAL = 8;            // attempts in a row before giving up
  var STALL_LIVE = 12000;       // no progress for this long while playing = stalled
  var STALL_VOD = 20000;
  var START_GRACE = 20000;      // how long a (re)load may take to show its first frame
  var HEALTHY = 20000;          // this much smooth playback forgives earlier failures

  var video, spinner, ts = null, token = 0, handlers = {};
  var cur = null;   // what should be playing; null when stopped

  function init(h) {
    handlers = h || {};
    video = Util.$('video');
    spinner = Util.$('spinner');
    video.addEventListener('waiting', function () { Util.show(spinner, true); });
    video.addEventListener('loadstart', function () { Util.show(spinner, true); });
    video.addEventListener('playing', function () { Util.show(spinner, false); });
    video.addEventListener('canplay', function () { Util.show(spinner, false); });
    video.addEventListener('seeking', function () { if (cur) cur.progressAt = Date.now(); });
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('ended', function () {
      if (!cur || cur.timer || cur.failed) return;
      // A live stream never really ends, and a movie that stops well before its end was cut off
      var dur = video.duration;
      if (cur.live || (isFinite(dur) && video.currentTime < dur - 10)) recover('ended');
      else if (handlers.onEnded) handlers.onEnded();
    });
    video.addEventListener('error', function () {
      if (!cur || cur.timer || cur.failed || !video.getAttribute('src')) return;
      recover('error');
    });
    window.addEventListener('online', function () {
      // Back online: don't wait for the next scheduled attempt
      if (cur && (cur.timer || cur.failed)) retry();
    });
    setInterval(watchdog, 2000);
  }

  function onTime() {
    if (!cur) return;
    var t = video.currentTime, now = Date.now();
    if (t !== cur.lastSeen) {
      cur.lastSeen = t;
      cur.progressAt = now;
      if (t > 0) cur.lastTime = t;
      if (!cur.playing) {
        cur.playing = true;
        cur.everPlayed = true;
        cur.okSince = now;
        if (cur.reconnecting) {
          cur.reconnecting = false;
          if (handlers.onRecovered) handlers.onRecovered();
        }
      } else if (cur.total && now - cur.okSince > HEALTHY) {
        cur.fails = 0;
        cur.total = 0;
      }
    }
    if (handlers.onTime) handlers.onTime();
  }

  function watchdog() {
    if (!cur || cur.timer || cur.failed || cur.userPaused || document.hidden) return;
    var limit = cur.playing ? (cur.live ? STALL_LIVE : STALL_VOD) : START_GRACE;
    if (Date.now() - cur.progressAt > limit) recover('stall');
  }

  function destroyTs() {
    if (!ts) return;
    try { ts.pause(); ts.unload(); ts.detachMediaElement(); ts.destroy(); } catch (e) { /* already torn down */ }
    ts = null;
  }

  // Close the current connection (also frees the provider's slot) without forgetting what to play
  function teardown() {
    token++;
    destroyTs();
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function playNative(url, startAt) {
    video.src = url;
    if (startAt) {
      var seekOnce = function () {
        video.removeEventListener('loadedmetadata', seekOnce);
        try { video.currentTime = startAt; } catch (e) { /* not seekable */ }
      };
      video.addEventListener('loadedmetadata', seekOnce);
    }
    var p = video.play();
    if (p && p.catch) p.catch(function () { /* failures surface via the error event or the watchdog */ });
  }

  function playTs(url, my) {
    Util.loadMpegts().then(function (mpegts) {
      if (my !== token) return;
      if (!mpegts.getFeatureList().mseLivePlayback) { playNative(url); return; }
      ts = mpegts.createPlayer(
        { type: 'mpegts', isLive: true, url: url },
        { enableWorker: false, lazyLoad: false, liveBufferLatencyChasing: true, autoCleanupSourceBuffer: true }
      );
      ts.on(mpegts.Events.ERROR, function () { if (my === token) recover('error'); });
      // The server closed a live stream
      ts.on(mpegts.Events.LOADING_COMPLETE, function () { if (my === token) recover('ended'); });
      ts.attachMediaElement(video);
      ts.load();
      var p = ts.play();
      if (p && p.catch) p.catch(function () {});
    }, function () {
      // No mpegts.js and no internet for the CDN copy: let the TV try the stream itself
      if (my === token) playNative(url);
    });
  }

  function load() {
    teardown();
    var my = token, src = cur.sources[cur.si];
    cur.playing = false;
    cur.lastSeen = -1;
    cur.progressAt = Date.now();
    Util.show(spinner, true);
    if (src.ts) playTs(src.url, my);
    else playNative(src.url, cur.live ? 0 : cur.lastTime);
  }

  function recover(reason) {
    if (!cur || cur.timer || cur.failed) return;
    cur.fails++;
    cur.total++;
    teardown();
    if (cur.total > MAX_TOTAL) {
      cur.failed = true;
      Util.show(spinner, false);
      if (handlers.onError) handlers.onError();
      return;
    }
    // A live channel tries its other format after repeated failures
    // (at once if this format has not played at all yet)
    if (cur.sources.length > 1 && cur.fails > (cur.everPlayed ? 2 : 0)) {
      cur.si = (cur.si + 1) % cur.sources.length;
      cur.fails = 1;
    }
    cur.reconnecting = true;
    Util.show(spinner, true);
    if (handlers.onReconnecting) handlers.onReconnecting(cur.total, reason);
    var mine = cur;
    cur.timer = setTimeout(function () {
      if (cur !== mine) return;
      cur.timer = null;
      load();
    }, RETRY_DELAYS[Math.min(cur.total, RETRY_DELAYS.length) - 1]);
  }

  /*
   * sources: a URL, or a list of { url, ts } to fall back through (a live channel's formats).
   * opts: { live: bool, ts: bool (for a single URL), startAt: seconds }
   */
  function play(sources, opts) {
    stop();
    opts = opts || {};
    if (typeof sources === 'string') sources = [{ url: sources, ts: !!(opts.live && opts.ts) }];
    cur = {
      sources: sources, si: 0, live: !!opts.live, lastTime: opts.startAt || 0,
      fails: 0, total: 0, timer: null, failed: false, userPaused: false,
      playing: false, everPlayed: false, reconnecting: false, okSince: 0, lastSeen: -1, progressAt: 0
    };
    load();
  }

  // Start over after giving up (or skip the wait before the next attempt)
  function retry() {
    if (!cur) return;
    if (cur.timer) { clearTimeout(cur.timer); cur.timer = null; }
    cur.failed = false;
    cur.fails = 0;
    cur.total = 0;
    cur.reconnecting = true;
    load();
  }

  function stop() {
    if (cur && cur.timer) clearTimeout(cur.timer);
    cur = null;
    teardown();
    Util.show(spinner, false);
  }

  function togglePause() {
    if (video.paused) video.play(); else video.pause();
    if (cur) {
      cur.userPaused = video.paused;
      cur.progressAt = Date.now();
    }
    return video.paused;
  }

  function seek(delta) {
    if (!isFinite(video.duration)) return;
    video.currentTime = Math.min(Math.max(video.currentTime + delta, 0), video.duration - 1);
  }

  function seekTo(sec) {
    if (!isFinite(video.duration)) return;
    video.currentTime = Math.min(Math.max(sec, 0), video.duration - 1);
  }

  return {
    init: init, play: play, stop: stop, retry: retry, togglePause: togglePause, seek: seek, seekTo: seekTo,
    time: function () { return video.currentTime || 0; },
    duration: function () { return isFinite(video.duration) ? video.duration : 0; },
    paused: function () { return video.paused; },
    failed: function () { return !!(cur && cur.failed); }
  };
})();
