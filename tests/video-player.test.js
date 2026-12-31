import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

test('VideoPlayer carries audio settings across a stream replacement', () => {
  const code = ts.transpileModule(
    readFileSync(new URL('../src/components/VideoPlayer.tsx', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const refs = [];
  let cursor = 0;
  let effects = [];
  let options;
  // Keep refs across renders and run effects after the canvas is attached.
  const jsx = (_, props) => {
    if (props.component === 'canvas') props.ref.current = { getContext: () => null };
  };
  const deps = {
    react: {
      useRef: (current) => (refs[cursor++] ??= { current }),
      useEffect: (fn) => effects.push(fn),
      useState: (initial) => [initial, () => {}],
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '@mantine/core': {},
    '../media/captions': {},
    '../media/webcodecs-player': {
      isWebCodecsSupported: () => true,
      attachWebCodecsPlayer: (_, stream, opts) => {
        options = opts;
        return { dispose() {} };
      },
    },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, require: (id) => deps[id] });
  function render(stream) {
    cursor = 0;
    effects = [];
    exports.VideoPlayer({ stream, reportError: assert.fail });
    const cleanups = effects.map((fn) => fn());
    return () => cleanups.forEach((fn) => fn?.());
  }
  const detach = render({});
  options.onStateChange({ volume: 0.25, muted: true, audioChannelMode: 'sub' });
  detach();
  render(null)();
  const dispose = render({});
  assert.equal(options.initialVolume, 0.25);
  assert.equal(options.initialMuted, true);
  assert.equal(options.initialAudioChannelMode, 'sub');
  dispose();
});
