// In-page scripts injected by the session tool (Page.addScriptToEvaluateOnNewDocument).
//
// Everything here is TOOL instrumentation: it runs in the page before any
// client script, wraps the browser surfaces the client already uses
// (WebSocket, Math.random, performance.now / Date.now), and exposes a small
// window.__session* API the driver calls over CDP. No client code changes.
//
// Modes:
//   record - wraps the real WebSocket and records every frame plus real
//            user input (capture-phase listeners). The clock is quantized
//            to the 20 ms client tick so tick counts and clock-derived
//            packet bytes do not depend on timer wake jitter.
//   replay - replaces window.WebSocket with a fake whose inbound frames
//            the driver delivers from a recording, freezes the clock at
//            virtual times the driver sets, and keeps every outbound
//            send() for byte comparison.
//
// Both modes install the same seeded Math.random (mulberry32) and the
// same snapshot reader (window.__sessionSnapshot), so a recorded session
// and its replay observe the same deterministic surfaces.
//
// Known limits (documented in session.ts too): `new Date()` still reads
// the real clock (only Date.now is virtualized); Web Workers keep their
// own Math.random/clock; crypto.getRandomValues is left real (the
// websocket transport does not use it; only WebRTC world ids do).

const COMMON = `
(function () {
  "use strict";
  var SEED = (__SEED__ >>> 0) || 1;
  var MODE = "__MODE__";
  var TICK = __TICK_MS__;
  var realNow = performance.now.bind(performance);
  var realDateNow = Date.now.bind(Date);
  var perf0 = MODE === "replay" ? __PERF0__ : realNow();
  var epoch0 = MODE === "replay" ? __EPOCH0__ : realDateNow();
  var vt = __INIT_VT__;
  function elapsed() {
    return MODE === "replay" ? vt : Math.floor((realNow() - perf0) / TICK) * TICK;
  }
  function nowPerf() { return perf0 + elapsed(); }
  function nowDate() { return epoch0 + elapsed(); }

  var rngState = SEED;
  Math.random = function () {
    rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0;
    var t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  try { Object.defineProperty(performance, "now", { value: nowPerf, configurable: true, writable: true }); }
  catch (e) { try { performance.now = nowPerf; } catch (e2) {} }
  Date.now = function () { return nowDate(); };

  function b64encode(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
    }
    return btoa(s);
  }
  function b64decode(str) {
    var bin = atob(str);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function frameData(data) {
    if (typeof data === "string") return { text: data };
    if (data instanceof ArrayBuffer) return { b64: b64encode(new Uint8Array(data)) };
    if (ArrayBuffer.isView(data)) return { b64: b64encode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) };
    return null;
  }

  var S = { events: [], outbox: [], sockets: [], rtcUsed: false };
  function stamp() { return elapsed(); }
  function pushEvent(ev) { ev.t = stamp(); S.events.push(ev); }

  if (window.RTCPeerConnection) {
    var RealRTC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends RealRTC {
      constructor(cfg) { super(cfg); S.rtcUsed = true; }
    };
  }

  function snapNum(v, d) { var n = Number(v); return Number.isFinite(n) ? (n | 0) : d; }
  function fld(fn, d) { try { var v = fn(); return v === undefined || v === null ? d : v; } catch (e) { return d; } }
  function fldNum(fn, d) { return snapNum(fld(fn, null), d); }

  window.__sessionSnapshot = function () {
    try {
      if (typeof window.__tspsSessionSnapshot === "function") {
        var r = window.__tspsSessionSnapshot();
        var o = typeof r === "string" ? JSON.parse(r) : r;
        if (o && typeof o === "object") return o;
      }
    } catch (e) {}
    var c = null;
    try { c = window.osrsClient || window.__osrsClient || null; } catch (e) {}
    if (!c) return { ready: false };
    var out = { ready: true, tick: -1, controlled: -1, players: [], npcs: [], varps: [], varcInts: [], interfaces: { root: -1, open: [] } };
    out.controlled = fldNum(function () { return c.controlledPlayerServerId; }, -1);
    try {
      var pe = c.playerEcs;
      if (pe) {
        out.tick = fldNum(function () { return pe.getClientCycle(); }, -1);
        var ids = fld(function () { return Array.from(pe.getAllServerIds()); }, []);
        ids = ids.map(function (v) { return snapNum(v, -1); }).filter(function (v) { return v >= 0; });
        ids.sort(function (a, b) { return a - b; });
        for (var k = 0; k < ids.length; k++) {
          (function (id) {
            var i = fld(function () { return pe.getIndexForServerId(id); }, -1);
            if (i === undefined || i === null || i < 0) return;
            out.players.push({
              id: id,
              x: fldNum(function () { return pe.x && i < pe.x.length ? pe.x[i] : pe.getX(i); }, -1),
              y: fldNum(function () { return pe.y && i < pe.y.length ? pe.y[i] : pe.getY(i); }, -1),
              level: fldNum(function () { return pe.level && i < pe.level.length ? pe.level[i] : pe.getLevel(i); }, -1),
              rotation: fldNum(function () { return pe.rotation && i < pe.rotation.length ? pe.rotation[i] : pe.getRotation(i); }, -1),
              animSeq: fldNum(function () { return pe.animSeqId ? pe.animSeqId[i] : -1; }, -1),
              name: fld(function () { return pe.getName(i); }, null),
              combatLevel: fldNum(function () { return pe.getCombatLevel(i); }, -1),
              interaction: fldNum(function () { return pe.getInteractionIndex(i); }, -1)
            });
          })(ids[k]);
        }
      }
    } catch (e) {}
    try {
      var ne = c.npcEcs;
      if (ne) {
        var byEcs = {};
        fld(function () {
          var it = ne.getServerLinkedEcsIds();
          for (var v of it) byEcs[v | 0] = 1;
          return 1;
        }, null);
        if (ne.active) { for (var j = 1; j < ne.active.length; j++) { if (ne.active[j]) byEcs[j] = 1; } }
        var ecsIds = Object.keys(byEcs).map(function (v) { return Number(v); }).sort(function (a, b) { return a - b; });
        for (var m = 0; m < ecsIds.length; m++) {
          (function (ecsId) {
            out.npcs.push({
              ecs: ecsId,
              id: fldNum(function () { return ne.getServerId(ecsId); }, -1),
              type: fldNum(function () { return ne.getNpcTypeId(ecsId); }, -1),
              x: fldNum(function () { return ne.x && ecsId < ne.x.length ? ne.x[ecsId] : ne.getX(ecsId); }, -1),
              y: fldNum(function () { return ne.y && ecsId < ne.y.length ? ne.y[ecsId] : ne.getY(ecsId); }, -1),
              level: fldNum(function () { return ne.level && ecsId < ne.level.length ? ne.level[ecsId] : ne.getLevel(ecsId); }, -1),
              rotation: fldNum(function () { return ne.rotation && ecsId < ne.rotation.length ? ne.rotation[ecsId] : ne.getRotation(ecsId); }, -1),
              seq: fldNum(function () { return ne.getSeqId(ecsId); }, -1),
              interaction: fldNum(function () { return ne.getInteractionIndex(ecsId); }, -1)
            });
          })(ecsIds[m]);
        }
        out.npcs.sort(function (a, b) { return (a.id - b.id) || (a.ecs - b.ecs); });
      }
    } catch (e) {}
    try {
      var vm = c.varManager;
      if (vm && vm.values) {
        var vals = vm.values;
        for (var vi = 0; vi < vals.length; vi++) { var vv = vals[vi] | 0; if (vv !== 0) out.varps.push([vi, vv]); }
      }
      if (vm && vm.varcInts && typeof vm.varcInts.forEach === "function") {
        var pairs = [];
        vm.varcInts.forEach(function (v, k2) { pairs.push([k2 | 0, v | 0]); });
        pairs.sort(function (a, b) { return a[0] - b[0]; });
        out.varcInts = pairs;
      }
    } catch (e) {}
    try {
      var wm = c.widgetManager;
      if (wm) {
        out.interfaces.root = fldNum(function () { return wm.rootInterface; }, -1);
        var seen = {};
        var open = [];
        if (wm.interfaceParents && typeof wm.interfaceParents.forEach === "function") {
          wm.interfaceParents.forEach(function (p) {
            if (!p) return;
            var g = snapNum(p.group, -1);
            var ty = snapNum(p.type, 0);
            var key = g + "|" + ty;
            if (!seen[key]) { seen[key] = 1; open.push([g, ty]); }
          });
        }
        open.sort(function (a, b) { return (a[0] - b[0]) || (a[1] - b[1]); });
        out.interfaces.open = open;
      }
    } catch (e) {}
    return out;
  };

  window.__sessionCycle = function () {
    try {
      var c = window.osrsClient || window.__osrsClient;
      if (c && c.playerEcs && c.playerEcs.getClientCycle) return c.playerEcs.getClientCycle() | 0;
    } catch (e) {}
    try {
      if (typeof window.__tspsSessionSnapshot === "function") {
        var o = window.__tspsSessionSnapshot();
        var p = typeof o === "string" ? JSON.parse(o) : o;
        if (p && p.ready && typeof p.tick === "number") return p.tick | 0;
      }
    } catch (e) {}
    return -1;
  };

  window.__sessionBoot = function () {
    return { sockets: S.sockets.length, out: S.outbox.length, events: S.events.length, rtcUsed: S.rtcUsed, t: stamp() };
  };
`;

