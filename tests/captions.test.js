import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as arib from 'aribb24.js';

const compiled = ts.transpileModule(
  readFileSync(new URL('../src/media/captions.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const helpers = {};
vm.runInNewContext(compiled, {
  exports: helpers,
  require: () => arib,
  Uint8Array,
  structuredClone,
});
const { CaptionFeeder, resolveRenderState, fitCaption } = helpers;

function packet(group) {
  const data = arib.muxDatagroup({ group: 0, timeControlMode: 0, ...group });
  return arib.muxIndependentPES({ tag: 'Caption', data: new Uint8Array(data) });
}

async function decode(data, oneSeg = true, TCS = 0) {
  const feeder = new CaptionFeeder();
  try {
    feeder.content(0);
    feeder.push(
      new Uint8Array(
        packet({
          tag: 'CaptionManagement',
          languages: [
            {
              lang: 0,
              displayMode: 0,
              iso_639_language_code: 'jpn',
              format: oneSeg ? 15 : 8,
              TCS,
              rollup: 0,
            },
          ],
          units: [],
        }),
      ),
      oneSeg,
      1,
      1,
    );
    feeder.push(
      new Uint8Array(
        packet({
          tag: 'CaptionStatement',
          lang: 0,
          units: [{ tag: 'Statement', data: Uint8Array.from(data) }],
        }),
      ),
      oneSeg,
      2,
      2,
    );
    feeder.content(1);
    await new Promise((resolve) => setImmediate(resolve));
    feeder.content(2);
    await new Promise((resolve) => setImmediate(resolve));
    const current = feeder.content(2);
    assert.equal(current?.pts, 2);
    const state = resolveRenderState(current.state, current.data, oneSeg);
    const parser = new arib.ARIBB24Parser(
      state,
      arib.ARIBB24ParserOption.from({ magnification: 1 }),
    );
    return parser.parse(current.data).filter((t) => t.tag === 'Character');
  } finally {
    feeder.destroy();
  }
}

test('Profile C decodes Kanji and kana, respects colors and centers two lines near the bottom', async () => {
  const chars = await decode([0x0c, 0x83, 0xc6, 0xfc, 0xcb, 0xdc, 0x0d, 0x86, 0xa4, 0xce]);
  assert.equal(chars.map((c) => c.character).join(''), '日本の');
  assert.deepEqual(
    chars.map((c) => c.state.foreground),
    [3, 3, 6],
  );
  assert.equal(chars[0].state.background, 65);
  assert.deepEqual(
    chars.map((c) => c.state.position),
    [
      [140, 146],
      [160, 146],
      [140, 170],
    ],
  );
});

test('Profile C uses translucent black even with explicit positioning', async () => {
  const [char] = await decode([0x1c, 0x42, 0x43, 0xc6, 0xfc]);
  assert.equal(char.state.background, 65);
});

test('Profile C honors APS coordinates and explicit background color', async () => {
  const [char] = await decode([0x1c, 0x42, 0x43, 0x90, 0x54, 0xc6, 0xfc]);
  assert.deepEqual(char.state.position, [60, 71]);
  assert.equal(char.state.background, 4);
});

test('Profile C wraps after 16 cells', async () => {
  const chars = await decode(Array(17).fill([0xc6, 0xfc]).flat());
  assert.deepEqual(chars[16].state.position, [0, 170]);
});

test('UCS text passes through without JIS8 designations', async () => {
  const chars = await decode(new TextEncoder().encode('日本'), true, 1);
  assert.equal(chars.map((c) => c.character).join(''), '日本');
});

test('Profile A keeps its original JIS8 sets and layout', async () => {
  const chars = await decode([0x46, 0x7c, 0xce], false);
  assert.equal(chars.map((c) => c.character).join(''), '日の');
  assert.deepEqual(chars[0].state.plane, [960, 540]);
});

function renderCells(tokens, oneSeg = true) {
  const state = resolveRenderState(arib.ARIBB24JapaneseInitialParserState, tokens, oneSeg);
  fitCaption(state, tokens, oneSeg);
  return new arib.ARIBB24Parser(state).parse(tokens).filter((t) => t.tag === 'Character');
}

const glyph = { tag: 'Character', character: '日', non_spacing: false };

test('a full-width final character after 31 half-width cells fits before compositing', () => {
  const chars = renderCells([
    { tag: 'MiddleSize' },
    ...Array(31).fill(glyph),
    { tag: 'NormalSize' },
    glyph,
  ]);
  const last = chars.at(-1).state;
  assert.equal(chars.length, 32);
  assert.equal(last.position[1], chars[0].state.position[1]);
  assert.ok(last.position[0] + arib.ARIBB24Parser.box(last)[0] + 4 <= last.plane[0]);
  assert.equal(last.fontsize[0] / last.plane[0], 18 / 480);
});

test('16-column wrapping and the bottom anchor survive resizing', () => {
  const chars = renderCells(Array(17).fill(glyph));
  assert.equal(chars[16].state.position[0], chars[0].state.position[0]);
  assert.ok(chars[16].state.position[1] > chars[15].state.position[1]);
  assert.ok(Math.abs((chars[16].state.position[1] + 2) / chars[16].state.plane[1] - 0.95) < 0.003);
  assert.deepEqual(renderCells([glyph], false)[0].state.plane, [1920, 1080]);
});

test('absolute coordinates at the right edge leave room for the complete glyph and outline', () => {
  const [char] = renderCells([{ tag: 'ActiveCoordinatePositionSet', x: 310, y: 71 }, glyph]);
  const { position, plane } = char.state;
  assert.ok(position[0] + arib.ARIBB24Parser.box(char.state)[0] + 4 <= plane[0]);
  assert.equal((position[1] + 2) / plane[1], 0.4);
});
