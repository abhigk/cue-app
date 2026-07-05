import { useState, useEffect, useRef, useCallback } from "react";
import {
  Upload,
  Search,
  RotateCcw,
  ChevronLeft,
  Plus,
  Minus,
  Sun,
  Mic,
  MicOff,
  Pause,
  Play,
  Maximize,
  Minimize,
} from "lucide-react";

// --- SRT parsing -----------------------------------------------------------

function timeToMs(t) {
  const [h, m, rest] = t.split(":");
  const [s, ms] = rest.split(",");
  return (
    parseInt(h, 10) * 3600000 +
    parseInt(m, 10) * 60000 +
    parseInt(s, 10) * 1000 +
    parseInt(ms, 10)
  );
}

function parseSRT(raw) {
  const blocks = raw
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .filter(Boolean);
  const entries = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeLineIdx === -1) continue;
    const timeLine = lines[timeLineIdx];
    const [startRaw, endRaw] = timeLine
      .split("-->")
      .map((s) => s.trim().split(" ")[0]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join(" ")
      .trim();
    if (!text) continue;
    try {
      entries.push({ start: timeToMs(startRaw), end: timeToMs(endRaw), text });
    } catch (e) {
      // skip malformed block
    }
  }
  return entries.sort((a, b) => a.start - b.start);
}

