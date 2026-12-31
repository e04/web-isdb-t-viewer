import {
  ARIBB24Parser,
  ARIBB24ParserOption,
  ARIBB24DatagroupTCS,
  demuxIndependentPES,
  demuxDatagroup,
  muxDatagroup,
  muxIndependentPES,
  CanvasMainThreadRenderer,
  MPEGTSFeeder,
  type ARIBB24ParserState,
} from 'aribb24.js';

type RenderToken = Parameters<CanvasMainThreadRenderer['render']>[1][number];

// aribb24.js initializes JIS8 for Profile A. Designate DRCS-1 in G0 (GL)
// and two-byte Kanji in G2 (GR) before the first Profile C statement unit.
const PROFILE_C_SETS = Uint8Array.of(0x1b, 0x28, 0x20, 0x41, 0x1b, 0x24, 0x2a, 0x42);

export class CaptionFeeder extends MPEGTSFeeder {
  oneSeg = true;
  private jis8 = false;

  override clear(): void {
    this.jis8 = false;
    super.clear();
  }

  push(bytes: Uint8Array, oneSeg: boolean, pts: number, dts: number): void {
    if (this.oneSeg !== oneSeg) {
      this.jis8 = false;
      this.oneSeg = oneSeg;
    }
    this.feedB24(oneSeg ? this.prepareProfileC(bytes) : bytes, pts, dts);
  }

  private prepareProfileC(bytes: Uint8Array): Uint8Array | ArrayBuffer {
    try {
      const pes = demuxIndependentPES(bytes);
      if (!pes) return bytes;
      const group = demuxDatagroup(pes.data);
      if (!group) return bytes;
      if (group.tag === 'CaptionManagement') {
        this.jis8 =
          group.languages.find((language) => language.lang === 0)?.TCS === ARIBB24DatagroupTCS.JIS8;
        return bytes;
      }
      if (!this.jis8 || group.lang !== 0) return bytes;
      const statement = group.units.find((unit) => unit.tag === 'Statement');
      if (!statement) return bytes;
      const data = new Uint8Array(PROFILE_C_SETS.length + statement.data.length);
      data.set(PROFILE_C_SETS);
      data.set(statement.data, PROFILE_C_SETS.length);
      statement.data = data;
      return muxIndependentPES({ tag: pes.tag, data: new Uint8Array(muxDatagroup(group)) });
    } catch {
      // Leave malformed packets to the feeder's normal error handling.
      return bytes;
    }
  }
}

const CAPTION_FONT =
  "'Noto Sans JP', 'Hiragino Maru Gothic Pro', 'BIZ UDGothic', 'Yu Gothic Medium', sans-serif";

const EXPLICIT_LAYOUT_TAGS = new Set([
  'SetWritingFormat',
  'SetDisplayFormat',
  'SetDisplayPosition',
  'ActivePositionSet',
  'ActiveCoordinatePositionSet',
]);

export function resolveRenderState(
  baseState: ARIBB24ParserState,
  tokens: readonly RenderToken[],
  oneSeg: boolean,
): ARIBB24ParserState {
  const state = structuredClone(baseState);
  if (!oneSeg) return state;

  state.plane = [320, 180];
  state.area = [320, 180];
  state.fontsize = [18, 18];
  state.hspace = 2;
  state.vspace = 6;
  state.position = null;
  // aribb24.js palette 4, entry 1 is translucent black (#00000080).
  // Broadcast color controls can still override this initial background.
  if (state.background === 8) state.background = 65;
  if (tokens.some((token) => EXPLICIT_LAYOUT_TAGS.has(token.tag) || token.tag === 'Bitmap'))
    return state;

  const { right, bottom } = measureCells(state, tokens);
  // Null position lets the renderer derive the first baseline from the margin.
  if (bottom) {
    state.margin = [Math.max(0, Math.floor((320 - right) / 2)), Math.max(0, 180 - 9 - bottom)];
    state.ornament ??= 0;
  }
  return state;
}

function measureCells(state: ARIBB24ParserState, tokens: readonly RenderToken[]) {
  // Measure actual cells, including half-width text, spacing and automatic wraps.
  const parser = new ARIBB24Parser(state, ARIBB24ParserOption.from({ magnification: 1 }));
  let left = Infinity;
  let right = 0;
  let bottom = 0;
  for (const token of tokens) {
    if (token.tag === 'Bitmap') continue;
    for (const glyph of parser.parseToken(token)) {
      if (glyph.tag !== 'Character' && glyph.tag !== 'DRCS') continue;
      const [x, y] = glyph.state.position;
      left = Math.min(left, x);
      right = Math.max(right, x + ARIBB24Parser.box(glyph.state)[0]);
      bottom = Math.max(bottom, y + 1);
    }
  }
  return { left, right, bottom, plane: parser.currentState().plane };
}

