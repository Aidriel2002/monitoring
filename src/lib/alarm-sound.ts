"use client";

import { getAlarmPreset, type FunnyAlarmPresetId } from "@/lib/alarm-presets";

export const ALARM_VOLUME_MULTIPLIER = 3.0; // 300% master gain boost

let sharedCtx: AudioContext | null = null;
let masterCtx: AudioContext | null = null;
let masterOutput: GainNode | null = null;
let playGeneration = 0;
const activeNodes = new Set<AudioScheduledSourceNode>();
const decodedBuffers = new Map<string, AudioBuffer>();
const inflightDecodes = new Map<string, Promise<AudioBuffer | null>>();

function getOutputNode(ctx: AudioContext): AudioNode {
  if (masterOutput && masterCtx === ctx) {
    return masterOutput;
  }
  const masterGain = ctx.createGain();
  masterGain.gain.value = ALARM_VOLUME_MULTIPLIER;

  // Brickwall safety limiter prevents harsh clipping while preserving 300% boost.
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -1;
  limiter.knee.value = 3;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.05;

  masterGain.connect(limiter);
  limiter.connect(ctx.destination);

  masterCtx = ctx;
  masterOutput = masterGain;
  return masterGain;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new Ctx();
  }
  return sharedCtx;
}

/**
 * Resume/unlock the shared AudioContext (call from user interactions).
 * Returns true if the context is currently unlocked and ready to output audio.
 */
export async function unlockAlarmAudio(): Promise<boolean> {
  const ctx = getAudioContext();
  if (!ctx) return false;
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      return false;
    }
  }
  return ctx.state === "running";
}

export function isAlarmAudioBlocked(): boolean {
  const ctx = getAudioContext();
  return !ctx || ctx.state !== "running";
}

export function stopAllFunnyAlarms(): void {
  playGeneration++;
  for (const node of [...activeNodes]) {
    try {
      node.stop();
    } catch {
      // ignore already-stopped nodes
    }
    activeNodes.delete(node);
  }
}

async function loadAudioBuffer(
  ctx: AudioContext,
  audioUrl: string
): Promise<AudioBuffer | null> {
  const existing = decodedBuffers.get(audioUrl);
  if (existing) return existing;

  let pending = inflightDecodes.get(audioUrl);
  if (!pending) {
    pending = (async () => {
      try {
        const res = await fetch(audioUrl, { cache: "force-cache" });
        if (!res.ok) return null;
        const arr = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        decodedBuffers.set(audioUrl, decoded);
        return decoded;
      } catch {
        return null;
      } finally {
        inflightDecodes.delete(audioUrl);
      }
    })();
    inflightDecodes.set(audioUrl, pending);
  }
  return pending;
}

export function preloadFunnyAlarmAudio(soundId: FunnyAlarmPresetId): void {
  const preset = getAlarmPreset(soundId);
  if (!preset.audioUrl) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  void loadAudioBuffer(ctx, preset.audioUrl);
}

function startDecodedClip(
  ctx: AudioContext,
  buffer: AudioBuffer,
  options?: { loop?: boolean; maxDurationMs?: number }
): number {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const startAt = ctx.currentTime + 0.02;
  const clipMs = Math.max(500, Math.round(buffer.duration * 1000));

  if (options?.loop) {
    src.loop = true;
    const stopAfterSec = Math.max(0.5, (options.maxDurationMs ?? 30_000) / 1000);
    src.connect(getOutputNode(ctx));
    trackNode(src);
    src.start(startAt);
    src.stop(startAt + stopAfterSec);
    return Math.round(stopAfterSec * 1000);
  }

  src.loop = false;
  src.connect(getOutputNode(ctx));
  trackNode(src);
  src.start(startAt);
  return clipMs;
}

function trackNode(node: AudioScheduledSourceNode): void {
  activeNodes.add(node);
  node.onended = () => {
    activeNodes.delete(node);
  };
}