function formatMs(ms) {
  if (ms < 0) ms = 0;
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}:${s
    .toString()
    .padStart(2, "0")}`;
}

// Small "fine-tune" offset only — readable as seconds, since large jumps now
// go through the seek bar instead of the nudge buttons.
function formatOffset(ms) {
  if (ms === 0) return "on cue";
  const sign = ms > 0 ? "+" : "-";
  return `${sign}${(Math.abs(ms) / 1000).toFixed(1)}s`;
}

// --- Decorative academy-leader countdown ring (signature element) ---------

function LeaderRing({ size = 220 }) {
  const ticks = Array.from({ length: 12 });
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 220 220"
      className="opacity-70"
    >
      <circle
        cx="110"
        cy="110"
        r="98"
        fill="none"
        stroke="#3a2f1c"
        strokeWidth="1.5"
      />
      <circle
        cx="110"
        cy="110"
        r="70"
        fill="none"
        stroke="#3a2f1c"
        strokeWidth="1"
      />
      <line
        x1="110"
        y1="12"
        x2="110"
        y2="208"
        stroke="#3a2f1c"
        strokeWidth="1"
      />
      <line
        x1="12"
        y1="110"
        x2="208"
        y2="110"
        stroke="#3a2f1c"
        strokeWidth="1"
      />
      {ticks.map((_, i) => {
        const angle = (i / 12) * Math.PI * 2 - Math.PI / 2;
        const x1 = 110 + Math.cos(angle) * 92;
        const y1 = 110 + Math.sin(angle) * 92;
        const x2 = 110 + Math.cos(angle) * 98;
        const y2 = 110 + Math.sin(angle) * 98;
        return (
          <line
            key={i}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke="#E8A33D"
            strokeWidth="2"
          />
        );
      })}
    </svg>
  );
}

// --- Speech-activity helpers for mic-based drift correction ----------------
// NOTE: we have no reference audio track of the film, so this can't do
// Shazam-style identification. Instead it treats the subtitle timing itself
// as a rough "speech activity" signal (dialogue lines = sound happening) and
// cross-correlates that against what the microphone actually hears, to
// nudge out small clock drift after you've already done a manual sync.

function isSpeakingAtTime(entries, idxRef, t, padMs) {
  // advance a forward-moving pointer since t is called with increasing values
  while (idxRef.i < entries.length - 1 && entries[idxRef.i].end + padMs < t) {
    idxRef.i++;
  }
  const e = entries[idxRef.i];
  if (!e) return false;
  return t >= e.start - padMs && t <= e.end + padMs;
}

function correlateShift(entries, samples) {
  // samples: [{ movieTime, speaking }] in chronological order
  let bestShift = 0;
  let bestScore = -1;
  let baseScore = 0;
  for (let shift = -4000; shift <= 4000; shift += 200) {
    const idxRef = { i: 0 };
    let score = 0;
    for (let s = 0; s < samples.length; s++) {
      const expected = isSpeakingAtTime(
        entries,
        idxRef,
        samples[s].movieTime + shift,
        150,
      );
      if (expected === samples[s].speaking) score++;
    }
    if (shift === 0) baseScore = score;
    if (score > bestScore) {
      bestScore = score;
      bestShift = shift;
    }
  }
  return {
    shift: bestShift,
    confidence: bestScore / samples.length,
    improvement: (bestScore - baseScore) / samples.length,
  };
}

// --- Main app ---------------------------------------------------------------

export default function CueApp() {
  const [screen, setScreen] = useState("setup");
  const [fileName, setFileName] = useState("");
  const [entries, setEntries] = useState([]);
  const [query, setQuery] = useState("");
  const [showSyncPanel, setShowSyncPanel] = useState(false);

  const [syncPoint, setSyncPoint] = useState(null);
  const [manualOffsetMs, setManualOffsetMs] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());

  const [fontSize, setFontSize] = useState(34);
  const [dim, setDim] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isPaused, setIsPaused] = useState(false);
  const [pausedTime, setPausedTime] = useState(0);
  const hideTimer = useRef(null);
  const wakeLockRef = useRef(null);
  const fileInputRef = useRef(null);
  const pauseStartedAtRef = useRef(null);
  const rootRef = useRef(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenSupported, setFullscreenSupported] = useState(true);

  // --- mic auto-correction state ---
  const [autoCorrectOn, setAutoCorrectOn] = useState(false);
  const [micStatus, setMicStatus] = useState("idle"); // idle | requesting | listening | denied | error
  const [activityBars, setActivityBars] = useState(Array(24).fill(false));
  const [correctionToast, setCorrectionToast] = useState(null);

  const audioCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const streamRef = useRef(null);
  const timeDataRef = useRef(null);
  const noiseHistoryRef = useRef([]);
  const sampleBufferRef = useRef([]);
  const sampleIntervalRef = useRef(null);
  const correlateIntervalRef = useRef(null);

  // refs mirroring latest sync state so the sampling loop always sees fresh values
  const syncPointRef = useRef(null);
  const offsetRef = useRef(0);
  useEffect(() => {
    syncPointRef.current = syncPoint;
  }, [syncPoint]);
  useEffect(() => {
    offsetRef.current = manualOffsetMs;
  }, [manualOffsetMs]);

  const handleFile = useCallback((file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const parsed = parseSRT(String(e.target.result));
      setEntries(parsed);
      setFileName(file.name);
    };
    reader.readAsText(file);
  }, []);

  useEffect(() => {
    if (screen !== "display") return;
    const id = setInterval(() => setNowTick(Date.now()), 100);
    return () => clearInterval(id);
  }, [screen]);

  useEffect(() => {
    async function requestLock() {
      try {
        if (screen === "display" && "wakeLock" in navigator) {
          wakeLockRef.current = await navigator.wakeLock.request("screen");
        }
      } catch (e) {}
    }
    requestLock();
    return () => {
      try {
        wakeLockRef.current?.release?.();
      } catch (e) {}
    };
  }, [screen]);

  // Real Fullscreen API is a bonus, not a requirement — iOS Safari doesn't
  // support it for regular pages (only <video>), so the button below always
  // hides the on-screen UI regardless, and additionally requests true
  // fullscreen wherever the browser allows it.
  useEffect(() => {
    const el = document.documentElement;
    const supported = !!(
      el.requestFullscreen ||
      el.webkitRequestFullscreen ||
      el.msRequestFullscreen
    );
    setFullscreenSupported(supported);

    function onChange() {
      const fsEl =
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.msFullscreenElement;
      // if fullscreen was exited some other way (ESC key, system back
      // gesture) bring the controls back so the person isn't stuck staring
      // at a bare screen with no way to get them back
      if (!fsEl) {
        setIsFullscreen(false);
        setControlsVisible(true);
      } else {
        setIsFullscreen(true);
      }
    }
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    document.addEventListener("msfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
      document.removeEventListener("msfullscreenchange", onChange);
    };
  }, []);

  function toggleFullscreen() {
    const el = rootRef.current || document.documentElement;
    const fsEl =
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.msFullscreenElement;

    if (!isFullscreen) {
      // hide the UI immediately — this is the part that works everywhere,
      // including iOS where the API call below is a no-op
      clearTimeout(hideTimer.current);
      setControlsVisible(false);
      setIsFullscreen(true);
      if (fullscreenSupported && !fsEl) {
        try {
          const request =
            el.requestFullscreen ||
            el.webkitRequestFullscreen ||
            el.msRequestFullscreen;
          request?.call(el);
        } catch (e) {
          // sandboxed/embedded contexts can block this — UI is already
          // hidden regardless, so nothing more to do
        }
      }
    } else {
      setControlsVisible(true);
      setIsFullscreen(false);
      if (fsEl) {
        try {
          const exit =
            document.exitFullscreen ||
            document.webkitExitFullscreen ||
            document.msExitFullscreen;
          exit?.call(document);
        } catch (e) {}
      }
    }
  }

  useEffect(() => {
    if (screen !== "display") return;
    if (!controlsVisible) return;
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControlsVisible(false), 3500);
    return () => clearTimeout(hideTimer.current);
  }, [controlsVisible, screen, nowTick]);

  // --- mic lifecycle ---
  useEffect(() => {
    if (!(autoCorrectOn && screen === "display")) {
      // tear down if running
      clearInterval(sampleIntervalRef.current);
      clearInterval(correlateIntervalRef.current);
      streamRef.current?.getTracks?.().forEach((t) => t.stop());
      audioCtxRef.current?.close?.().catch(() => {});
      audioCtxRef.current = null;
      analyserRef.current = null;
      streamRef.current = null;
      sampleBufferRef.current = [];
      noiseHistoryRef.current = [];
      return;
    }

    let cancelled = false;

    async function start() {
      setMicStatus("requesting");
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        source.connect(analyser);
        audioCtxRef.current = ctx;
        analyserRef.current = analyser;
        timeDataRef.current = new Uint8Array(analyser.fftSize);
        setMicStatus("listening");

        sampleIntervalRef.current = setInterval(() => {
          const analyserNode = analyserRef.current;
          if (!analyserNode || !syncPointRef.current) return;
          const data = timeDataRef.current;
          analyserNode.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / data.length);

          noiseHistoryRef.current.push(rms);
          if (noiseHistoryRef.current.length > 60)
            noiseHistoryRef.current.shift();
          const sorted = [...noiseHistoryRef.current].sort((a, b) => a - b);
          const floor = sorted[Math.floor(sorted.length * 0.25)] ?? rms;
          const speaking = rms > floor * 1.6 + 0.006;

          const ts = Date.now();
          const movieTime =
            syncPointRef.current.srtTimeMs +
            offsetRef.current +
            (ts - syncPointRef.current.deviceTimestamp);

          sampleBufferRef.current.push({ ts, movieTime, speaking });
          const cutoff = ts - 24000;
          sampleBufferRef.current = sampleBufferRef.current.filter(
            (s) => s.ts > cutoff,
          );

          setActivityBars((prev) => [...prev.slice(-23), speaking]);
        }, 150);

        correlateIntervalRef.current = setInterval(() => {
          const buf = sampleBufferRef.current;
          if (buf.length < 60 || entries.length === 0) return;
          const { shift, confidence, improvement } = correlateShift(
            entries,
            buf,
          );
          if (shift !== 0 && confidence > 0.68 && improvement > 0.08) {
            setManualOffsetMs((m) => m + shift);
            setCorrectionToast(
              `Adjusted ${shift > 0 ? "+" : ""}${(shift / 1000).toFixed(1)}s · ${Math.round(
                confidence * 100,
              )}% confidence`,
            );
            sampleBufferRef.current = [];
            setTimeout(() => setCorrectionToast(null), 4000);
          }
        }, 12000);
      } catch (err) {
        if (!cancelled) setMicStatus("denied");
      }
    }

    start();

    return () => {
      cancelled = true;
      clearInterval(sampleIntervalRef.current);
      clearInterval(correlateIntervalRef.current);
      streamRef.current?.getTracks?.().forEach((t) => t.stop());
      audioCtxRef.current?.close?.().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCorrectOn, screen]);

  const currentMovieMs = isPaused
    ? pausedTime
    : syncPoint
      ? syncPoint.srtTimeMs +
        manualOffsetMs +
        (nowTick - syncPoint.deviceTimestamp)
      : 0;

  const activeEntry = syncPoint
    ? entries.find((e) => currentMovieMs >= e.start && currentMovieMs <= e.end)
    : null;

  const filtered = query.trim()
    ? entries
        .filter((e) =>
          e.text.toLowerCase().includes(query.trim().toLowerCase()),
        )
        .slice(0, 40)
    : entries.slice(0, 12);

  function doSync(entry) {
    setSyncPoint({ srtTimeMs: entry.start, deviceTimestamp: Date.now() });
    setManualOffsetMs(0);
    setNowTick(Date.now());
    setShowSyncPanel(false);
    setQuery("");
    setScreen("display");
    setControlsVisible(true);
    setIsPaused(false);
    setPausedTime(0);
    pauseStartedAtRef.current = null;
  }

  function nudge(deltaMs) {
    setManualOffsetMs((m) => m + deltaMs);
  }

  function seek(timeMs) {
    if (!syncPoint) return;
    // reset the anchor to "now" so the clock continues cleanly from here,
    // regardless of whether we were paused or how much drift had built up
    setSyncPoint({ srtTimeMs: timeMs, deviceTimestamp: Date.now() });
    setManualOffsetMs(0);
    setNowTick(Date.now());
    if (isPaused) setPausedTime(timeMs);
  }

  function togglePause() {
    if (isPaused) {
      // resume: fold the paused duration into the offset so the clock
      // continues from exactly where it left off, instead of jumping
      // forward by however long we were paused
      const pausedDuration =
        Date.now() - (pauseStartedAtRef.current ?? Date.now());
      setManualOffsetMs((m) => m + pausedDuration);
      setIsPaused(false);
      setPausedTime(0);
      pauseStartedAtRef.current = null;
    } else {
      setPausedTime(currentMovieMs);
      pauseStartedAtRef.current = Date.now();
      setIsPaused(true);
    }
  }

  const totalDurationMs =
    entries.length > 0 ? entries[entries.length - 1].end : 0;
  const progressPercent =
    totalDurationMs > 0 ? (currentMovieMs / totalDurationMs) * 100 : 0;

  // ---------------- SETUP SCREEN ----------------
  if (screen === "setup") {
    return (
      <div className="min-h-screen w-full bg-[#050505] text-[#F5F2EA] flex flex-col items-center px-6 py-10 font-sans">
        <div className="relative flex flex-col items-center mb-8">
          <div className="absolute -top-6 left-1/2 -translate-x-1/2">
            <LeaderRing />
          </div>
          <div className="relative pt-16 text-center">
            <h1 className="text-4xl tracking-[0.2em] font-bold text-[#E8A33D] uppercase">
              Cue
            </h1>
            <p className="text-[#8a8a86] text-sm mt-2 max-w-xs">
              Sync subtitles to any movie playing around you — no theater
              connection required.
            </p>
          </div>
        </div>

        {entries.length === 0 ? (
          <div className="w-full max-w-sm mt-6">
            <input
              ref={fileInputRef}
              type="file"
              accept=".srt"
              className="hidden"
              onChange={(e) => handleFile(e.target.files?.[0])}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              className="w-full border border-[#3a2f1c] rounded-xl py-8 flex flex-col items-center gap-3 hover:border-[#E8A33D] transition-colors"
            >
              <Upload size={28} className="text-[#E8A33D]" />
              <span className="text-[#F5F2EA] font-medium">
                Choose subtitle file
              </span>
              <span className="text-[#8a8a86] text-xs">
                .srt file from your device
              </span>
            </button>
          </div>
        ) : (
          <div className="w-full max-w-sm mt-4 flex flex-col gap-4">
            <div className="flex items-center justify-between text-sm">
              <div>
                <p className="text-[#F5F2EA] font-medium truncate max-w-[220px]">
                  {fileName}
                </p>
                <p className="text-[#8a8a86] text-xs">
                  {entries.length} lines loaded
                </p>
              </div>
              <button
                onClick={() => {
                  setEntries([]);
                  setFileName("");
                  setQuery("");
                }}
                className="text-[#8a8a86] text-xs underline underline-offset-2"
              >
                change file
              </button>
            </div>

            <div>
              <p className="text-[#8a8a86] text-xs mb-2">
                Type a line you just heard in the movie, then tap it to sync.
              </p>
              <div className="relative">
                <Search
                  size={16}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-[#8a8a86]"
                />
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search dialogue..."
                  className="w-full bg-[#141414] border border-[#2a2a2a] rounded-lg py-3 pl-9 pr-3 text-sm text-[#F5F2EA] placeholder-[#5a5a56] focus:outline-none focus:border-[#E8A33D]"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1 max-h-80 overflow-y-auto">
              {filtered.map((e, i) => (
                <button
                  key={i}
                  onClick={() => doSync(e)}
                  className="text-left bg-[#101010] hover:bg-[#1a1a1a] border border-[#242424] rounded-lg px-3 py-2.5 transition-colors"
                >
                  <span className="font-mono text-[11px] text-[#E8A33D] block mb-1">
                    {formatMs(e.start)}
                  </span>
                  <span className="text-sm text-[#e8e4da] leading-snug">
                    {e.text}
                  </span>
                </button>
              ))}
              {filtered.length === 0 && (
                <p className="text-[#5a5a56] text-sm text-center py-6">
                  No matching lines found.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // ---------------- DISPLAY SCREEN ----------------
  return (
    <div
      ref={rootRef}
      className="min-h-screen w-full bg-black flex flex-col font-sans overflow-hidden select-none"
      onClick={() => controlsVisible || setControlsVisible(true)}
    >
      {/* consistent custom slider thumb styling, shared by every range input on this screen */}
      <style>{`
        .cue-slider {
          -webkit-appearance: none;
          appearance: none;
          height: 4px;
          border-radius: 999px;
          outline: none;
        }
        .cue-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          width: 16px;
          height: 16px;
          border-radius: 999px;
          background: #F5F2EA;
          border: 2px solid #E8A33D;
          cursor: pointer;
          margin-top: 0px;
        }
        .cue-slider::-moz-range-thumb {
          width: 16px;
          height: 16px;
          border-radius: 999px;
          background: #F5F2EA;
          border: 2px solid #E8A33D;
          cursor: pointer;
        }
        .cue-slider::-moz-range-track {
          height: 4px;
          border-radius: 999px;
          background: transparent;
        }
        @keyframes cueFadeIn {
          from { opacity: 0; transform: translateY(4px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .cue-subtitle-fade {
          animation: cueFadeIn 0.18s ease-out;
        }
      `}</style>

      {/* Dim overlay */}
      <div
        className="fixed inset-0 bg-black pointer-events-none transition-opacity duration-200 z-10"
        style={{ opacity: dim }}
      />

      <div className="flex-1 relative z-20">
        {/* Subtitle — always dead-center on screen, regardless of whether
            the header/controls are shown or hidden */}
        <div className="absolute inset-0 flex items-center justify-center px-6 pointer-events-none">
          <p
            key={activeEntry ? activeEntry.start : "none"}
            className="text-center text-white font-semibold leading-snug cue-subtitle-fade"
            style={{
              fontSize: `${fontSize}px`,
              textShadow: "0 2px 10px rgba(0,0,0,0.9), 0 0 2px rgba(0,0,0,0.9)",
              opacity: 1 - dim * 0.5,
            }}
          >
            {activeEntry ? activeEntry.text : ""}
          </p>
        </div>

        {/* Header */}
        {controlsVisible && (
          <div
            className="absolute top-0 left-0 right-0 flex items-center justify-between px-4 pt-4 z-30"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setScreen("setup")}
              className="flex items-center gap-1 text-[#8a8a86] text-sm bg-black/60 rounded-full px-3 py-1.5 hover:bg-black/80 transition-colors"
            >
              <ChevronLeft size={16} /> Library
            </button>
            <div className="flex items-center gap-2">
              <button
                onClick={toggleFullscreen}
                className="flex items-center justify-center text-[#8a8a86] bg-black/60 rounded-full w-8 h-8 hover:bg-black/80 hover:text-[#F5F2EA] transition-colors"
                aria-label={
                  isFullscreen ? "Exit fullscreen" : "Enter fullscreen"
                }
              >
                {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
              </button>
              <button
                onClick={() => setShowSyncPanel(true)}
                className="flex items-center gap-1 text-[#E8A33D] text-sm bg-black/60 rounded-full px-3 py-1.5 hover:bg-black/80 transition-colors"
              >
                <RotateCcw size={14} /> Resync
              </button>
            </div>
          </div>
        )}

        {correctionToast && (
          <div className="absolute top-16 left-0 right-0 flex justify-center px-4 pointer-events-none z-30">
            <div className="bg-[#1a1a1a] border border-[#E8A33D]/40 text-[#E8A33D] text-xs rounded-full px-4 py-1.5">
              {correctionToast}
            </div>
          </div>
        )}

        {/* Controls sheet */}
        {controlsVisible && (
          <div
            className="absolute bottom-0 left-0 right-0 flex flex-col gap-4 px-4 pb-6 pt-6 bg-gradient-to-t from-black/95 via-black/85 to-transparent z-30"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Timeline + transport, one unified card */}
            <div className="bg-[#0d0d0d] border border-[#242424] rounded-xl px-4 py-3.5 flex flex-col gap-3">
              {syncPoint && totalDurationMs > 0 && (
                <div className="flex flex-col gap-1.5">
                  <input
                    type="range"
                    min={0}
                    max={totalDurationMs}
                    value={currentMovieMs}
                    onChange={(e) => seek(Number(e.target.value))}
                    className="cue-slider w-full cursor-pointer"
                    style={{
                      background: `linear-gradient(to right, #E8A33D 0%, #E8A33D ${progressPercent}%, #2a2a2a ${progressPercent}%, #2a2a2a 100%)`,
                    }}
                  />
                  <div className="flex justify-between text-[10px] font-mono text-[#5a5a56]">
                    <span>{formatMs(currentMovieMs)}</span>
                    <span>{formatMs(totalDurationMs)}</span>
                  </div>
                </div>
              )}

              <div className="flex justify-between items-center">
                {/* Mic auto-correct */}
                <div className="bg-[#0d0d0d] border border-[#242424] rounded-xl px-4 py-3 flex flex-col gap-2 w-fit h-fit">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      onClick={() => setAutoCorrectOn((v) => !v)}
                      className="flex items-center gap-2 text-sm hover:opacity-80 transition-opacity"
                    >
                      {autoCorrectOn ? (
                        <Mic size={16} className="text-[#E8A33D]" />
                      ) : (
                        <MicOff size={16} className="text-[#8a8a86]" />
                      )}
                      <span
                        className={
                          autoCorrectOn ? "text-[#F5F2EA]" : "text-[#8a8a86]"
                        }
                      >
                        Auto-correct drift with mic
                      </span>
                    </button>
                    <div
                      className={`w-9 h-5 rounded-full flex items-center px-0.5 transition-colors cursor-pointer ${
                        autoCorrectOn ? "bg-[#E8A33D]" : "bg-[#2a2a2a]"
                      }`}
                      onClick={() => setAutoCorrectOn((v) => !v)}
                    >
                      <div
                        className={`w-4 h-4 rounded-full bg-black transition-transform ${
                          autoCorrectOn ? "translate-x-4" : ""
                        }`}
                      />
                    </div>
                  </div>

                  {autoCorrectOn && (
                    <div className="flex items-center gap-2">
                      <div className="flex items-end gap-[2px] h-4">
                        {activityBars.map((b, i) => (
                          <div
                            key={i}
                            className="w-[3px] rounded-sm"
                            style={{
                              height: b ? "100%" : "30%",
                              background: b ? "#E8A33D" : "#333",
                            }}
                          />
                        ))}
                      </div>
                      <span className="text-[10px] text-[#5a5a56] ml-auto">
                        {micStatus === "listening" && "listening"}
                        {micStatus === "requesting" && "requesting mic access…"}
                        {micStatus === "denied" && "mic permission denied"}
                        {micStatus === "error" && "mic unavailable"}
                      </span>
                    </div>
                  )}
                </div>

                {/*play btn */}
                <div className="flex items-center justify-center gap-3 pt-1">
                  <button
                    onClick={() => nudge(-500)}
                    className="text-[#8a8a86] text-xs px-2 py-1.5 hover:text-[#F5F2EA] transition-colors"
                  >
                    -0.5s
                  </button>
                  <button
                    onClick={togglePause}
                    className="flex items-center justify-center bg-[#E8A33D] hover:bg-[#d69329] text-black rounded-full w-11 h-11 transition-colors"
                  >
                    {isPaused ? (
                      <Play size={18} className="ml-0.5" />
                    ) : (
                      <Pause size={18} />
                    )}
                  </button>
                  <button
                    onClick={() => nudge(500)}
                    className="text-[#8a8a86] text-xs px-2 py-1.5 hover:text-[#F5F2EA] transition-colors"
                  >
                    +0.5s
                  </button>
                </div>

                {/* Display settings */}
                <div className="bg-[#0d0d0d] border border-[#242424] rounded-xl px-4 py-3 flex flex-col gap-3 w-1/4">
                  <div className="flex items-center gap-3">
                    <span className="text-[#8a8a86] text-xs w-6 shrink-0">
                      Aa
                    </span>
                    <button
                      onClick={() => setFontSize((f) => Math.max(18, f - 2))}
                      className="text-[#8a8a86] hover:text-[#F5F2EA] transition-colors shrink-0"
                    >
                      <Minus size={16} />
                    </button>
                    <input
                      type="range"
                      min={18}
                      max={56}
                      value={fontSize}
                      onChange={(e) => setFontSize(Number(e.target.value))}
                      className="cue-slider flex-1 cursor-pointer"
                      style={{
                        background: `linear-gradient(to right, #E8A33D 0%, #E8A33D ${((fontSize - 18) / (56 - 18)) * 100}%, #2a2a2a ${((fontSize - 18) / (56 - 18)) * 100}%, #2a2a2a 100%)`,
                      }}
                    />
                    <button
                      onClick={() => setFontSize((f) => Math.min(56, f + 2))}
                      className="text-[#8a8a86] hover:text-[#F5F2EA] transition-colors shrink-0"
                    >
                      <Plus size={16} />
                    </button>
                  </div>

                  <div className="flex items-center gap-3">
                    <Sun size={14} className="text-[#8a8a86] shrink-0" />
                    <input
                      type="range"
                      min={0}
                      max={0.85}
                      step={0.01}
                      value={dim}
                      onChange={(e) => setDim(Number(e.target.value))}
                      className="cue-slider flex-1 cursor-pointer"
                      style={{
                        background: `linear-gradient(to right, #E8A33D 0%, #E8A33D ${(dim / 0.85) * 100}%, #2a2a2a ${(dim / 0.85) * 100}%, #2a2a2a 100%)`,
                      }}
                    />
                    <span className="text-[#5a5a56] text-[10px] w-8 text-right shrink-0">
                      dim
                    </span>
                  </div>
                </div>
              </div>
              {manualOffsetMs !== 0 && (
                <p className="text-center text-[10px] font-mono text-[#5a5a56] -mt-1">
                  fine-tune: {formatOffset(manualOffsetMs)}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Resync panel */}
      {showSyncPanel && (
        <div
          className="fixed inset-0 bg-black/95 flex flex-col px-5 pt-8 pb-6 z-50"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-[#E8A33D] tracking-widest uppercase text-sm font-bold">
              Resync
            </h2>
            <button
              onClick={() => setShowSyncPanel(false)}
              className="text-[#8a8a86] text-sm hover:text-[#F5F2EA] transition-colors"
            >
              Cancel
            </button>
          </div>
          <div className="relative mb-3">
            <Search
              size={16}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-[#8a8a86] pointer-events-none"
            />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search the line you just heard..."
              className="w-full bg-[#141414] border border-[#2a2a2a] rounded-lg py-3 pl-9 pr-3 text-sm text-[#F5F2EA] placeholder-[#5a5a56] focus:outline-none focus:border-[#E8A33D]"
            />
          </div>
          <div className="flex flex-col gap-1 overflow-y-auto flex-1">
            {filtered.map((e, i) => (
              <button
                key={i}
                onClick={() => doSync(e)}
                className="text-left bg-[#101010] hover:bg-[#1a1a1a] border border-[#242424] rounded-lg px-3 py-2.5 transition-colors"
              >
                <span className="font-mono text-[11px] text-[#E8A33D] block mb-1">
                  {formatMs(e.start)}
                </span>
                <span className="text-sm text-[#e8e4da] leading-snug">
                  {e.text}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