// Keep the 320-dot wrap width, but draw into a larger plane before compositing.
// A full-width glyph after a half-width cell can span dots 310..329. Scaling
// a 320-dot canvas with CSS would already have lost the last ten dots.
export function fitCaption(state: ARIBB24ParserState, tokens: RenderToken[], oneSeg: boolean) {
  if (!oneSeg || tokens.some((token) => token.tag === 'Bitmap')) return;
  const { left, right, bottom, plane } = measureCells(state, tokens);
  if (!Number.isFinite(left) || plane[0] !== 320 || plane[1] !== 180) return;

  const positioned = tokens.some((token) => EXPLICIT_LAYOUT_TAGS.has(token.tag));
  const center = positioned ? (left + right) / 2 : 160;
  // At 2/3 scale, shift by half the original anchor to keep it fixed.
  // Reserve two dots for the outline even for captions anchored at the edge.
  state.plane = [480, 270];
  const dx = Math.max(2 - left, Math.min(Math.round(center / 2), 480 - right - 2));
  const dy = Math.min(Math.round(bottom / 2), 270 - bottom);
  state.margin[0] += dx;
  state.margin[1] += dy;
  // Absolute positioning bypasses or replaces the initial margin.
  for (const token of tokens) {
    if (token.tag === 'SetDisplayPosition') {
      token.horizontal += dx;
      token.vertical += dy;
    } else if (token.tag === 'ActiveCoordinatePositionSet') {
      token.x += dx;
      token.y += dy;
    }
  }
}

/** ARIB B24 caption and superimpose overlay driven by the player media clock. */
export class CaptionOverlay {
  private readonly container: HTMLElement;
  private readonly clock: () => number | undefined;
  private captionFeeder = new CaptionFeeder({
    receive: { type: 'Caption', language: 0 },
    tokenizer: {},
    offset: {},
  });
  private superFeeder = new CaptionFeeder({
    receive: { type: 'Superimpose', language: 0 },
    tokenizer: {},
    offset: {},
  });
  private captionView = new CanvasMainThreadRenderer({
    font: { normal: CAPTION_FONT },
  });
  private superView = new CanvasMainThreadRenderer({
    font: { normal: CAPTION_FONT },
  });
  private captionPts: number | null = null;
  private superPts: number | null = null;
  private decodeTime = -Infinity;
  private captionDts = -Infinity;
  private superDts = -Infinity;
  private animation = 0;
  private observer?: ResizeObserver;
  private destroyed = false;

  constructor(container: HTMLElement, clock: () => number | undefined) {
    this.container = container;
    this.clock = clock;
    this.captionView.onAttach(container);
    this.superView.onAttach(container);
    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(container);
    }
    this.animation = requestAnimationFrame(this.tick);
  }

  setEnabled(on: boolean): void {
    if (on) {
      this.captionView.show();
      this.superView.show();
    } else {
      this.captionView.hide();
      this.superView.hide();
    }
  }

  push(
    kind: 'caption' | 'super',
    oneSeg: boolean,
    bytes: Uint8Array,
    ptsSec: number,
    dtsSec: number,
  ): void {
    if (this.destroyed) return;
    // Feeder only decodes DTS in (previousTime, currentTime].
    // Keep late packets reachable and distinct, without changing their display PTS.
    const minDts = Number.isFinite(this.decodeTime) ? this.decodeTime + 0.000001 : dtsSec;
    if (kind === 'caption') {
      this.captionDts = Math.max(dtsSec, minDts, this.captionDts + 0.000001);
      this.captionFeeder.push(bytes, oneSeg, ptsSec, this.captionDts);
    } else {
      this.superDts = Math.max(dtsSec, minDts, this.superDts + 0.000001);
      this.superFeeder.push(bytes, oneSeg, ptsSec, this.superDts);
    }
  }

  reset(): void {
    this.captionFeeder.clear();
    this.superFeeder.clear();
    this.decodeTime = this.captionDts = this.superDts = -Infinity;
    this.clear();
  }

  private clear(): void {
    this.captionView.clear();
    this.superView.clear();
    this.captionPts = this.superPts = null;
  }

  private resize(): void {
    const rect = this.container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = window.devicePixelRatio || 1;
    const width = Math.round(rect.width * scale);
    const height = Math.round(rect.height * scale);
    this.captionView.onContainerResize(width, height);
    this.superView.onContainerResize(width, height);
    // Re-render active captions after resize clears the canvas.
    this.captionPts = this.superPts = null;
  }

  private tick = () => {
    if (this.destroyed) return;
    const time = this.clock();
    if (time !== undefined) {
      this.decodeTime = Math.max(time, this.decodeTime);
      this.paint(this.captionFeeder, this.captionView, this.decodeTime, 'caption');
      this.paint(this.superFeeder, this.superView, this.decodeTime, 'super');
    }
    this.animation = requestAnimationFrame(this.tick);
  };

  private paint(
    feeder: CaptionFeeder,
    view: CanvasMainThreadRenderer,
    time: number,
    which: 'caption' | 'super',
  ): void {
    const current = feeder.content(time);
    const previous = which === 'caption' ? this.captionPts : this.superPts;
    const remember = (value: number | null) => {
      if (which === 'caption') this.captionPts = value;
      else this.superPts = value;
    };
    if (current == null) {
      if (previous != null) {
        view.clear();
        remember(null);
      }
      return;
    }
    if (time >= current.pts + current.duration) {
      const end = current.pts + current.duration;
      if (previous !== end) {
        view.clear();
        remember(end);
      }
      return;
    }
    if (previous === current.pts) return;
    const state = resolveRenderState(current.state, current.data, feeder.oneSeg);
    const tokens = structuredClone(current.data);
    if (which === 'caption') fitCaption(state, tokens, feeder.oneSeg);
    view.render(state, tokens, structuredClone(current.info));
    remember(current.pts);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.animation);
    this.observer?.disconnect();
    this.captionView.onDetach();
    this.superView.onDetach();
    this.captionView.destroy();
    this.superView.destroy();
    this.captionFeeder.destroy();
    this.superFeeder.destroy();
  }
}