const RECORD_TAIL = `
  var RealWS = window.WebSocket;
  class SessionWS extends RealWS {
    constructor(url, protocols) {
      super(url, protocols);
      this.__sidx = S.sockets.length;
      S.sockets.push(this);
      var idx = this.__sidx;
      this.addEventListener("message", function (e) {
        var d = frameData(e.data);
        if (d) pushEvent({ dir: "in", sock: idx, data: d });
        else if (e.data instanceof Blob) {
          e.data.arrayBuffer().then(function (buf) {
            pushEvent({ dir: "in", sock: idx, data: { b64: b64encode(new Uint8Array(buf)) } });
          });
        }
      });
      this.addEventListener("open", function () { pushEvent({ dir: "open", sock: idx, url: String(url) }); });
      this.addEventListener("close", function (e) { pushEvent({ dir: "close", sock: idx, code: (e && e.code) | 0 }); });
    }
    send(data) {
      var d = frameData(data);
      if (d) pushEvent({ dir: "out", sock: this.__sidx, data: d });
      return super.send(data);
    }
  }
  window.WebSocket = SessionWS;

  function modsOf(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }
  var lastMove = -1000;
  window.addEventListener("mousedown", function (e) {
    pushEvent({ dir: "input", input: { kind: "mouse", type: "down", x: e.clientX | 0, y: e.clientY | 0, button: e.button | 0, buttons: e.buttons | 0, mods: modsOf(e) } });
  }, true);
  window.addEventListener("mouseup", function (e) {
    pushEvent({ dir: "input", input: { kind: "mouse", type: "up", x: e.clientX | 0, y: e.clientY | 0, button: e.button | 0, buttons: e.buttons | 0, mods: modsOf(e) } });
  }, true);
  window.addEventListener("mousemove", function (e) {
    var n = realNow();
    if (e.buttons === 0 && n - lastMove < 33) return;
    lastMove = n;
    pushEvent({ dir: "input", input: { kind: "mouse", type: "move", x: e.clientX | 0, y: e.clientY | 0, button: e.button | 0, buttons: e.buttons | 0, mods: modsOf(e) } });
  }, true);
  window.addEventListener("wheel", function (e) {
    pushEvent({ dir: "input", input: { kind: "wheel", x: e.clientX | 0, y: e.clientY | 0, dx: e.deltaX, dy: e.deltaY, mods: modsOf(e) } });
  }, true);
  window.addEventListener("keydown", function (e) {
    pushEvent({ dir: "input", input: { kind: "key", type: "down", code: e.code, key: e.key, mods: modsOf(e), repeat: !!e.repeat } });
  }, true);
  window.addEventListener("keyup", function (e) {
    pushEvent({ dir: "input", input: { kind: "key", type: "up", code: e.code, key: e.key, mods: modsOf(e), repeat: false } });
  }, true);

  window.__sessionDrain = function () {
    var ev = S.events;
    S.events = [];
    return { events: ev, t: stamp(), epoch0: epoch0, perf0: perf0, rtcUsed: S.rtcUsed, sockets: S.sockets.length };
  };
})();
`;

