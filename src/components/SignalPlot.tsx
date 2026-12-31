import { useEffect, useRef } from 'react';
import { Box } from '@mantine/core';
import type { ReceptionResult } from '../receiver/types';

const DEFAULT_WINDOW_MS = 256;
const MODE3_USEFUL_SYMBOL_MS = 1.008;
const CONSTELLATION_TAU_MS = 280;
const SPECTRUM_TAU_MS = 260;
const MIN_DECAY_ALPHA = 0.1;
const MAX_POINTS_PER_FRAME = 1800;

interface PlotLayout {
  w: number;
  h: number;
  dpr: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
  scale: number;
  pointColor: string;
  labelColor: string;
  backdrop: HTMLCanvasElement;
  trail: HTMLCanvasElement;
}

interface PlaybackState {
  firstSample: number | null;
  startedAt: number;
  lastFrameAt: number;
  pendingDecayDt: number;
  durationMs: number;
  // Constellation
  points: Float32Array | null;
  cursorPair: number;
  // Spectrum
  spectrumX: Float32Array | null;
  spectrumY: Float32Array | null;
  spectrumFrames: Float32Array | null;
  frameCount: number;
  frameBins: number;
  frameProgress: number;
}

function estimateWindowMs(result: ReceptionResult): number {
  const symbols = result.metrics.symbols;
  if (!Number.isFinite(symbols) || symbols <= 0) return DEFAULT_WINDOW_MS;
  const match = /^1\/(\d+)$/.exec(result.metrics.guardRatio);
  const guardDivisor = match ? Number(match[1]) : 8;
  const symbolMs = MODE3_USEFUL_SYMBOL_MS * (1 + (guardDivisor > 0 ? 1 / guardDivisor : 1 / 8));
  return Math.max(64, Math.min(1000, symbols * symbolMs));
}

function readThemeColors() {
  const theme = getComputedStyle(document.documentElement);
  const color = (name: string) => theme.getPropertyValue(name).trim();
  return {
    bg: color('--mantine-color-dark-8'),
    border: color('--mantine-color-default-border'),
    dimmed: color('--mantine-color-dimmed'),
    white: color('--mantine-color-white'),
  };
}

function buildLayout(canvas: HTMLCanvasElement, spectrum: boolean): PlotLayout | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const dpr = window.devicePixelRatio || 1;
  const w = rect.width;
  const h = rect.height;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  canvas.width = pw;
  canvas.height = ph;

  const backdrop = document.createElement('canvas');
  backdrop.width = pw;
  backdrop.height = ph;
  const ctx = backdrop.getContext('2d');
  if (!ctx) return null;

  const trail = document.createElement('canvas');
  trail.width = pw;
  trail.height = ph;

  const colors = readThemeColors();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, w, h);

  const left = spectrum ? 36 : 16;
  const right = w - 16;
  const top = 16;
  const bottom = h - 26;
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const x = left + ((right - left) * i) / 4;
    const y = top + ((bottom - top) * i) / 4;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
  }

  const scale = Math.min(right - left, bottom - top) / 4;
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  ctx.font = '10px monospace';
  ctx.fillStyle = colors.dimmed;
  if (spectrum) {
    for (let i = 0; i <= 4; i++) {
      ctx.fillText(String(-40 - i * 20), 4, top + ((bottom - top) * i) / 4 + 3);
    }
    ctx.fillText('Offset (kHz)', Math.max(left, w / 2 - 35), h - 6);
  } else {
    ctx.fillText('I', right - 8, cy - 6);
    ctx.fillText('Q', cx + 6, top + 10);
    ctx.fillText('Equalized · QPSK', 16, h - 7);
  }

  return {
    w,
    h,
    dpr,
    left,
    right,
    top,
    bottom,
    cx,
    cy,
    scale,
    pointColor: colors.white,
    labelColor: colors.dimmed,
    backdrop,
    trail,
  };
}

