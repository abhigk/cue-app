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
  }

  function nudge(deltaMs) {
    setManualOffsetMs((m) => m + deltaMs);
  }

  function seek(timeMs) {
    if (!syncPoint) return;
    const newOffset = timeMs - syncPoint.srtTimeMs;
    setManualOffsetMs(newOffset);
    setIsPaused(false);
    setPausedTime(0);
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
      className="min-h-screen w-full bg-black flex flex-col font-sans overflow-hidden"
      onClick={() => controlsVisible || setControlsVisible(true)}
    >
      {/* Dim overlay */}
      <div
        className="fixed inset-0 bg-black pointer-events-none transition-opacity duration-200 z-10"
        style={{ opacity: dim }}
      />

      {/* Main content area */}
      <div className="flex-1 flex flex-col justify-between relative z-20">
        {/* Header - appears when controls visible */}
        {controlsVisible && (
          <div
            className="flex items-center justify-between px-4 pt-4 pb-0"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setScreen("setup")}
              className="flex items-center gap-1 text-[#8a8a86] text-sm bg-black/60 rounded-full px-3 py-1.5 hover:bg-black/80 transition-colors"
            >
              <ChevronLeft size={16} /> Library
            </button>
            <span className="font-mono text-xs text-[#8a8a86] bg-black/60 rounded-full px-3 py-1.5">
              {formatMs(currentMovieMs)}
            </span>
            <button
              onClick={() => setShowSyncPanel(true)}
              className="flex items-center gap-1 text-[#E8A33D] text-sm bg-black/60 rounded-full px-3 py-1.5 hover:bg-black/80 transition-colors"
            >
              <RotateCcw size={14} /> Resync
            </button>
          </div>
        )}

        {/* Subtitle display area */}
        <div className="flex justify-center px-6 py-8">
          <p
            className="text-center text-white font-semibold leading-snug"
            style={{
              fontSize: `${fontSize}px`,
              textShadow: "0 2px 10px rgba(0,0,0,0.9), 0 0 2px rgba(0,0,0,0.9)",
              opacity: 1 - dim * 0.5,
            }}
          >
            {activeEntry ? activeEntry.text : ""}
          </p>
        </div>

        {/* Correction toast */}
        {correctionToast && (
          <div className="flex justify-center px-4 pb-2 pointer-events-none">
            <div className="bg-[#1a1a1a] border border-[#E8A33D]/40 text-[#E8A33D] text-xs rounded-full px-4 py-1.5">
              {correctionToast}
            </div>
          </div>
        )}

        {/* Controls panel - appears when controls visible */}
        {controlsVisible && (
          <div
            className="flex flex-col gap-3 px-4 pb-6 bg-gradient-to-t from-black/90 via-black/80 to-transparent pt-6"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Timeline seek bar */}
            {syncPoint && totalDurationMs > 0 && (
              <div className="flex flex-col gap-2 pb-2 border-b border-[#2a2a2a]">
                <input
                  type="range"
                  min={0}
                  max={totalDurationMs}
                  value={currentMovieMs}
                  onChange={(e) => seek(Number(e.target.value))}
                  className="w-full h-2 bg-[#2a2a2a] rounded-lg appearance-none cursor-pointer accent-[#E8A33D]"
                  style={{
                    background: `linear-gradient(to right, #E8A33D 0%, #E8A33D ${progressPercent}%, #2a2a2a ${progressPercent}%, #2a2a2a 100%)`,
                  }}
                />
                <div className="flex justify-between text-[10px] text-[#5a5a56]">
                  <span>{formatMs(currentMovieMs)}</span>
                  <span>{formatMs(totalDurationMs)}</span>
                </div>
              </div>
            )}
            {/* mic auto-correct row */}
            <div className="bg-[#101010] border border-[#242424] rounded-lg px-3 py-2.5 flex flex-col gap-2">
              <div className="flex items-center justify-between">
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

            {/* Time adjustment buttons */}
            <div className="flex items-center justify-center gap-2">
              <button
                onClick={() => nudge(-5000)}
                className="bg-[#141414] border border-[#2a2a2a] text-[#e8e4da] text-xs rounded-full px-3 py-2 hover:bg-[#1a1a1a] transition-colors"
              >
                -5s
              </button>
              <button
                onClick={() => nudge(-500)}
                className="bg-[#141414] border border-[#2a2a2a] text-[#e8e4da] text-xs rounded-full px-3 py-2 hover:bg-[#1a1a1a] transition-colors"
              >
                -0.5s
              </button>
              {/* Pause button - only show when subtitle is active */}
              <button
                onClick={() => {
                  if (isPaused) {
                    setIsPaused(false);
                    setPausedTime(0);
                  } else {
                    setIsPaused(true);
                    setPausedTime(currentMovieMs);
                  }
                }}
                className="w-fit flex items-center justify-center gap-2 bg-[#E8A33D] hover:bg-[#d69329] text-black font-semibold rounded-lg px-4 py-2.5 transition-colors"
              >
                {isPaused ? (
                  <>
                    <Play size={16} className="ml-1" />
                  </>
                ) : (
                  <>
                    <Pause size={16} />
                  </>
                )}
              </button>

              <span className="text-[#5a5a56] text-xs w-16 text-center font-mono">
                {manualOffsetMs === 0
                  ? "on cue"
                  : `${manualOffsetMs > 0 ? "+" : ""}${(manualOffsetMs / 1000).toFixed(1)}s`}
              </span>
              <button
                onClick={() => nudge(500)}
                className="bg-[#141414] border border-[#2a2a2a] text-[#e8e4da] text-xs rounded-full px-3 py-2 hover:bg-[#1a1a1a] transition-colors"
              >
                +0.5s
              </button>
              <button
                onClick={() => nudge(5000)}
                className="bg-[#141414] border border-[#2a2a2a] text-[#e8e4da] text-xs rounded-full px-3 py-2 hover:bg-[#1a1a1a] transition-colors"
              >
                +5s
              </button>
            </div>

            {/* Font size adjustment */}
            <div className="flex items-center gap-3">
              <span className="text-[#8a8a86] text-xs w-6">Aa</span>
              <button
                onClick={() => setFontSize((f) => Math.max(18, f - 2))}
                className="text-[#8a8a86] hover:text-[#F5F2EA] transition-colors"
              >
                <Minus size={16} />
              </button>
              <input
                type="range"
                min={18}
                max={56}
                value={fontSize}
                onChange={(e) => setFontSize(Number(e.target.value))}
                className="flex-1 accent-[#E8A33D]"
              />
              <button
                onClick={() => setFontSize((f) => Math.min(56, f + 2))}
                className="text-[#8a8a86] hover:text-[#F5F2EA] transition-colors"
              >
                <Plus size={16} />
              </button>
            </div>

            {/* Dim adjustment */}
            <div className="flex items-center gap-3">
              <Sun size={14} className="text-[#8a8a86]" />
              <input
                type="range"
                min={0}
                max={0.85}
                step={0.01}
                value={dim}
                onChange={(e) => setDim(Number(e.target.value))}
                className="flex-1 accent-[#E8A33D]"
              />
              <span className="text-[#5a5a56] text-[10px] w-10 text-right">
                dim
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Sync panel modal - fixed overlay */}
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