function playRooster(ctx: AudioContext, base: number): number {
  const notes: Array<{
    offset: number;
    dur: number;
    f0: number;
    f1: number;
    type: OscillatorType;
  }> = [
    { offset: 0.0, dur: 0.14, f0: 520, f1: 720, type: "sawtooth" },
    { offset: 0.17, dur: 0.12, f0: 660, f1: 790, type: "sawtooth" },
    { offset: 0.32, dur: 0.14, f0: 760, f1: 920, type: "sawtooth" },
    { offset: 0.49, dur: 0.72, f0: 980, f1: 580, type: "sawtooth" },
  ];

  for (const n of notes) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const t0 = base + n.offset;
    const t1 = t0 + n.dur;

    osc.type = n.type;
    osc.frequency.setValueAtTime(n.f0, t0);
    osc.frequency.exponentialRampToValueAtTime(n.f1, t1);

    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1400, t0);
    filter.Q.setValueAtTime(2.5, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.28, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc);
    osc.start(t0);
    osc.stop(t1 + 0.02);
  }
  return 1300;
}

function playClownHorn(ctx: AudioContext, base: number): number {
  const honks = [0.0, 0.28, 0.56];
  for (let i = 0; i < honks.length; i++) {
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const dur = i === 2 ? 0.38 : 0.19;
    const t0 = base + honks[i];
    const t1 = t0 + dur;

    osc1.type = "sawtooth";
    osc2.type = "square";
    osc1.frequency.setValueAtTime(340, t0);
    osc2.frequency.setValueAtTime(355, t0);
    osc1.frequency.exponentialRampToValueAtTime(310, t1);
    osc2.frequency.exponentialRampToValueAtTime(325, t1);

    filter.type = "bandpass";
    filter.frequency.setValueAtTime(950, t0);
    filter.Q.setValueAtTime(4, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.24, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc1);
    trackNode(osc2);
    osc1.start(t0);
    osc2.start(t0);
    osc1.stop(t1 + 0.02);
    osc2.stop(t1 + 0.02);
  }
  return 1000;
}

function playBoing(ctx: AudioContext, base: number): number {
  for (let i = 0; i < 2; i++) {
    const t0 = base + i * 0.65;
    const dur = 0.58;
    const t1 = t0 + dur;

    const osc = ctx.createOscillator();
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(190, t0);
    osc.frequency.exponentialRampToValueAtTime(640, t0 + 0.16);
    osc.frequency.exponentialRampToValueAtTime(310, t1);

    lfo.type = "sine";
    lfo.frequency.setValueAtTime(18, t0);
    lfoGain.gain.setValueAtTime(45, t0);

    lfo.connect(lfoGain);
    lfoGain.connect(osc.frequency);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.32, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc);
    trackNode(lfo);
    osc.start(t0);
    lfo.start(t0);
    osc.stop(t1 + 0.02);
    lfo.stop(t1 + 0.02);
  }
  return 1300;
}

function playRubberDuck(ctx: AudioContext, base: number): number {
  const squeaks = [0.0, 0.24, 0.56, 0.8];
  for (const offset of squeaks) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const t0 = base + offset;
    const dur = 0.16;
    const t1 = t0 + dur;

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(780, t0);
    osc.frequency.exponentialRampToValueAtTime(1480, t0 + 0.07);
    osc.frequency.exponentialRampToValueAtTime(690, t1);

    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1800, t0);
    filter.Q.setValueAtTime(3.2, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc);
    osc.start(t0);
    osc.stop(t1 + 0.02);
  }
  return 1050;
}

function playSadTrombone(ctx: AudioContext, base: number): number {
  const steps = [
    { offset: 0.0, dur: 0.28, f0: 293.66, f1: 285 },
    { offset: 0.3, dur: 0.28, f0: 277.18, f1: 268 },
    { offset: 0.6, dur: 0.28, f0: 261.63, f1: 252 },
    { offset: 0.9, dur: 0.72, f0: 246.94, f1: 185 },
  ];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const t0 = base + s.offset;
    const t1 = t0 + s.dur;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(s.f0, t0);
    osc.frequency.exponentialRampToValueAtTime(s.f1, t1);

    if (i === steps.length - 1) {
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.setValueAtTime(7.5, t0);
      lfoGain.gain.setValueAtTime(9, t0);
      lfo.connect(lfoGain);
      lfoGain.connect(osc.frequency);
      trackNode(lfo);
      lfo.start(t0);
      lfo.stop(t1 + 0.02);
    }

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(1100, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.24, t0 + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc);
    osc.start(t0);
    osc.stop(t1 + 0.02);
  }
  return 1700;
}

