/* Plays the song show's audio on this device, in step with the Pi.

   The whole MP3 is downloaded into memory before it plays, so playback never waits on
   Wi-Fi. Drift against the Pi is measured from the least-delayed of the recent state
   polls, so network jitter is not mistaken for drift. Small drift is worked off by
   playing up to 3% faster or slower (pitch is preserved); only a large gap, after a
   seek or a stall, jumps. Jumping on every small difference is what made playback
   stutter: each jump re-buffered, fell behind and caused the next jump. */
(function () {
  "use strict";
  const JUMP_SECONDS = 0.8;          // further off than this: jump straight there
  const SETTLED_SECONDS = 0.04;      // closer than this: play at normal speed
  const MAX_RATE_CHANGE = 0.03;
  const CORRECTION_SECONDS = 4;      // a drift is worked off over about this long
  const JUMP_COOLDOWN_MS = 3000;     // let a jump settle before judging drift again
  const SAMPLE_WINDOW = 6;           // state polls (about 3 s) for the jitter filter
  const NETWORK_SECONDS = 0.02;      // even the fastest poll took about this long
  const HAVE_FUTURE_DATA = 3;

  let audio = null;
  let attachedUrl = null;
  let source = { id: null, url: null, progress: 0, failed: false };
  let samples = [];
  let lastJump = -Infinity;
  let blocked = false;               // the browser refused to play without a tap
  let silentUrl = null;

  function clamp(value, limit) { return Math.max(-limit, Math.min(limit, value)); }

  function element() {
    if (!audio) {
      audio = new Audio();
      audio.preload = "auto";
      audio.preservesPitch = true;
    }
    return audio;
  }

  function streamUrl(id) { return "/api/songs/" + encodeURIComponent(id) + "/audio"; }

  function download(entry) {
    return fetch(streamUrl(entry.id)).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      const total = Number(response.headers.get("Content-Length")) || 0;
      if (!response.body || !total) return response.blob();
      const reader = response.body.getReader();
      const chunks = [];
      let received = 0;
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) return new Blob(chunks, { type: "audio/mpeg" });
          chunks.push(step.value);
          received += step.value.length;
          entry.progress = received / total;
          return pump();
        });
      }
      return pump();
    });
  }

  /* Start downloading a song's audio; only the latest song is kept in memory. */
  function prepare(id) {
    if (!id || source.id === id) return;
    if (source.url) URL.revokeObjectURL(source.url);
    const entry = { id: id, url: null, progress: 0, failed: false };
    source = entry;
    download(entry).then(function (blob) {
      if (source === entry) {
        entry.url = URL.createObjectURL(blob);
        entry.progress = 1;
      }
    }).catch(function () {
      if (source === entry) entry.failed = true;   // fall back to streaming
    });
  }

  function playableUrl(id) {
    if (source.id !== id) return null;
    return source.url || (source.failed ? streamUrl(id) : null);
  }

  /* A short silent WAV, played inside a tap so mobile browsers allow audio later. */
  function silentWav() {
    const samplesCount = 800;
    const bytes = new Uint8Array(44 + samplesCount);
    const view = new DataView(bytes.buffer);
    const text = function (offset, value) {
      for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
    };
    text(0, "RIFF"); view.setUint32(4, 36 + samplesCount, true); text(8, "WAVE");
    text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    text(36, "data"); view.setUint32(40, samplesCount, true);
    bytes.fill(128, 44);
    return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  }

  /* Call from a tap: allows playback on this device and starts the download. */
  function unlock(id) {
    prepare(id);
    const player = element();
    if (!attachedUrl) {
      silentUrl = silentUrl || silentWav();
      player.src = silentUrl;
      player.play().then(function () { player.pause(); }).catch(function () {});
    } else if (player.paused) {
      player.play().then(function () { player.pause(); }).catch(function () {});
    }
    blocked = false;
  }

  function attach(url) {
    const player = element();
    if (attachedUrl === url) return player;
    player.src = url;
    attachedUrl = url;
    samples = [];
    return player;
  }

  function jumpTo(player, seconds) {
    player.currentTime = Math.max(0, seconds);
    lastJump = performance.now();
    samples = [];
  }

  function play(player) {
    player.play().then(function () { blocked = false; }).catch(function () { blocked = true; });
  }

  /* Follow the Pi's song position, from a state poll received at ``receivedAt``. */
  function sync(song, receivedAt) {
    prepare(song.id);
    const url = playableUrl(song.id);
    if (!url) return;                                  // still downloading
    const player = attach(url);
    if (song.paused) {                                 // hold still, ready to resume
      player.pause();
      player.playbackRate = 1;
      if (Math.abs(player.currentTime - song.position) > 0.05) jumpTo(player, song.position);
      return;
    }
    const age = (performance.now() - receivedAt) / 1000 + NETWORK_SECONDS;
    const expected = Math.min(song.duration, song.position + age);
    const settling = performance.now() - lastJump < JUMP_COOLDOWN_MS;
    if (player.paused || player.readyState < HAVE_FUTURE_DATA) {
      // Starting, or the decoder is catching up: line up once, then let it play.
      if (!settling && Math.abs(player.currentTime - expected) > JUMP_SECONDS / 2) {
        jumpTo(player, expected);
      }
      if (player.paused && !blocked) play(player);
      return;
    }
    if (settling) return;
    // A delayed poll makes the Pi look behind, so this device looks ahead; the smallest
    // recent difference is the poll the network delayed least.
    samples.push(player.currentTime - expected);
    if (samples.length > SAMPLE_WINDOW) samples.shift();
    const drift = Math.min.apply(null, samples);
    if (Math.abs(drift) > JUMP_SECONDS) {
      jumpTo(player, player.currentTime - drift);
      return;
    }
    const rate = Math.abs(drift) > SETTLED_SECONDS
      ? 1 - clamp(drift / CORRECTION_SECONDS, MAX_RATE_CHANGE) : 1;
    if (Math.abs(player.playbackRate - rate) > 0.002) player.playbackRate = rate;
  }

  function stop() {
    if (!audio) return;
    audio.pause();
    audio.playbackRate = 1;
  }

  function rewind() {
    if (audio && attachedUrl) audio.currentTime = 0;
    samples = [];
  }

  function jump(seconds) {
    if (audio && attachedUrl) jumpTo(audio, seconds);
  }

  /* A line for the status text while this device is not ready to play along. */
  function status(id) {
    if (blocked) return "Tap the phone button again to allow audio on this device.";
    if (source.id === id && !source.url && !source.failed) {
      return "Loading song audio on this device " + Math.round(source.progress * 100) + "%…";
    }
    return "";
  }

  window.DeviceAudio = {
    prepare: prepare, unlock: unlock, sync: sync, stop: stop, rewind: rewind, jump: jump, status: status,
  };
})();