function clearTrail(layout: PlotLayout) {
  const tctx = layout.trail.getContext('2d');
  if (!tctx) return;
  tctx.setTransform(1, 0, 0, 1, 0, 0);
  tctx.clearRect(0, 0, layout.trail.width, layout.trail.height);
}

function decayTrail(layout: PlotLayout, playback: PlaybackState, dt: number, tauMs: number) {
  playback.pendingDecayDt += dt;
  const alpha = 1 - Math.exp(-playback.pendingDecayDt / tauMs);
  if (alpha < MIN_DECAY_ALPHA) return;
  playback.pendingDecayDt = 0;
  const tctx = layout.trail.getContext('2d');
  if (!tctx) return;
  tctx.save();
  tctx.setTransform(1, 0, 0, 1, 0, 0);
  tctx.globalCompositeOperation = 'destination-out';
  tctx.fillStyle = `rgba(0, 0, 0, ${Math.min(1, alpha)})`;
  tctx.fillRect(0, 0, layout.trail.width, layout.trail.height);
  tctx.restore();
}

function plotPoints(
  ctx: CanvasRenderingContext2D,
  layout: PlotLayout,
  points: Float32Array,
  startPair: number,
  endPair: number,
  alpha: number,
) {
  const span = endPair - startPair;
  if (span <= 0) return;
  const step = Math.max(1, Math.floor(span / MAX_POINTS_PER_FRAME));
  const { left, right, top, bottom, cx, cy, scale } = layout;
  ctx.save();
  ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
  ctx.beginPath();
  ctx.rect(left, top, right - left, bottom - top);
  ctx.clip();
  ctx.fillStyle = layout.pointColor;
  ctx.globalAlpha = alpha;
  for (let p = startPair; p < endPair; p += step) {
    const i = p * 2;
    ctx.fillRect(cx + points[i] * scale, cy - points[i + 1] * scale, 1.5, 1.5);
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}

function strokeSpectrum(
  ctx: CanvasRenderingContext2D,
  layout: PlotLayout,
  playback: PlaybackState,
  alpha: number,
) {
  const { left, right, top, bottom } = layout;
  const width = right - left;
  const height = bottom - top;

  ctx.save();
  ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
  ctx.beginPath();
  ctx.rect(left, top, width, height);
  ctx.clip();
  ctx.strokeStyle = layout.pointColor;
  ctx.lineWidth = 1.25;
  ctx.globalAlpha = alpha;
  ctx.beginPath();

  const frames = playback.spectrumFrames;
  const frameCount = playback.frameCount;
  const bins = playback.frameBins;
  if (frames && frameCount > 0 && bins > 1) {
    const fPos = playback.frameProgress * (frameCount - 1);
    const f0 = Math.floor(fPos);
    const f1 = Math.min(frameCount - 1, f0 + 1);
    const frac = fPos - f0;
    const base0 = f0 * bins;
    const base1 = f1 * bins;
    const invBins = 1 / (bins - 1);
    for (let b = 0; b < bins; b++) {
      const db = frames[base0 + b] + (frames[base1 + b] - frames[base0 + b]) * frac;
      const x = left + b * invBins * width;
      const y = Math.max(top, Math.min(bottom, top + ((-40 - db) / 80) * height));
      if (b === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  } else if (playback.spectrumX && playback.spectrumY && playback.spectrumX.length > 1) {
    const sx = playback.spectrumX;
    const sy = playback.spectrumY;
    const min = sx[0];
    const range = sx[sx.length - 1] - min || 1;
    for (let i = 0; i < sx.length; i++) {
      const x = left + ((sx[i] - min) / range) * width;
      const y = Math.max(top, Math.min(bottom, top + ((-40 - sy[i]) / 80) * height));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  }

  ctx.stroke();
  ctx.restore();
  ctx.globalAlpha = 1;
}

function compositeConstellation(
  canvas: HTMLCanvasElement,
  layout: PlotLayout,
  playback: PlaybackState,
  prevPair: number,
  nextPair: number,
  dt: number,
) {
  if (dt > 0) decayTrail(layout, playback, dt, CONSTELLATION_TAU_MS);

  const points = playback.points;
  const tctx = layout.trail.getContext('2d');
  if (points && tctx && nextPair > prevPair) {
    plotPoints(tctx, layout, points, prevPair, nextPair, 0.55);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
  ctx.drawImage(layout.backdrop, 0, 0, layout.w, layout.h);
  ctx.drawImage(layout.trail, 0, 0, layout.w, layout.h);
  if (points && nextPair > prevPair) {
    plotPoints(ctx, layout, points, prevPair, nextPair, 0.85);
  }
}

function compositeSpectrum(
  canvas: HTMLCanvasElement,
  layout: PlotLayout,
  playback: PlaybackState,
  dt: number,
  stampTrail: boolean,
) {
  if (dt > 0) decayTrail(layout, playback, dt, SPECTRUM_TAU_MS);

  const hasData =
    (playback.spectrumFrames && playback.frameCount > 0 && playback.frameBins > 1) ||
    (playback.spectrumX && playback.spectrumX.length > 1);

  if (hasData && stampTrail) {
    const tctx = layout.trail.getContext('2d');
    if (tctx) strokeSpectrum(tctx, layout, playback, 0.28);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
  ctx.drawImage(layout.backdrop, 0, 0, layout.w, layout.h);
  ctx.drawImage(layout.trail, 0, 0, layout.w, layout.h);

  if (!hasData) return;
  strokeSpectrum(ctx, layout, playback, 1);

  const sx = playback.spectrumX;
  if (sx && sx.length > 0) {
    ctx.font = '10px monospace';
    ctx.fillStyle = layout.labelColor;
    ctx.fillText(Math.round(sx[0]).toString(), layout.left, layout.h - 6);
    ctx.fillText(Math.round(sx[sx.length - 1]).toString(), layout.right - 28, layout.h - 6);
  }
}

export function SignalPlot({
  result,
  spectrum = false,
}: {
  result: ReceptionResult | null;
  spectrum?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const layoutRef = useRef<PlotLayout | null>(null);
  const rafRef = useRef<number | null>(null);
  const playbackRef = useRef<PlaybackState>({
    firstSample: null,
    startedAt: 0,
    lastFrameAt: 0,
    pendingDecayDt: 0,
    durationMs: DEFAULT_WINDOW_MS,
    points: null,
    cursorPair: 0,
    spectrumX: null,
    spectrumY: null,
    spectrumFrames: null,
    frameCount: 0,
    frameBins: 0,
    frameProgress: 0,
  });

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const rebuild = () => {
      const layout = buildLayout(canvas, spectrum);
      layoutRef.current = layout;
      if (!layout) return;
      const playback = playbackRef.current;
      if (spectrum) {
        compositeSpectrum(canvas, layout, playback, 0, false);
      } else {
        const total = playback.points ? playback.points.length >> 1 : 0;
        const start = Math.max(0, playback.cursorPair - Math.min(total, MAX_POINTS_PER_FRAME));
        compositeConstellation(canvas, layout, playback, start, playback.cursorPair, 0);
      }
    };
    const observer = new ResizeObserver(rebuild);
    observer.observe(canvas);
    rebuild();
    return () => {
      observer.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      layoutRef.current = null;
    };
  }, [spectrum]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;

    const playback = playbackRef.current;
    const stopLoop = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const empty = spectrum ? !result?.spectrum?.x.length : !result || result.points.length < 2;

    if (empty || !result) {
      stopLoop();
      playback.firstSample = null;
      playback.pendingDecayDt = 0;
      playback.points = null;
      playback.cursorPair = 0;
      playback.spectrumX = null;
      playback.spectrumY = null;
      playback.spectrumFrames = null;
      playback.frameCount = 0;
      playback.frameBins = 0;
      playback.frameProgress = 0;
      const layout = layoutRef.current;
      if (layout) {
        clearTrail(layout);
        if (spectrum) compositeSpectrum(canvas, layout, playback, 0, false);
        else compositeConstellation(canvas, layout, playback, 0, 0, 0);
      }
      return;
    }

    const now = performance.now();
    const isContiguous = playback.firstSample !== null && result.firstSample > playback.firstSample;
    if (!isContiguous && layoutRef.current) {
      clearTrail(layoutRef.current);
      playback.pendingDecayDt = 0;
    }

    const durationMs = estimateWindowMs(result);
    playback.firstSample = result.firstSample;
    playback.durationMs = durationMs;
    playback.startedAt = now;
    playback.lastFrameAt = now;

    if (spectrum) {
      playback.spectrumX = result.spectrum.x;
      playback.spectrumY = result.spectrum.y;
      playback.spectrumFrames = result.spectrum.frames ?? null;
      playback.frameCount = result.spectrum.frameCount ?? 0;
      playback.frameBins = result.spectrum.frameBins ?? 0;
      playback.frameProgress = 0;

      const layout = layoutRef.current;
      if (layout) compositeSpectrum(canvas, layout, playback, 0, true);

      if (playback.frameCount <= 1) {
        stopLoop();
        return;
      }

      const tickSpectrum = (frameNow: number) => {
        rafRef.current = null;
        const currentLayout = layoutRef.current ?? buildLayout(canvas, true);
        if (!currentLayout) return;
        layoutRef.current = currentLayout;

        const dt = Math.min(100, Math.max(0, frameNow - playback.lastFrameAt));
        playback.lastFrameAt = frameNow;
        const progress = Math.min(
          1,
          Math.max(0, (frameNow - playback.startedAt) / playback.durationMs),
        );
        playback.frameProgress = progress;
        compositeSpectrum(canvas, currentLayout, playback, dt, true);

        if (progress < 1) {
          rafRef.current = requestAnimationFrame(tickSpectrum);
        }
      };

      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(tickSpectrum);
      }
      return;
    }

    const totalPairs = result.points.length >> 1;
    const initialPair = Math.min(
      totalPairs,
      Math.max(1, Math.round((16 / durationMs) * totalPairs)),
    );
    playback.points = result.points;
    playback.cursorPair = initialPair;

    const layout = layoutRef.current;
    if (layout) compositeConstellation(canvas, layout, playback, 0, initialPair, 0);

    const tickConstellation = (frameNow: number) => {
      rafRef.current = null;
      const currentLayout = layoutRef.current ?? buildLayout(canvas, false);
      if (!currentLayout) return;
      layoutRef.current = currentLayout;

      const dt = Math.min(100, Math.max(0, frameNow - playback.lastFrameAt));
      playback.lastFrameAt = frameNow;
      const progress = Math.min(
        1,
        Math.max(0, (frameNow - playback.startedAt) / playback.durationMs),
      );
      const pairs = playback.points ? playback.points.length >> 1 : 0;
      const prevPair = playback.cursorPair;
      const nextPair = Math.min(pairs, Math.max(prevPair, Math.round(progress * pairs)));
      playback.cursorPair = nextPair;
      compositeConstellation(canvas, currentLayout, playback, prevPair, nextPair, dt);

      if (progress < 1) {
        rafRef.current = requestAnimationFrame(tickConstellation);
      }
    };

    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(tickConstellation);
    }
  }, [result, spectrum]);

  /* oxlint-disable jsx-a11y/prefer-tag-over-role -- A dynamically drawn canvas needs an accessible image role. */
  return (
    <Box
      component="canvas"
      ref={ref}
      role="img"
      aria-label={spectrum ? 'Received power spectrum' : 'Equalized QPSK constellation'}
      w="100%"
      style={{ display: 'block', aspectRatio: '1 / 1' }}
    />
  );
  /* oxlint-enable jsx-a11y/prefer-tag-over-role */
}