function playUfo(ctx: AudioContext, base: number): number {
  const dur = 1.25;
  const t0 = base;
  const t1 = t0 + dur;

  const osc = ctx.createOscillator();
  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  const gain = ctx.createGain();

  osc.type = "sine";
  osc.frequency.setValueAtTime(480, t0);
  osc.frequency.linearRampToValueAtTime(920, t0 + 0.6);
  osc.frequency.linearRampToValueAtTime(420, t1);

  lfo.type = "sine";
  lfo.frequency.setValueAtTime(11, t0);
  lfoGain.gain.setValueAtTime(120, t0);
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);

  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(0.24, t0 + 0.06);
  gain.gain.setValueAtTime(0.24, t1 - 0.15);
  gain.gain.exponentialRampToValueAtTime(0.0001, t1);

  osc.connect(gain);
  gain.connect(getOutputNode(ctx));
  trackNode(osc);
  trackNode(lfo);
  osc.start(t0);
  lfo.start(t0);
  osc.stop(t1 + 0.02);
  lfo.stop(t1 + 0.02);
  return 1300;
}

function playChickenPanic(ctx: AudioContext, base: number): number {
  const clucks = [0.0, 0.14, 0.28, 0.42, 0.62, 0.78];
  for (let i = 0; i < clucks.length; i++) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const t0 = base + clucks[i];
    const dur = i >= 4 ? 0.18 : 0.1;
    const t1 = t0 + dur;

    osc.type = "square";
    const startFreq = i % 2 === 0 ? 540 : 720;
    osc.frequency.setValueAtTime(startFreq, t0);
    osc.frequency.exponentialRampToValueAtTime(startFreq * 1.6, t0 + dur * 0.45);
    osc.frequency.exponentialRampToValueAtTime(startFreq * 0.75, t1);

    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1350, t0);
    filter.Q.setValueAtTime(3.5, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.2, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t1);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(getOutputNode(ctx));
    trackNode(osc);
    osc.start(t0);
    osc.stop(t1 + 0.02);
  }
  return 1050;
}

/**
 * Play one of the preset funny alarm sounds using Web Audio API.
 * Never throws; reports `{ played: false }` when browser autoplay blocks audio.
 */
export function playFunnyAlarm(
  soundId: FunnyAlarmPresetId,
  options?: { loop?: boolean; maxDurationMs?: number }
): {
  played: boolean;
  durationMs: number;
} {
  try {
    const ctx = getAudioContext();
    if (!ctx) return { played: false, durationMs: 0 };

    if (ctx.state === "suspended") {
      // Attempt best-effort resume; if disallowed without gesture it stays suspended.
      void ctx.resume().catch(() => {});
    }

    if (ctx.state !== "running") {
      return { played: false, durationMs: 0 };
    }

    const preset = getAlarmPreset(soundId);
    if (preset.audioUrl) {
      const cached = decodedBuffers.get(preset.audioUrl);
      if (cached) {
        const dur = startDecodedClip(ctx, cached, options);
        return { played: true, durationMs: dur };
      }
      const gen = playGeneration;
      void loadAudioBuffer(ctx, preset.audioUrl).then((decoded) => {
        if (!decoded || gen !== playGeneration || ctx.state !== "running") return;
        startDecodedClip(ctx, decoded, options);
      });
      return {
        played: true,
        durationMs: options?.loop ? options.maxDurationMs ?? 30_000 : 5_000,
      };
    }

    const base = ctx.currentTime + 0.02;
    let durationMs = 1200;
    switch (soundId) {
      case "rooster":
        durationMs = playRooster(ctx, base);
        break;
      case "clown-horn":
        durationMs = playClownHorn(ctx, base);
        break;
      case "boing":
        durationMs = playBoing(ctx, base);
        break;
      case "rubber-duck":
        durationMs = playRubberDuck(ctx, base);
        break;
      case "sad-trombone":
        durationMs = playSadTrombone(ctx, base);
        break;
      case "ufo":
        durationMs = playUfo(ctx, base);
        break;
      case "chicken-panic":
        durationMs = playChickenPanic(ctx, base);
        break;
      default:
        durationMs = playRooster(ctx, base);
        break;
    }
    return { played: true, durationMs };
  } catch {
    return { played: false, durationMs: 0 };
  }
}