const REPLAY_TAIL = `
  class FakeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = String(url);
      this.readyState = 0;
      this.binaryType = "blob";
      this.bufferedAmount = 0;
      this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
      this.__sidx = S.sockets.length;
      S.sockets.push(this);
      var self = this;
      setTimeout(function () {
        if (self.readyState !== 0) return;
        self.readyState = 1;
        var ev = new Event("open");
        self.dispatchEvent(ev);
        if (typeof self.onopen === "function") self.onopen(ev);
      }, 0);
    }
    send(data) {
      if (this.readyState !== 1) return;
      var d = frameData(data);
      if (d) S.outbox.push({ sock: this.__sidx, t: vt, data: d });
    }
    close(code, reason) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      var ev = new Event("close");
      ev.code = code === undefined ? 1000 : code | 0;
      ev.reason = reason || "";
      ev.wasClean = true;
      this.dispatchEvent(ev);
      if (typeof this.onclose === "function") this.onclose(ev);
    }
  }
  FakeWS.prototype.CONNECTING = 0;
  FakeWS.prototype.OPEN = 1;
  FakeWS.prototype.CLOSING = 2;
  FakeWS.prototype.CLOSED = 3;
  window.WebSocket = FakeWS;

  window.__sessionDeliver = function (idx, frame) {
    var s = S.sockets[idx];
    if (!s) throw new Error("no fake socket at index " + idx + " (have " + S.sockets.length + ")");
    var data = frame.text !== undefined ? frame.text : b64decode(frame.b64).buffer;
    var ev = new MessageEvent("message", { data: data });
    s.dispatchEvent(ev);
    if (typeof s.onmessage === "function") s.onmessage(ev);
  };
  window.__sessionClose = function (idx, code) {
    var s = S.sockets[idx];
    if (!s) return;
    if (s.readyState !== 3) {
      s.readyState = 3;
      var ev = new Event("close");
      ev.code = code | 0;
      ev.reason = "";
      ev.wasClean = false;
      s.dispatchEvent(ev);
      if (typeof s.onclose === "function") s.onclose(ev);
    }
  };
  window.__sessionSetT = function (t) { vt = t; };
  window.__sessionOutbox = function () { return S.outbox; };
  window.__sessionActivity = function () {
    return { out: S.outbox.length, cycle: window.__sessionCycle(), t: vt, sockets: S.sockets.length, rtcUsed: S.rtcUsed };
  };
})();
`;

function fill(source: string, mode: "record" | "replay", seed: number, epoch0: number, perf0: number, initVt: number): string {
    return source
        .split("__SEED__")
        .join(String(seed >>> 0))
        .split("__EPOCH0__")
        .join(String(Math.trunc(epoch0)))
        .split("__PERF0__")
        .join(String(perf0))
        .split("__INIT_VT__")
        .join(String(Math.trunc(initVt)))
        .split("__TICK_MS__")
        .join("20")
        .split("__MODE__")
        .join(mode);
}

/** Prelude for recording against the live server. */
export function recordPrelude(seed: number): string {
    return fill(COMMON + RECORD_TAIL, "record", seed, 0, 0, 0);
}

/** Prelude for replay: fake WebSocket, virtual clock at the recording's epoch/perf bases. */
export function replayPrelude(seed: number, epoch0: number, perf0: number, initVt = 0): string {
    return fill(COMMON + REPLAY_TAIL, "replay", seed, epoch0, perf0, initVt);
}
