import { FREQUENCY_PERM, TMCC_H } from '../src/decoder/isdb-tables.js';
import { execFileSync } from 'node:child_process';
execFileSync(
  'emcc',
  [
    'native/kernels.c',
    'native/ofdm.c',
    'native/pipeline.c',
    'native/frontend.c',
    'native/sync.c',
    'native/pilots.c',
    'native/control.c',
    'native/transport.c',
    'native/rs.c',
    '-DFREQUENCY_PERM=' + FREQUENCY_PERM.join(','),
    '-DTMCC_H=' + TMCC_H.join(','),
    ...[
      'decoder_init',
      'decoder_reset',
      'plan',
      'input_buffer',
      'prediction',
      'decode',
      'correct',
    ].map((name) => '-Wl,--export=' + name),
    // Used by the synthetic transmitter and FFT tests.
    '-Wl,--export=transform',
    '-O3',
    '-msimd128',
    '-ffp-contract=off',
    '--no-entry',
    '-Wl,--export=__heap_base',
    '-sALLOW_MEMORY_GROWTH=1',
    '-sINITIAL_MEMORY=4194304',
    '-o',
    'src/decoder/kernels.wasm',
  ],
  { stdio: 'inherit' },
);
